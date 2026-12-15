import { pageRect, safePath, uid, type Element, type Manifest, type Page, type Rect, type Region } from './model';
import { snapshotElement } from './element-snapshot';

export type PracticeMaskMode = 'cutoff' | 'tapes' | 'full';
export type ReviewRating = 1 | 2 | 3 | 4;
export interface InkReviewAnchor {
  version: 1;
  reviewId: string;
  title?: string;
  concepts?: string[];
  prompt?: string;
  createdAt: number;
}
export interface PracticeRegionMeta extends InkReviewAnchor {
  maskMode: PracticeMaskMode;
  /** Offset in page units from the top of the region. */
  cutoffY?: number;
}
export interface ReviewEvent {
  version: 1;
  eventId: string;
  attemptId: string;
  reviewId: string;
  kind: 'review' | 'undo';
  targetEventId?: string;
  reviewedAt: number;
  rating?: ReviewRating;
  schedulerVersion: 'fsrs-6';
  retention: number;
  attemptPath?: string;
  note?: string;
  writerId: string;
}
export interface ReviewBatch {
  version: 1;
  batchId: string;
  events: ReviewEvent[];
}
export interface PracticeAttempt {
  version: 1;
  attemptId: string;
  reviewId: string;
  createdAt: number;
  rating: ReviewRating;
  width: number;
  height: number;
  elements: Element[];
  note?: string;
}
export type PracticeSourceKind = 'region' | 'tape';
export interface PracticeItem {
  reviewId: string;
  kind: PracticeSourceKind;
  documentId: string;
  documentPath: string;
  documentTitle: string;
  pageId: string;
  pageNumber: number;
  regionId?: string;
  elementId?: string;
  title: string;
  rect: Rect;
  /** Exact unrotated local dimensions of the masked answer target (for 1:1 overlay aspect mapping). */
  answerSize?: { width: number; height: number };
  maskMode: PracticeMaskMode;
  cutoffY?: number;
  concepts: string[];
  prompt?: string;
  createdAt: number;
  suspended?: boolean;
  conflictPaths?: string[];
}
export interface PracticeCardState {
  reviewId: string;
  state: 'new' | 'learning' | 'review' | 'relearning';
  dueAt: number;
  lastReviewAt: number | null;
  stability: number;
  difficulty: number;
  reps: number;
  lapses: number;
  lastRating: ReviewRating | null;
  historyCount: number;
  lastEventId: string | null;
  previews: Record<ReviewRating, { dueAt: number; intervalMs: number; intervalLabel: string }>;
}
export interface ReviewBackupPayload {
  version: 1;
  exportedAt: number;
  events: ReviewEvent[];
  attempts: PracticeAttempt[];
}

export function normalizeRetention(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(.97, Math.max(.75, value)) : .9;
}

export function normalizeConceptPaths(paths: readonly string[] = []): string[] {
  if (!Array.isArray(paths)) throw Error('知识点必须是 Markdown 路径列表。');
  const unique = new Set<string>();
  for (const path of paths) {
    if (typeof path !== 'string') throw Error('知识点路径必须是文字。');
    const normalized = path.trim().replace(/^\/+/, '');
    if (!normalized) continue;
    safePath(normalized);
    if (normalized.includes('//') || !/[^/]\.md$/i.test(normalized)) throw Error('知识点必须指向库内的 Markdown 文件。');
    unique.add(normalized);
  }
  return [...unique];
}

export function remapConceptPaths<T extends InkReviewAnchor>(anchor: T, moved: (path: string) => string): T {
  const paths = anchor.concepts;
  if (!paths?.some(path => moved(path) !== path)) return anchor;
  return { ...anchor, concepts: normalizeConceptPaths(paths.map(moved)) };
}

export function remapRegionConcepts(layout: Pick<Manifest, 'regions'>, moved: (path: string) => string): boolean {
  let changed = false;
  for (const region of layout.regions) {
    if (!region.practice) continue;
    const next = remapConceptPaths(region.practice, moved);
    if (next === region.practice) continue;
    region.practice = next;
    changed = true;
  }
  return changed;
}

