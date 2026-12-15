import {
  dateChrono, defineScheduler, schedulerDesiredRetentionMiddleware, schedulerFuzzingMiddleware,
  schedulerLearningStepsMiddleware, schedulerMaximumIntervalMiddleware, schedulerMonotonicIntervalMiddleware,
  schedulerScheduledDaysMiddleware, schedulerStatsMiddleware,
} from 'ts-fsrs';
import { FSRS6_DEFAULT_WEIGHTS, FSRS6Model } from 'ts-fsrs/models/fsrs-6';
import {
  formatIntervalZh, isReviewRating, normalizeConceptPaths, normalizeRetention,
  type PracticeCardState, type PracticeItem, type ReviewEvent,
} from './review-model';

// Keep the model and policy independent of the package's default scheduler version.
const definition = defineScheduler({ model: FSRS6Model, chrono: dateChrono }).use(
  schedulerDesiredRetentionMiddleware, schedulerFuzzingMiddleware, schedulerStatsMiddleware,
  schedulerScheduledDaysMiddleware, schedulerLearningStepsMiddleware,
  schedulerMaximumIntervalMiddleware, schedulerMonotonicIntervalMiddleware,
);
function scheduler(desiredRetention: number) {
  return definition.create({ config: {
    weights: [...FSRS6_DEFAULT_WEIGHTS], fractionalDays: false, desiredRetention, enableFuzz: false,
    enableShortTerm: true, learningSteps: ['1m', '10m'], relearningSteps: ['10m'], numRelearningSteps: 1,
    allowModelOverride: false, maximumInterval: 36500,
  } });
}

export function compareReviewEvents(a: ReviewEvent, b: ReviewEvent) {
  return a.reviewedAt - b.reviewedAt || (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0);
}

export function replayReviewEvents(reviewId: string, events: readonly ReviewEvent[], now = Date.now(), retention = .9): PracticeCardState {
  const ids = new Set<string>(), attempts = new Set<string>(), undone = new Set<string>();
  const reviews: ReviewEvent[] = [];
  for (const event of events.filter(e => e.reviewId === reviewId).sort(compareReviewEvents)) {
    if (ids.has(event.eventId)) continue;
    if (event.kind === 'undo' && event.targetEventId) undone.add(event.targetEventId);
    else if (event.kind === 'review' && isReviewRating(event.rating)) {
      // Reserve the attempt even when undone, so a duplicate cannot resurrect a score.
      if (!attempts.has(event.attemptId)) reviews.push(event);
      attempts.add(event.attemptId);
    } else continue;
    ids.add(event.eventId);
  }
  const history = reviews.filter(e => !undone.has(e.eventId)), last = history.at(-1);
  // dateChrono reserves timestamp zero. A whole UTC day preserves all day boundaries.
  const offset = now === 0 || history[0]?.reviewedAt === 0 ? 86400000 : 0;
  const date = (time: number) => new Date(time + offset);
  let previousRetention = normalizeRetention(retention);
  const current = scheduler(previousRetention);
  let card = current.newCard({ now: date(history[0]?.reviewedAt ?? now), cardId: reviewId });
  let policy = current;
  for (const event of history) {
    const recorded = normalizeRetention(event.retention);
    if (recorded !== previousRetention) { policy = scheduler(recorded); previousRetention = recorded; }
    card = policy.review({ card, grade: event.rating!, now: date(event.reviewedAt) }).card;
  }
  const previews = {} as PracticeCardState['previews'];
  const previewAt = Math.max(now, last?.reviewedAt ?? now);
  for (const { grade, card: next } of current.preview({ card, now: date(previewAt) })) {
    const dueAt = next.dueAt.getTime() - offset, intervalMs = dueAt - now;
    previews[grade] = { dueAt, intervalMs, intervalLabel: formatIntervalZh(intervalMs) };
  }
  return {
    reviewId, state: (['new', 'learning', 'review', 'relearning'] as const)[card.state],
    dueAt: card.dueAt.getTime() - offset, lastReviewAt: last?.reviewedAt ?? null,
    stability: card.stability, difficulty: card.difficulty, reps: card.reps, lapses: card.lapses,
    lastRating: last?.rating ?? null, historyCount: history.length, lastEventId: last?.eventId ?? null, previews,
  };
}

