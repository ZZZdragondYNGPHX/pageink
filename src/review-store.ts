import { bounds } from './geometry';
import { isTapeElement, tapeIntersectsRect } from './tape';
import { parseManifest, safePath, uid, type Element, type Manifest } from './model';
import { ensureDir, rollbackCreatedFiles, type FileIO } from './storage';
import { compareReviewEvents, replayReviewEvents } from './review-fsrs';
import {
  EVENTS_DIR, isReviewKey, normalizeRetention, practiceContextRect, reviewAttemptPath, validateInkReviewAnchor,
  validatePracticeAttempt, validateReviewBackup, validateReviewBatch, validateReviewEvent, validateUndoTargets,
  type PracticeAttempt, type PracticeItem, type ReviewBackupPayload, type ReviewBatch, type ReviewEvent, type ReviewRating,
} from './review-model';

export { REVIEW_ROOT, EVENTS_DIR, ATTEMPTS_DIR } from './review-model';

export class IncompleteReviewHistoryError extends Error {
  constructor() {
    super('检测到未同步完成或已损坏的重练记录，无法保证备份中的评分和撤销记录完整。请等待同步完成后重试，或仅导出笔记正文。');
  }
}

export interface RecordReviewInput {
  reviewId: string;
  attemptId?: string;
  reviewedAt?: number;
  rating: ReviewRating;
  retention?: number;
  note?: string;
  attempt?: Partial<Omit<PracticeAttempt, 'elements'>> & { width: number; height: number; elements: readonly Element[] };
}

interface Shard {
  text: string;
  events: ReviewEvent[];
  issues: string[];
}

function parseShard(path: string, text: string): Shard {
  const events: ReviewEvent[] = [], issues: string[] = [];
  if (path.endsWith('.json')) {
    try { return { text, events: validateReviewBatch(JSON.parse(text)).events, issues }; }
    catch { return { text, events, issues: [`${path} 重练事件批次损坏，已跳过。`] }; }
  }
  for (const [index, line] of text.split('\n').entries()) {
    if (!line.trim()) continue;
    try { events.push(Object.freeze(validateReviewEvent(JSON.parse(line)))); }
    catch { issues.push(`${path} 第 ${index + 1} 行损坏，已跳过。`); }
  }
  return { text, events, issues };
}

export function isReviewEventPath(path: string) {
  return path.startsWith(`${EVENTS_DIR}/`) && /^[^/]+\.jsonl?$/.test(path.slice(EVENTS_DIR.length + 1));
}