const isReviewId = (id: unknown) => typeof id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
export const isReviewKey = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const isTime = (time: number) => Number.isSafeInteger(time) && time >= 0 && time <= 8_640_000_000_000_000 - 36500 * 86400000;
export const isReviewRating = (rating: unknown): rating is ReviewRating => rating === 1 || rating === 2 || rating === 3 || rating === 4;

function validateAnchor(value: unknown, region: boolean): InkReviewAnchor {
  const meta = value as InkReviewAnchor;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.version !== 1 || !isReviewId(meta.reviewId) ||
    !isTime(meta.createdAt) || (meta.title !== undefined && typeof meta.title !== 'string') || (meta.prompt !== undefined && typeof meta.prompt !== 'string') ||
    Object.keys(meta).some(key => !['version', 'reviewId', 'createdAt', 'concepts', 'prompt'].includes(key) &&
      !(region ? key === 'maskMode' || key === 'cutoffY' : key === 'title'))) throw Error('重练题目标识或参数损坏。');
  return { ...meta, ...(meta.concepts !== undefined && { concepts: normalizeConceptPaths(meta.concepts) }) };
}
export function validateInkReviewAnchor(value: unknown): InkReviewAnchor {
  return validateAnchor(value, false);
}
export function validatePracticeRegionMeta(value: unknown, regionHeight?: number): PracticeRegionMeta {
  const meta = validateAnchor(value, true) as PracticeRegionMeta;
  if (!['cutoff', 'tapes', 'full'].includes(meta.maskMode)) throw Error('重练遮挡模式无效。');
  if (meta.maskMode === 'cutoff' || meta.cutoffY !== undefined) {
    const y = meta.cutoffY;
    if (typeof y !== 'number' || !Number.isFinite(y) || y <= 0 || (regionHeight !== undefined && y >= regionHeight)) {
      throw Error('重练分隔线必须位于区域内部。');
    }
  }
  return meta;
}

export function practiceContextRect(box: Rect | null, page: Page, mode: Manifest['mode'], kind: PracticeSourceKind): Rect {
  if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite)) throw Error('重练目标的位置无效。');
  const padX = kind === 'tape' ? Math.max(100, box.width / 2) : 16;
  const padY = kind === 'tape' ? Math.max(80, box.height * 2) : 16;
  const rect = { x: box.x - padX, y: box.y - padY, width: box.width + 2 * padX, height: box.height + 2 * padY };
  if (mode === 'canvas') return rect;
  const paper = pageRect(page);
  const x = Math.max(paper.x, rect.x) || 0, y = Math.max(paper.y, rect.y) || 0;
  const width = Math.min(paper.x + paper.width, rect.x + rect.width) - x;
  const height = Math.min(paper.y + paper.height, rect.y + rect.height) - y;
  if (width <= 0 || height <= 0) throw Error('重练目标位于页面外。');
  return { x, y, width, height };
}

/** Leave room for rounding both canvas dimensions up to whole pixels. */
export function practiceRenderScale(rect: Rect, scale: number) {
  return Math.min(scale, 8192 / Math.max(rect.width, rect.height), Math.sqrt(15_980_000 / (rect.width * rect.height)));
}

export function stripReviewFromElement<T extends Element>(element: T): T {
  if (!element.customData || !Object.hasOwn(element.customData, 'inkReview')) return element;
  const customData = { ...element.customData };
  delete customData.inkReview;
  return { ...element, customData: Object.keys(customData).length ? customData : undefined };
}
export function stripReviewFromElements<T extends Element>(elements: readonly T[]): T[] {
  return elements.map(stripReviewFromElement);
}
export function stripDuplicatedReviews(next: readonly Element[], previous: readonly Element[]): Element[] {
  const previousIds = new Set(previous.map(e => e.id));
  return next.map(e => previousIds.has(e.id) ? e : stripReviewFromElement(e));
}