type States = ReadonlyMap<string, PracticeCardState>;
export interface PracticeQueueOptions {
  mode: 'due' | 'blind' | 'concept' | 'document';
  now?: number;
  conceptPath?: string;
  documentId?: string;
  limit?: number;
}
function due(state: PracticeCardState | undefined, now: number) {
  return !state || state.state === 'new' || state.dueAt <= now;
}
function weak(state?: PracticeCardState) {
  return state?.state === 'relearning' || state?.lastRating === 1 || state?.lastRating === 2;
}
function interleave(items: PracticeItem[], limit: number) {
  for (let i = 1; i < Math.min(items.length, limit); i++) {
    const previous = items[i - 1].concepts;
    if (!previous.length) continue;
    let j = i;
    while (j < items.length && items[j].concepts.some(path => previous.includes(path))) j++;
    if (j === items.length && previous.length === 1) break;
    if (j > i && j < items.length) items.splice(i, 0, ...items.splice(j, 1));
  }
  return items.slice(0, limit);
}

export function buildPracticeQueue(items: readonly PracticeItem[], states: States, options: PracticeQueueOptions): PracticeItem[] {
  const { mode, now = Date.now() } = options;
  const limit = Math.max(0, Math.floor(options.limit ?? items.length));
  const state = (item: PracticeItem) => states.get(item.reviewId);
  const last = (item: PracticeItem) => state(item)?.lastReviewAt ?? -1;
  const dueFirst = (a: PracticeItem, b: PracticeItem) => Number(due(state(b), now)) - Number(due(state(a), now));
  const active = items.filter(item => !item.suspended);
  if (mode === 'document') return active.filter(item => item.documentId === options.documentId)
    .sort((a, b) => dueFirst(a, b) || a.pageNumber - b.pageNumber || a.rect.y - b.rect.y || a.rect.x - b.rect.x).slice(0, limit);
  if (mode === 'concept') {
    const [path] = normalizeConceptPaths([options.conceptPath ?? '']);
    return active.filter(item => item.concepts.includes(path)).sort((a, b) => dueFirst(a, b) || last(a) - last(b)).slice(0, limit);
  }
  const urgency = (item: PracticeItem) => {
    const s = state(item);
    if (!s || s.state === 'new') return 0;
    return 1 + Number(weak(s)) + (now - s.dueAt) / (Math.max(s.stability, .1) * 86400000);
  };
  const priority = (a: PracticeItem, b: PracticeItem) => dueFirst(a, b) || urgency(b) - urgency(a) || last(a) - last(b);
  if (mode === 'due') return interleave(active.filter(item => due(state(item), now)).sort(priority), limit);

  const groups = new Map<string, PracticeItem[]>();
  for (const item of active.sort(priority)) {
    for (const path of item.concepts.length ? item.concepts : ['']) {
      const group = groups.get(path) ?? [];
      group.push(item);
      groups.set(path, group);
    }
  }
  for (const [path, group] of groups) {
    const recent = group.reduce((a, b) => last(b) > last(a) ? b : a);
    if (!path || last(recent) < 0) continue;
    // A just-failed prompt may already be due. Test transfer before repeating that exact prompt.
    group.sort((a, b) => Number(a.reviewId === recent.reviewId) - Number(b.reviewId === recent.reviewId) ||
      dueFirst(a, b) || Number(a.documentId === recent.documentId) - Number(b.documentId === recent.documentId) || priority(a, b));
  }
  const result: PracticeItem[] = [], seen = new Set<string>();
  let rounds = [...groups.values()].sort((a, b) => dueFirst(a[0], b[0])).map(group => group.values());
  while (rounds.length && result.length < limit) {
    const remaining = [];
    for (const group of rounds) {
      let next = group.next();
      while (!next.done && seen.has(next.value.reviewId)) next = group.next();
      if (next.done) continue;
      result.push(next.value);
      seen.add(next.value.reviewId);
      if (result.length === limit) break;
      remaining.push(group);
    }
    rounds = remaining;
  }
  return interleave(result, limit);
}

export interface PracticeStats {
  total: number;
  due: number;
  newCount: number;
  learningCount: number;
  reviewCount: number;
  weakCount: number;
}
export function summarizePracticeStats(items: readonly PracticeItem[], states: States, now = Date.now()) {
  const empty = (): PracticeStats => ({ total: 0, due: 0, newCount: 0, learningCount: 0, reviewCount: 0, weakCount: 0 });
  const global = empty(), byConcept = new Map<string, PracticeStats>(), byDocument = new Map<string, PracticeStats>();
  for (const item of items) {
    if (item.suspended) continue;
    const state = states.get(item.reviewId);
    const add = (stats: PracticeStats) => {
      stats.total++;
      if (due(state, now)) stats.due++;
      if (!state || state.state === 'new') stats.newCount++;
      else if (state.state === 'review') stats.reviewCount++;
      else stats.learningCount++;
      if (weak(state)) stats.weakCount++;
      return stats;
    };
    add(global);
    byDocument.set(item.documentId, add(byDocument.get(item.documentId) ?? empty()));
    for (const path of item.concepts) byConcept.set(path, add(byConcept.get(path) ?? empty()));
  }
  return { global, byConcept, byDocument };
}