export class ReviewStore {
  readonly writerId: string;
  diagnostics: string[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private shards = new Map<string, Shard>();
  private scans = new Map<string, { revision: string; items: PracticeItem[] }>();
  private listeners = new Set<() => void>();

  constructor(private io: FileIO, writerId?: string) {
    this.writerId = isReviewKey(writerId) ? writerId : uid();
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.queue.then(operation);
    this.queue = task.catch(() => undefined);
    return task;
  }

  /** Reread event files so on-disk corruption is detected while unchanged text skips reparsing. */
  private async mergedEvents(): Promise<ReviewEvent[]> {
    const paths = await this.io.exists(EVENTS_DIR) ? await this.io.list(EVENTS_DIR) : [];
    const shards = new Map<string, Shard>(), events = new Map<string, ReviewEvent>();
    const issues: string[] = [];
    for (const path of paths.sort()) {
      if (!isReviewEventPath(path)) continue;
      const text = await this.io.read(path), cached = this.shards.get(path);
      const shard = cached?.text === text ? cached : parseShard(path, text);
      shards.set(path, shard);
      issues.push(...shard.issues);
      for (const e of shard.events) {
        const existing = events.get(e.eventId);
        if (!existing || compareReviewEvents(e, existing) < 0) events.set(e.eventId, e);
      }
    }
    this.shards = shards;
    this.diagnostics = issues;
    return [...events.values()].sort(compareReviewEvents);
  }

  private async append(events: ReviewEvent[], attempts: PracticeAttempt[], written: string[] = []) {
    if (!events.length) return;
    const start = written.length;
    const create = async (path: string, data: PracticeAttempt | ReviewBatch) => {
      await ensureDir(this.io, path.slice(0, path.lastIndexOf('/')));
      if (await this.io.exists(path)) throw Error(`重练记录已存在，未覆盖：${path}`);
      written.push(path); // A failed adapter write may already have created a partial file.
      await this.io.write(path, JSON.stringify(data));
    };
    try {
      for (const attempt of attempts) await create(reviewAttemptPath(attempt.reviewId, attempt.attemptId), attempt);
      const batchId = uid();
      await create(`${EVENTS_DIR}/${Date.now()}-${batchId}.json`, { version: 1, batchId, events });
      for (const listener of this.listeners) listener();
    } catch (error) {
      return rollbackCreatedFiles(this.io, written.splice(start), error);
    }
  }

  async recordReview(input: RecordReviewInput): Promise<ReviewEvent> {
    const { reviewId, rating, attempt } = input;
    const attemptId = input.attemptId ?? attempt?.attemptId ?? uid();
    const reviewedAt = input.reviewedAt ?? Date.now(), note = input.note ?? attempt?.note;
    const event = Object.freeze(validateReviewEvent({
      version: 1, reviewId, attemptId, eventId: uid(), writerId: this.writerId, kind: 'review',
      reviewedAt, rating, schedulerVersion: 'fsrs-6', retention: normalizeRetention(input.retention),
      ...(note !== undefined && { note }), ...(attempt && { attemptPath: reviewAttemptPath(reviewId, attemptId) }),
    }));
    if (attempt && ((attempt.attemptId !== undefined && attempt.attemptId !== attemptId) ||
      (attempt.reviewId !== undefined && attempt.reviewId !== reviewId) ||
      (attempt.rating !== undefined && attempt.rating !== rating))) throw Error('作答与评分不匹配。');
    const snapshot = attempt && validatePracticeAttempt({
      version: 1, createdAt: reviewedAt, ...attempt, note, attemptId, reviewId, rating,
    });
    return this.enqueue(async () => {
      const existing = (await this.mergedEvents()).find(e => e.kind === 'review' && e.attemptId === attemptId);
      if (existing) {
        if (existing.reviewId !== reviewId) throw Error('作答标识已用于其他题目。');
        return existing;
      }
      await this.append([event], snapshot ? [snapshot] : []);
      return event;
    });
  }

  undoReview(eventId: string, reviewId: string): Promise<ReviewEvent> {
    return this.enqueue(async () => {
      const events = await this.mergedEvents();
      const target = events.find(e => e.eventId === eventId && e.kind === 'review' && e.reviewId === reviewId);
      if (!target) throw Error('找不到要撤销的评分。');
      const existing = events.find(e => e.targetEventId === eventId && e.reviewId === reviewId);
      if (existing) return existing;
      const undo = Object.freeze(validateReviewEvent({
        version: 1, reviewId, eventId: uid(), kind: 'undo', targetEventId: eventId, attemptId: target.attemptId,
        writerId: this.writerId, reviewedAt: Date.now(), schedulerVersion: 'fsrs-6', retention: target.retention,
      }));
      await this.append([undo], []);
      return undo;
    });
  }

  async listEvents(reviewId?: string): Promise<ReviewEvent[]> {
    const events = await this.enqueue(() => this.mergedEvents());
    return reviewId === undefined ? events : events.filter(e => e.reviewId === reviewId);
  }

  private async readAttempts(events: readonly ReviewEvent[]) {
    const attempts = new Map<string, PracticeAttempt>();
    for (const event of events) {
      if (!event.attemptPath || attempts.has(event.attemptPath)) continue;
      const attempt = validatePracticeAttempt(JSON.parse(await this.io.read(event.attemptPath)));
      if (attempt.reviewId !== event.reviewId || attempt.attemptId !== event.attemptId || attempt.rating !== event.rating) {
        throw Error(`作答与评分不匹配：${event.attemptPath}`);
      }
      attempts.set(event.attemptPath, attempt);
    }
    return [...attempts.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async listAttempts(reviewId: string) {
    return this.readAttempts(await this.listEvents(reviewId));
  }
  async getState(reviewId: string, now = Date.now(), retention = .9) {
    return replayReviewEvents(reviewId, await this.listEvents(reviewId), now, retention);
  }
  async getAllStates(reviewIds: Iterable<string>, now = Date.now(), retention = .9) {
    const grouped = new Map<string, ReviewEvent[]>();
    for (const id of reviewIds) grouped.set(id, []);
    for (const event of await this.listEvents()) grouped.get(event.reviewId)?.push(event);
    return new Map([...grouped].map(([id, events]) => [id, replayReviewEvents(id, events, now, retention)]));
  }

  private async scanDocument(path: string, manifest: Manifest, issues: string[], signal?: AbortSignal) {
    const cached = this.scans.get(path);
    if (cached?.revision === manifest.revision) return cached.items;
    const start = issues.length, items: PracticeItem[] = [];
    const uncovered = new Map<string, Set<PracticeItem>>();
    const pages = new Map(manifest.pages.map((page, i) => [page.id, { page, pageNumber: i + 1 }]));
    const documentInfo = { documentId: manifest.id, documentTitle: manifest.title, documentPath: path };
    for (const region of manifest.regions) {
      const page = pages.get(region.pageId), meta = region.practice;
      if (!page || !meta) continue;
      const { x, y, width, height } = region;
      const item: PracticeItem = { ...documentInfo, pageId: region.pageId, pageNumber: page.pageNumber, title: region.title,
        kind: 'region', regionId: region.id, rect: { x, y, width, height }, reviewId: meta.reviewId,
        answerSize: { width, height: meta.maskMode === 'cutoff' ? Math.max(1, height - (meta.cutoffY ?? 0)) : height },
        createdAt: meta.createdAt, prompt: meta.prompt, concepts: meta.concepts ?? [], maskMode: meta.maskMode, cutoffY: meta.cutoffY };
      items.push(item);
      if (meta.maskMode === 'tapes') {
        const pending = uncovered.get(region.pageId) ?? new Set<PracticeItem>();
        pending.add(item);
        uncovered.set(region.pageId, pending);
      }
    }
    for (const [key, chunkPath] of Object.entries(manifest.chunks)) {
      const separator = key.indexOf('/');
      const info = separator > 0 && pages.get(key.slice(0, separator));
      if (!info) continue;
      const { page, pageNumber } = info;
      signal?.throwIfAborted();
      try {
        const text = await this.io.read(chunkPath);
        signal?.throwIfAborted();
        const elements = JSON.parse(text) as Element[];
        if (!Array.isArray(elements)) throw Error('重练数据块损坏。');
        const pending = uncovered.get(page.id);
        for (const element of elements) {
          if (!element || element.isDeleted || !element.customData) continue;
          if (pending?.size && isTapeElement(element)) {
            for (const item of pending) if (tapeIntersectsRect(element, item.rect)) pending.delete(item);
          }
          if (!Object.hasOwn(element.customData, 'inkReview')) continue;
          try {
            const meta = validateInkReviewAnchor(element.customData.inkReview);
            if (typeof element.id !== 'string' || !element.id) throw Error('重练目标缺少标识。');
            items.push({ ...documentInfo, pageId: page.id, pageNumber, kind: 'tape', elementId: element.id,
              rect: practiceContextRect(bounds([element]), page, manifest.mode, 'tape'), reviewId: meta.reviewId, maskMode: 'tapes',
              answerSize: { width: element.width, height: element.height },
              title: meta.title || meta.prompt || `第 ${pageNumber} 页遮挡题`, prompt: meta.prompt,
              concepts: meta.concepts ?? [], createdAt: meta.createdAt });
          } catch (error) { issues.push(`${path}（${element.id}）：${(error as Error).message}`); }
        }
      } catch (error) {
        signal?.throwIfAborted();
        issues.push(`${path}（${chunkPath}）：${(error as Error).message}`);
      }
    }
    for (const pending of uncovered.values()) for (const item of pending) {
      item.suspended = true;
      issues.push(`${path}「${item.title}」区域内已无遮挡胶带，已暂停重练以防直接暴露答案。`);
    }
    // A missing chunk may arrive later without a new manifest revision.
    if (issues.length === start) this.scans.set(path, { revision: manifest.revision, items });
    return items;
  }

  async scanVaultPracticeItems(inknotePaths: readonly string[], options: { signal?: AbortSignal } = {}) {
    const { signal } = options;
    signal?.throwIfAborted();
    const issues: string[] = [], items: PracticeItem[] = [];
    const paths = new Set(inknotePaths.filter(path => /\.inknote$/i.test(path)));
    for (const path of paths) {
      signal?.throwIfAborted();
      try {
        const text = await this.io.read(safePath(path));
        signal?.throwIfAborted();
        const found = await this.scanDocument(path, parseManifest(text), issues, signal);
        items.push(...structuredClone(found));
      } catch (error) {
        signal?.throwIfAborted();
        issues.push(`${path}：${(error as Error).message}`);
      }
    }
    signal?.throwIfAborted();
    for (const path of this.scans.keys()) if (!paths.has(path)) this.scans.delete(path);
    const sources = new Map<string, PracticeItem[]>();
    for (const item of items) {
      const group = sources.get(item.reviewId) ?? [];
      group.push(item);
      sources.set(item.reviewId, group);
    }
    for (const [id, group] of sources) {
      if (group.length < 2) continue;
      const conflictPaths = [...new Set(group.map(item => item.documentPath))].sort();
      for (const item of group) { item.suspended = true; item.conflictPaths = conflictPaths; }
      issues.push(`重练标识 ${id} 重复，已暂停：${conflictPaths.join('、')}`);
    }
    return { items, issues };
  }

  async exportBackup(reviewIds: ReadonlySet<string>): Promise<ReviewBackupPayload> {
    const events = await this.enqueue(async () => {
      const merged = await this.mergedEvents();
      // A skipped batch could contain an undo for any note. Check this exact merge before filtering.
      if (this.diagnostics.length) throw new IncompleteReviewHistoryError();
      return merged.filter(e => reviewIds.has(e.reviewId));
    });
    validateUndoTargets(events);
    return { version: 1, exportedAt: Date.now(), events, attempts: await this.readAttempts(events) };
  }

  async importBackup(payload: ReviewBackupPayload, idRemap: ReadonlyMap<string, string>, writtenPaths?: string[]): Promise<number> {
    const backup = validateReviewBackup(payload);
    const byId = new Map<string, ReviewEvent>();
    for (const event of backup.events.sort(compareReviewEvents)) {
      if (idRemap.has(event.reviewId) && !byId.has(event.eventId)) byId.set(event.eventId, event);
    }
    const source = [...byId.values()];
    // Preserve eventId tie-breaking for reviews recorded in the same millisecond.
    const eventIds = new Map<string, string>(), attemptIds = new Map<string, string>();
    const fresh = source.map(() => uid()).sort();
    source.forEach((event, i) => eventIds.set(event.eventId, fresh[i]));
    function attemptIdFor(id: string) {
      if (!attemptIds.has(id)) attemptIds.set(id, uid());
      return attemptIds.get(id)!;
    }
    const attempts = backup.attempts.filter(a => idRemap.has(a.reviewId)).map(a => ({
      ...a, reviewId: idRemap.get(a.reviewId)!, attemptId: attemptIdFor(a.attemptId),
    }));
    const events = source.map(e => {
      const reviewId = idRemap.get(e.reviewId)!, attemptId = attemptIdFor(e.attemptId);
      return Object.freeze(validateReviewEvent({
        ...e, reviewId, attemptId, writerId: this.writerId, eventId: eventIds.get(e.eventId),
        ...(e.targetEventId && { targetEventId: eventIds.get(e.targetEventId) }),
        ...(e.attemptPath && { attemptPath: reviewAttemptPath(reviewId, attemptId) }),
      }));
    });
    return this.enqueue(async () => {
      await this.append(events, attempts, writtenPaths);
      return events.length;
    });
  }
}