/** Kernel insertions can put a copy before its owner. Only existing IDs can claim a review. */
export function stripNewReviewConflicts(elements: readonly Element[], existed: (id: string) => boolean): readonly Element[] {
  const claimed = new Set<string>();
  const added: number[] = [];
  for (const [index, e] of elements.entries()) {
    const reviewId = e.customData?.inkReview?.reviewId;
    if (!reviewId || e.isDeleted) continue;
    if (existed(e.id)) claimed.add(reviewId);
    else added.push(index);
  }
  let updated: Element[] | undefined;
  for (const index of added) {
    const e = elements[index];
    if (!claimed.has(e.customData!.inkReview!.reviewId)) continue;
    updated ??= elements.slice();
    updated[index] = stripReviewFromElement(e);
  }
  return updated ?? elements;
}

/** A fork has one identity map across its regions, all chunks and optional backup. */
export function createPracticeIdRemap() {
  const ids = new Map<string, string>();
  function remap<T extends InkReviewAnchor>(anchor: T): T {
    const reviewId = ids.get(anchor.reviewId) ?? uid();
    ids.set(anchor.reviewId, reviewId);
    return { ...anchor, reviewId };
  }
  return {
    ids,
    region: (region: Region): Region => region.practice ? { ...region, practice: remap(region.practice) } : region,
    element: (element: Element): Element => {
      const anchor = element.customData?.inkReview;
      return anchor ? { ...element, customData: { ...element.customData, inkReview: remap(anchor) } } : element;
    },
  };
}
export function cloneRegionWithoutPractice(region: Region): Region {
  const copy = { ...region };
  delete copy.practice;
  return copy;
}
export function formatIntervalZh(ms: number): string {
  const minutes = ms / 60000, days = minutes / 1440;
  if (minutes < 1) return '<1 分钟';
  if (minutes < 60) return `${Math.round(minutes)} 分钟`;
  if (days < 1) return `${Math.round(minutes / 60)} 小时`;
  if (days < 30) return `${Math.round(days)} 天`;
  if (days < 365) return `${Math.round(days / 30)} 个月`;
  return `${Math.round(days / 36.5) / 10} 年`;
}

export const REVIEW_ROOT = 'Drawing Resources/review';
export const EVENTS_DIR = `${REVIEW_ROOT}/events`;
export const ATTEMPTS_DIR = `${REVIEW_ROOT}/attempts`;
export function reviewAttemptPath(reviewId: string, attemptId: string): string {
  if (!isReviewId(reviewId) || !isReviewKey(attemptId)) throw Error('作答标识无效。');
  return `${ATTEMPTS_DIR}/${reviewId}/${attemptId}.json`;
}
export function validateReviewEvent(value: unknown): ReviewEvent {
  const e = value as ReviewEvent;
  if (!e || e.version !== 1 || !isReviewId(e.reviewId) || !isReviewKey(e.writerId) || !isReviewKey(e.eventId) ||
    !isReviewKey(e.attemptId) || !isTime(e.reviewedAt) || e.schedulerVersion !== 'fsrs-6' ||
    e.retention !== normalizeRetention(e.retention) || (e.note !== undefined && typeof e.note !== 'string') ||
    (e.kind === 'review' ? !isReviewRating(e.rating) || e.targetEventId !== undefined ||
      (e.attemptPath !== undefined && e.attemptPath !== reviewAttemptPath(e.reviewId, e.attemptId)) :
      e.kind !== 'undo' || !isReviewKey(e.targetEventId) || e.rating !== undefined || e.attemptPath !== undefined)) {
    throw Error('重练事件损坏。');
  }
  return e;
}

export function validateReviewBatch(value: unknown): ReviewBatch {
  const batch = value as ReviewBatch;
  if (!batch || batch.version !== 1 || !isReviewId(batch.batchId) || !Array.isArray(batch.events) || !batch.events.length) {
    throw Error('重练事件批次损坏。');
  }
  return { version: 1, batchId: batch.batchId, events: batch.events.map(e => Object.freeze(validateReviewEvent(e))) };
}

export function validateUndoTargets(events: readonly ReviewEvent[]) {
  const reviews = new Map(events.filter(e => e.kind === 'review').map(e => [e.eventId, e.reviewId]));
  if (events.some(e => e.kind === 'undo' && reviews.get(e.targetEventId!) !== e.reviewId)) {
    throw Error('部分重练历史尚未同步完成（存在缺少原记录的撤销事件），请等待所有设备同步完成后再导出备份。');
  }
}

const validPoints = (points: unknown) => Array.isArray(points) &&
  points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite));
const validPressures = (pressures: unknown) => Array.isArray(pressures) && pressures.every(Number.isFinite);

/** Attempts are self-contained vectors. No private asset IDs, links or document anchors. */
function snapshotAttemptElement(element: Element): Element {
  const data = element.customData;
  if (!isReviewKey(element.id) || !['freedraw', 'line', 'arrow', 'rectangle', 'ellipse', 'diamond', 'text'].includes(element.type) ||
    ![element.x, element.y, element.width, element.height, element.angle, element.strokeWidth].every(Number.isFinite) ||
    (element.type === 'text' && typeof element.text !== 'string') ||
    (['freedraw', 'line', 'arrow'].includes(element.type) && (!('points' in element) || !validPoints(element.points) || !element.points.length)) ||
    (element.type === 'freedraw' && !validPressures(element.pressures)) ||
    (data?.inkRawPoints !== undefined && !validPoints(data.inkRawPoints)) ||
    (data?.inkRawPressures !== undefined && !validPressures(data.inkRawPressures))) throw Error('作答笔迹损坏或包含不支持的外部资源。');
  const customData = {
    ...(data?.inkKind && { inkKind: data.inkKind }),
    ...(data?.inkRawPoints && { inkRawPoints: data.inkRawPoints }),
    ...(data?.inkRawPressures && { inkRawPressures: data.inkRawPressures }),
  };
  return snapshotElement({ ...element, link: null, customData: Object.keys(customData).length ? customData : undefined });
}
export function validatePracticeAttempt(value: unknown): PracticeAttempt {
  const a = value as PracticeAttempt;
  if (!a || a.version !== 1 || !isReviewId(a.reviewId) || !isReviewKey(a.attemptId) || !isTime(a.createdAt) ||
    !isReviewRating(a.rating) || !Number.isFinite(a.width) || a.width <= 0 || !Number.isFinite(a.height) || a.height <= 0 ||
    (a.note !== undefined && typeof a.note !== 'string') || !Array.isArray(a.elements)) throw Error('作答记录损坏。');
  return { version: 1, attemptId: a.attemptId, reviewId: a.reviewId, createdAt: a.createdAt, rating: a.rating,
    width: a.width, height: a.height, ...(a.note !== undefined && { note: a.note }),
    elements: a.elements.filter(e => !e.isDeleted).map(snapshotAttemptElement) };
}
export function validateReviewBackup(value: unknown): ReviewBackupPayload {
  const backup = value as ReviewBackupPayload;
  if (!backup || backup.version !== 1 || !isTime(backup.exportedAt) ||
    !Array.isArray(backup.events) || !Array.isArray(backup.attempts)) throw Error('重练备份格式损坏。');
  const events = backup.events.map(validateReviewEvent), attempts = backup.attempts.map(validatePracticeAttempt);
  validateUndoTargets(events);
  const byPath = new Map(attempts.map(a => [reviewAttemptPath(a.reviewId, a.attemptId), a]));
  const referenced = new Set(events.flatMap(e => e.attemptPath ? [e.attemptPath] : []));
  if (byPath.size !== attempts.length || byPath.size !== referenced.size || events.some(e => e.attemptPath && byPath.get(e.attemptPath)?.rating !== e.rating)) {
    throw Error('重练备份中的作答记录缺失或不一致。');
  }
  return { version: 1, exportedAt: backup.exportedAt, events, attempts };
}
