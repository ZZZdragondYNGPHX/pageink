import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCanvas, Image } from '@napi-rs/canvas';
import { build } from 'esbuild';
import { strToU8, strFromU8, unzipSync, zipSync } from 'fflate';
import { InvalidReviewBackup, pack, unpack } from '../src/archive';
import { prepareClipboardForSession } from '../src/clipboard';
import { sanitizeForLibrary } from '../src/elements-library';
import { cloneElements } from '../src/geometry';
import { newManifest, parseManifest, uid, type Element, type Region } from '../src/model';
import { normalizePreferences, PreferenceStore } from '../src/preferences';
import { buildPracticeQueue, replayReviewEvents, summarizePracticeStats } from '../src/review-fsrs';
import {
  cloneRegionWithoutPractice, formatIntervalZh, normalizeConceptPaths, validateInkReviewAnchor,
  reviewAttemptPath, stripDuplicatedReviews, stripNewReviewConflicts, validateReviewBackup,
  type InkReviewAnchor, type PracticeCardState, type PracticeItem, type ReviewEvent,
} from '../src/review-model';
import { ATTEMPTS_DIR, EVENTS_DIR, IncompleteReviewHistoryError, REVIEW_ROOT, ReviewStore } from '../src/review-store';
import { Session } from '../src/session';
import { DocumentStore, forkDocument, type FileIO } from '../src/storage';
import { createTapeElement, tapeIntersectsRect, toggleTapeElement } from '../src/tape';

const now = Date.UTC(2026, 0, 1), day = 86400000;
const concept = '数学/微积分.md', otherConcept = '数学/概率论.md';
const anchor = (reviewId: string = uid()): InkReviewAnchor => ({ version: 1, reviewId, createdAt: now, concepts: [concept] });
function region(pageId: string): Region {
  return { id: uid(), pageId, x: 20, y: 300, width: 200, height: 100, title: '分步计算',
    practice: { ...anchor(), maskMode: 'cutoff', cutoffY: 35 } };
}
function tape(reviewId: string = uid()) {
  const element = createTapeElement(3, 12, 70, 25, '#3366cc');
  element.customData!.inkReview = anchor(reviewId);
  return element;
}

test('schema 1 accepts old manifests and strictly validates normalized, relative practice metadata', () => {
  const m = newManifest('课堂', 'pages');
  const r = region(m.pages[0].id);
  m.regions = [cloneRegionWithoutPractice(r)];
  assert.deepEqual(parseManifest(JSON.stringify(m)), m);
  assert.ok(r.practice);
  r.practice.concepts = ['  /数学/微积分.md ', concept, '', otherConcept];
  m.regions = [r];
  const parsed = parseManifest(JSON.stringify(m));
  assert.equal(parsed.schema, 1);
  assert.deepEqual(parsed.regions[0].practice?.concepts, [concept, otherConcept]);
  for (const bad of [null, false, {}, { version: 2 }, { reviewId: 'not-a-uuid' }, { createdAt: -1 }, { prompt: [] },
    { concepts: [null] }, { concepts: ['../file.md'] }, { maskMode: 'cover' }, { cutoffY: undefined },
    { cutoffY: 0 }, { cutoffY: 100 }, { cutoffY: -1 }, { cutoffY: '10' }]) {
    const practice = bad && typeof bad === 'object' && Object.keys(bad).length ? { ...r.practice, ...bad } : bad;
    assert.throws(() => parseManifest(JSON.stringify({ ...m, regions: [{ ...r, practice }] })));
  }
  assert.throws(() => validateInkReviewAnchor({ ...anchor(), maskMode: 'full' }));
  for (const path of ['x/../p.md', 'a\\b.md', 'C:/file.md', 'p.pdf', 'a/./note.md']) assert.throws(() => normalizeConceptPaths([path]));
});

test('review preferences clamp stored and live retention and keep independent switches', () => {
  assert.deepEqual(normalizePreferences({}).review, { desiredRetention: .9, blindMode: true, saveAttemptByDefault: true });
  const prefs = new PreferenceStore(normalizePreferences({ review: { desiredRetention: .98, blindMode: false } }));
  assert.equal(prefs.get().review.desiredRetention, .97);
  prefs.update({ review: { desiredRetention: .1, saveAttemptByDefault: false } });
  assert.deepEqual(prefs.get().review, { desiredRetention: .75, blindMode: false, saveAttemptByDefault: false });
  prefs.update({ review: { desiredRetention: NaN } });
  assert.equal(prefs.get().review.desiredRetention, .9);
  prefs.flush();
  assert.deepEqual([1, 600000, 7200000, day, 4 * day, 60 * day, 438 * day].map(formatIntervalZh),
    ['<1 分钟', '10 分钟', '2 小时', '1 天', '4 天', '2 个月', '1.2 年']);
});

function score(reviewId: string, patch: Partial<ReviewEvent> = {}): ReviewEvent {
  return { version: 1, eventId: uid(), attemptId: uid(), reviewId, kind: 'review', reviewedAt: now,
    rating: 3, schedulerVersion: 'fsrs-6', retention: .9, writerId: 'A', ...patch };
}

test('FSRS-6 uses fixed short steps and deterministic previews, with historical retention preserved', () => {
  const id = uid();
  const fresh = replayReviewEvents(id, [], now);
  assert.deepEqual(Object.values(fresh.previews).map(p => p.intervalMs), [60000, 330000, 600000, 8 * day]);
  const first = score(id, { rating: 4 }), second = score(id, { reviewedAt: now + 9 * day, rating: 1 });
  const state = replayReviewEvents(id, [first, second], now + 9 * day);
  assert.deepEqual(state, replayReviewEvents(id, [second, first, second, score(uid())], now + 9 * day));
  assert.equal(state.lapses, 1);
  assert.equal(state.state, 'relearning');
  assert.equal(state.lastEventId, second.eventId);
  const again = replayReviewEvents(id, [first], now, .99);
  assert.equal(again.dueAt, fresh.previews[4].dueAt);
  assert.equal(again.stability, 8.2956);
  assert.deepEqual(again, replayReviewEvents(id, [first], now, .97));
  assert.deepEqual(replayReviewEvents(id, [], 0, .7), replayReviewEvents(id, [], 0, .75));
});

test('replay resolves equal timestamps, retries and undo without resurrecting duplicate attempts', () => {
  const id = uid(), a = score(id, { eventId: 'a' }), b = score(id, { eventId: 'b', rating: 4 });
  const duplicate = { ...a, eventId: 'c', rating: 1 as const };
  const undo = score(id, { kind: 'undo', rating: undefined, targetEventId: a.eventId, reviewedAt: now + day });
  const history = [b, duplicate, a, a];
  const expected = replayReviewEvents(id, [a, b], now);
  assert.deepEqual(replayReviewEvents(id, history, now), expected);
  assert.equal(expected.historyCount, 2);
  assert.equal(expected.lastRating, 4);
  assert.deepEqual(replayReviewEvents(id, [undo, ...history], now), replayReviewEvents(id, [b], now));
  assert.deepEqual(replayReviewEvents(id, [undo, a, duplicate], now), replayReviewEvents(id, [], now));
});

function item(documentId: string, path = concept, pageNumber = 1, y = 0): PracticeItem {
  return { kind: 'region', reviewId: uid(), maskMode: 'full', concepts: [path], createdAt: now,
    documentId, documentPath: documentId + '.inknote', documentTitle: documentId, pageId: uid(),
    pageNumber, title: '题目', rect: { x: 0, y, width: 100, height: 100 } };
}
function practiced(item: PracticeItem, reviewedAt: number, rating: 1 | 4 = 4) {
  return replayReviewEvents(item.reviewId, [score(item.reviewId, { reviewedAt, rating })], now);
}
test('due interleaves concepts, document and concept sort within scope, suspended items are absent from stats', () => {
  const a = item('one', concept, 3), b = item('one', concept, 1, 70), c = item('one', otherConcept, 1, 20);
  const d = item('two'), suspended = { ...item('one'), suspended: true };
  const items = [a, b, c, d, suspended];
  const states = new Map([[a.reviewId, practiced(a, now - day, 1)], [d.reviewId, practiced(d, now)]]);
  assert.deepEqual(buildPracticeQueue(items, states, { mode: 'due', now }), [a, c, b]);
  assert.deepEqual(buildPracticeQueue(items, states, { mode: 'document', documentId: 'one', now }), [c, b, a]);
  assert.deepEqual(buildPracticeQueue(items, states, { mode: 'concept', conceptPath: '/' + concept, now }), [b, a, d]);
  assert.deepEqual(buildPracticeQueue(items, states, { mode: 'due', limit: 0, now }), []);
  const stats = summarizePracticeStats(items, states, now);
  assert.deepEqual(stats.global, { total: 4, due: 3, newCount: 2, learningCount: 1, reviewCount: 1, weakCount: 1 });
  assert.equal(stats.byConcept.get(concept)?.total, 3);
  assert.equal(stats.byDocument.get('one')?.due, 3);
});
test('blind alternates documents within a concept, rotates groups and deduplicates multi-concept items', () => {
  const recent = item('one'), same = item('one'), other = item('two'), next = item('three', otherConcept);
  same.concepts.push(otherConcept);
  const items = [same, recent, other, next, { ...item('four'), suspended: true }];
  const states = new Map<string, PracticeCardState>([[recent.reviewId, practiced(recent, now)]]);
  const blind = (limit?: number) => buildPracticeQueue(items, states, { mode: 'blind', now, limit });
  assert.deepEqual(blind(1), [other]);
  assert.equal(new Set(blind()).size, 4);
  assert.ok(blind()[1].concepts.includes(otherConcept));
  for (const i of [other, same, next]) states.set(i.reviewId, practiced(i, now - day));
  assert.deepEqual(buildPracticeQueue([recent, same, other], states, { mode: 'blind', now, limit: 1 }), [other]);
  assert.deepEqual(buildPracticeQueue([recent, same], states, { mode: 'blind', now, limit: 1 }), [same]);
  assert.deepEqual(buildPracticeQueue([recent, same, other], states, { mode: 'due', now }), []);
  states.set(recent.reviewId, practiced(recent, now - 120000, 1));
  assert.deepEqual(buildPracticeQueue([recent, other], states, { mode: 'blind', now, limit: 1 }), [other]);
});

class Vault implements FileIO {
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>();
  reads: string[] = [];
  writes: string[] = [];
  async exists(path: string) { return this.dirs.has(path) || this.files.has(path); }
  async mkdir(path: string) { this.dirs.add(path); }
  async remove(path: string) { this.files.delete(path); }
  async read(path: string) { return strFromU8(new Uint8Array(await this.readBinary(path))); }
  async readBinary(path: string) {
    this.reads.push(path);
    const bytes = this.files.get(path);
    if (!bytes) throw Error('缺少文件 ' + path);
    return bytes.slice().buffer;
  }
  async write(path: string, data: string) { this.writes.push(path); this.files.set(path, strToU8(data)); }
  async writeBinary(path: string, bytes: ArrayBuffer) { this.writes.push(path); this.files.set(path, new Uint8Array(bytes).slice()); }
  async list(path: string) { return [...this.files.keys()].filter(key => key.startsWith(path + '/')); }
}

function ink() {
  return { ...tape(), type: 'freedraw', link: 'obsidian://private', points: [[0, 0], [10, 30]], pressures: [.2, .7],
    simulatePressure: false, customData: { inkKind: 'pen', inkRawPoints: [[0, 0], [1.25, 9], [10, 30]], inkRawPressures: [.2, .4, .7],
      source: { document: 'private', page: 'page' }, pageinkAnchor: { version: 1, elementId: 'private' },
      inkReview: anchor() } } as unknown as Element;
}
const answer = () => ({ width: 200, height: 100, elements: [ink()] });

test('concurrent retries write one independent answer before its event, preserve raw data, never write the note or revisions', async () => {
  const io = new Vault(), m = newManifest('原件', 'pages'), path = '原件.inknote';
  await io.write(path, JSON.stringify(m));
  io.writes.length = 0;
  const store = new ReviewStore(io, 'writer-1'), id = uid(), attempt = answer();
  let notices = 0;
  const unsubscribe = store.subscribe(() => { notices++; });
  const input = { reviewId: id, rating: 3 as const, attemptId: uid(), attempt, reviewedAt: now, note: '步骤', retention: .99 };
  const [first, retry] = await Promise.all([store.recordReview(input), store.recordReview(input)]);
  assert.equal(first.eventId, retry.eventId);
  assert.equal(first.retention, .97);
  assert.equal(io.writes.length, 2);
  assert.equal(io.writes[0], `${ATTEMPTS_DIR}/${id}/${input.attemptId}.json`);
  const batch = JSON.parse(await io.read(io.writes[1]));
  assert.deepEqual(batch, { version: 1, batchId: batch.batchId, events: [first] });
  assert.match(io.writes[1], new RegExp(`^${EVENTS_DIR}/[0-9]+-${batch.batchId}\\.json$`));
  const [saved] = await store.listAttempts(id);
  assert.equal(saved.note, '步骤');
  assert.equal(saved.elements[0].link, null);
  assert.deepEqual(saved.elements[0].customData, { inkKind: 'pen', inkRawPoints: [[0, 0], [1.25, 9], [10, 30]], inkRawPressures: [.2, .4, .7] });
  assert.ok(Object.isFrozen(saved.elements[0].customData?.inkRawPoints));
  assert.ok(attempt.elements[0].customData?.inkReview);
  const undo = await store.undoReview(first.eventId, id);
  assert.equal((await store.undoReview(first.eventId, id)).eventId, undo.eventId);
  assert.equal((await store.recordReview(input)).eventId, first.eventId);
  assert.equal((await store.getState(id)).state, 'new');
  assert.equal(notices, 2);
  unsubscribe();
  await store.recordReview({ reviewId: id, rating: 1 });
  assert.equal(notices, 2);
  assert.ok(io.writes.every(p => p.startsWith(REVIEW_ROOT + '/') && !p.includes('/revisions/') && !p.endsWith('.inknote')));
  assert.equal(await io.read(path), JSON.stringify(m));
});

test('merges fresh remote shards, isolates corrupt rows, preserves a truncated tail, and serializes subsequent writes', async () => {
  const io = new Vault(), a = new ReviewStore(io, 'a'), b = new ReviewStore(io, 'b'), id = uid(), newId = uid();
  const one = await a.recordReview({ reviewId: id, rating: 3, reviewedAt: now });
  const shard = EVENTS_DIR + '/a.jsonl', original = JSON.stringify(one) + '\n';
  await io.write(shard, original + original + '{}\n{"truncated"');
  await b.recordReview({ reviewId: id, rating: 4, reviewedAt: now + day });
  assert.equal(await io.read(shard), original + original + '{}\n{"truncated"');
  assert.equal((await a.listEvents(id)).length, 2);
  assert.equal(a.diagnostics.length, 2);
  assert.match(a.diagnostics[1], /第 4 行/);
  assert.equal((await b.recordReview({ reviewId: id, rating: 3, attemptId: one.attemptId })).eventId, one.eventId);
  await Promise.all([1, 2, 3].map(i => a.recordReview({ reviewId: id, rating: 2, reviewedAt: now + (i + 1) * day })));
  const states = await b.getAllStates([id, newId], now + 8 * day);
  assert.equal(states.get(id)?.historyCount, 5);
  assert.equal(states.get(newId)?.state, 'new');
  assert.equal(await io.read(shard), original + original + '{}\n{"truncated"');
  assert.equal((await new ReviewStore(io).listEvents()).length, 5);
});

test('shared writer settings produce independent immutable batches and isolate damaged sync files', async () => {
  const io = new Vault(), writer = uid(), reviewId = uid();
  const a = new ReviewStore(io, writer), b = new ReviewStore(io, writer);
  const [later, earlier] = await Promise.all([
    a.recordReview({ reviewId, rating: 2, reviewedAt: now + 1, attempt: answer() }),
    b.recordReview({ reviewId, rating: 4, reviewedAt: now, attempt: answer() }),
  ]);
  const paths = await io.list(EVENTS_DIR);
  assert.equal(paths.length, 2);
  for (const path of paths) {
    const batch = JSON.parse(await io.read(path));
    assert.match(batch.batchId, /^[a-f0-9-]{36}$/);
    assert.ok(path.endsWith(`-${batch.batchId}.json`));
    assert.equal(batch.events.length, 1);
  }
  const before = structuredClone(io.files);
  const undo = await b.undoReview(earlier.eventId, reviewId);
  assert.equal((await io.list(EVENTS_DIR)).length, 3);
  for (const [path, original] of before) assert.deepEqual(io.files.get(path), original);
  const incomplete = EVENTS_DIR + '/sync.json';
  await io.write(incomplete, '{"version":');
  await io.write(EVENTS_DIR + '/partial.json', JSON.stringify({ version: 1, batchId: uid(), events: [score(reviewId), {}] }));
  assert.deepEqual(await a.listEvents(), [earlier, later, undo]);
  assert.equal(a.diagnostics.length, 2);
  await io.write(incomplete, JSON.stringify({ version: 1, batchId: uid(), events: [earlier] }));
  assert.deepEqual(await a.listEvents(), [earlier, later, undo]);
  assert.equal(a.diagnostics.length, 1);
  assert.equal((await b.listAttempts(reviewId)).length, 2);
});

test('partially written scores and undo batches roll back without touching existing attempts or legacy history', async () => {
  const io = new Vault(), store = new ReviewStore(io), reviewId = uid(), attemptId = uid();
  const first = await store.recordReview({ reviewId, rating: 1, attempt: answer() });
  await io.write(EVENTS_DIR + '/legacy.jsonl', JSON.stringify(score(reviewId)));
  await io.write(reviewAttemptPath(reviewId, attemptId), 'already synced');
  const before = structuredClone(io.files);
  await assert.rejects(store.recordReview({ reviewId, rating: 3, attemptId, attempt: answer() }), /未覆盖/);
  const write = io.write.bind(io);
  for (const dir of [ATTEMPTS_DIR, EVENTS_DIR]) {
    io.write = async (path, data) => {
      if (!path.startsWith(dir + '/')) return write(path, data);
      await write(path, data.slice(0, 12));
      throw Error('partial write');
    };
    await assert.rejects(store.recordReview({ reviewId, rating: 4, attempt: answer() }), /partial write/);
    assert.deepEqual(io.files, before);
  }
  await assert.rejects(store.undoReview(first.eventId, reviewId), /partial write/);
  assert.deepEqual(io.files, before);
  assert.equal((await store.listEvents()).length, 2);
});

test('an undo arriving before its review blocks only affected backups until sync completes', async () => {
  const io = new Vault(), store = new ReviewStore(io), reviewId = uid(), original = score(reviewId);
  const undo = score(reviewId, { kind: 'undo', targetEventId: original.eventId, attemptId: original.attemptId, rating: undefined });
  await io.mkdir(EVENTS_DIR);
  await io.write(EVENTS_DIR + '/remote.jsonl', JSON.stringify(undo));
  const message = '部分重练历史尚未同步完成（存在缺少原记录的撤销事件），请等待所有设备同步完成后再导出备份。';
  await assert.rejects(store.exportBackup(new Set([reviewId])), { message });
  assert.throws(() => validateReviewBackup({ version: 1, exportedAt: now, attempts: [], events: [undo, { ...original, reviewId: uid() }] }), { message });
  assert.deepEqual((await store.exportBackup(new Set([uid()]))).events, []);
  await io.write(EVENTS_DIR + '/remote.json', JSON.stringify({ version: 1, batchId: uid(), events: [original] }));
  assert.equal((await store.exportBackup(new Set([reviewId]))).events.length, 2);
});

test('a truncated undo blocks export until its batch is complete, including when diagnostics were previously empty', async () => {
  const io = new Vault(), writer = new ReviewStore(io), reader = new ReviewStore(io), reviewId = uid();
  const ids = new Set([reviewId]);
  const event = await writer.recordReview({ reviewId, rating: 4, attempt: answer() });
  assert.deepEqual((await reader.exportBackup(ids)).events, [event]);
  const undo = await writer.undoReview(event.eventId, reviewId);
  const path = io.writes.at(-1)!, batch = await io.read(path);
  await io.write(path, batch.slice(0, -4));
  await assert.rejects(reader.exportBackup(ids), IncompleteReviewHistoryError);
  assert.equal(reader.diagnostics.length, 1);
  assert.equal(await io.read(path), batch.slice(0, -4));
  await io.write(path, batch);
  const backup = await reader.exportBackup(ids);
  assert.deepEqual(reader.diagnostics, []);
  assert.equal(backup.events.length, 2);
  assert.ok(backup.events.some(e => e.eventId === undo.eventId));
  assert.equal(replayReviewEvents(reviewId, backup.events, now).historyCount, 0);
  await io.write(EVENTS_DIR + '/legacy.jsonl', '{');
  await assert.rejects(reader.exportBackup(ids), IncompleteReviewHistoryError);
});

test('unsafe IDs and invalid attempts cannot write outside the store or record a score, and failed writes can retry', async () => {
  const io = new Vault(), store = new ReviewStore(io, '../../private'), reviewId = uid();
  assert.ok(!store.writerId.includes('/'));
  const input = { reviewId, rating: 2 as const, attemptId: uid(), attempt: answer() };
  await assert.rejects(store.recordReview({ ...input, attemptId: '../x' }));
  await assert.rejects(store.recordReview({ ...input, reviewId: '../x' }));
  await assert.rejects(store.recordReview({ ...input, attempt: { ...input.attempt, height: NaN } }));
  await assert.rejects(store.recordReview({ ...input, attempt: { ...input.attempt, elements: [{ ...ink(), x: NaN }] } }));
  assert.equal(io.writes.length, 0);
  const write = io.write.bind(io);
  io.write = async () => { throw Error('写入中断'); };
  await assert.rejects(store.recordReview(input), /写入中断/);
  assert.deepEqual(await store.listEvents(), []);
  io.write = write;
  await store.recordReview(input);
  assert.equal((await store.listEvents()).length, 1);
});

async function notebook() {
  const io = new Vault(), m = newManifest('题库', 'pages'), page = m.pages[0], t = tape();
  const r = region(page.id);
  m.regions.push(r);
  const path = '题库.inknote', store = new DocumentStore(io, path, m);
  await store.commit(new Map([[page.id + '/000000', [t, { ...tape(), isDeleted: true }]], ['scratch/000000', [tape()]]]));
  return { io, store, m: store.manifest, page, t, r, path, session: new Session(store) };
}

test('a nonce-only revision reaches history, the dirty block and the reopened note', async t => {
  const { io, session, page, path } = await notebook();
  t.after(() => window.clearTimeout(session.timer));
  const [before, tail] = await session.load(page.id);
  const after = { ...before, versionNonce: before.versionNonce + 1,
    customData: { ...before.customData, inkReview: { ...before.customData!.inkReview!, concepts: [otherConcept] } } };
  session.change(page.id, [after, tail]);
  assert.deepEqual([...session.dirty.keys()], [`${page.id}/000000`]);
  await session.save();
  const saved = async () => (await (await DocumentStore.open(io, path)).readSurface(page.id))[0];
  assert.deepEqual(await saved(), after);
  for (const [action, expected] of [['undo', before], ['redo', after]] as const) {
    const step = session.bodyHistory[action]()!;
    await session.load(page.id);
    session.change(page.id, step.elements, false);
    await session.save();
    assert.deepEqual(await saved(), expected);
  }
});

test('scan reads only live page chunks, clips tape context, caches by revision, and isolates conflict state', async () => {
  const { io, m, page, t, path } = await notebook();
  m.chunks['deleted/000000'] = 'stale.json';
  m.regions.push(region('deleted'));
  await io.write('stale.json', JSON.stringify([tape()]));
  await io.write(path, JSON.stringify(m));
  const reviews = new ReviewStore(io);
  io.reads.length = 0;
  const { items, issues } = await reviews.scanVaultPracticeItems([path, path, 'note.md']);
  assert.deepEqual(issues, []);
  assert.equal(items.length, 2);
  assert.deepEqual(io.reads, [path, m.chunks[page.id + '/000000']]);
  assert.equal(items[0].pageNumber, 1);
  assert.deepEqual(items[0].answerSize, { width: 200, height: 65 });
  assert.equal(items[1].elementId, t.id);
  assert.deepEqual(items[1].answerSize, { width: t.width, height: t.height });
  assert.ok(items[1].rect.width > t.width && items[1].rect.height > t.height);
  assert.equal(items[1].rect.x, 0);
  assert.equal(items[1].rect.y, 0);
  io.reads.length = 0;
  await reviews.scanVaultPracticeItems([path]);
  assert.deepEqual(io.reads, [path]);
  const copy = 'copy.inknote';
  await io.write(copy, JSON.stringify({ ...m, id: uid(), revision: uid() }));
  const conflicts = await reviews.scanVaultPracticeItems([path, copy]);
  assert.equal(conflicts.items.length, 4);
  for (const i of conflicts.items) {
    assert.ok(i.suspended);
    assert.deepEqual(i.conflictPaths, [copy, path]);
  }
  assert.deepEqual((await reviews.scanVaultPracticeItems([path])).items, items);
  await io.write(path, JSON.stringify({ ...m, revision: uid(), regions: [] }));
  assert.equal((await reviews.scanVaultPracticeItems([path])).items.length, 1);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(reviews.scanVaultPracticeItems([path], controller), { name: 'AbortError' });
});

test('scan keeps the full region dimensions for full and tape masks and clamps very short cutoff answers', async () => {
  const { io, store, page, path, r } = await notebook();
  const regions = (['full', 'tapes', 'cutoff'] as const).map(maskMode => ({
    ...r, id: uid(), practice: { ...anchor(), maskMode, cutoffY: r.height - .25 },
  }));
  await store.commit(new Map([[`${page.id}/000000`, [createTapeElement(30, 305, 100, 20, '#fff')]]]),
    { ...store.manifest, regions });
  const { items, issues } = await new ReviewStore(io).scanVaultPracticeItems([path]);
  assert.deepEqual(issues, []);
  assert.deepEqual(items.map(item => item.answerSize), [
    { width: 200, height: 100 }, { width: 200, height: 100 }, { width: 200, height: 1 },
  ]);
});

test('scan retries missing chunks without a new revision and excludes invalid anchors individually', async () => {
  const { io, m, page, path } = await notebook();
  const reviews = new ReviewStore(io);
  const chunk = m.chunks[page.id + '/000000'];
  await io.remove(chunk);
  assert.equal((await reviews.scanVaultPracticeItems([path])).issues.length, 1);
  await io.write(chunk, JSON.stringify([tape('bad'), tape()]));
  const partial = await reviews.scanVaultPracticeItems([path]);
  assert.equal(partial.issues.length, 1);
  assert.equal(partial.items.length, 2);
});

test('a region suspends when its last intersecting tape is deleted, even with other tapes nearby', async () => {
  const { io, store, page, path, r } = await notebook();
  const reviews = new ReviewStore(io), key = page.id + '/000000';
  const region = { ...r, practice: { ...anchor(), maskMode: 'tapes' as const } };
  const cover = createTapeElement(30, 305, 100, 20, '#fff');
  const outside = createTapeElement(30, 400, 100, 20, '#fff');
  const corner = { ...createTapeElement(178, 415, 150, 10, '#fff'), angle: -Math.PI / 4 as Element['angle'] };
  assert.equal(tapeIntersectsRect(corner, region), false);
  await store.commit(new Map([[key, [cover, outside, corner]]]), { ...store.manifest, regions: [region] });
  assert.equal((await reviews.scanVaultPracticeItems([path])).items[0].suspended, undefined);
  await store.commit(new Map([[key, [{ ...cover, isDeleted: true }, outside, corner]]]));
  const { items, issues } = await reviews.scanVaultPracticeItems([path]);
  assert.equal(items.length, 1);
  assert.ok(items[0].suspended);
  assert.match(issues[0], /分步计算.*已无遮挡胶带/);
  assert.deepEqual(buildPracticeQueue(items, new Map(), { mode: 'due', now }), []);
});

test('history and conflict forks isolate review IDs while preserving references across chunks', async () => {
  const { io, store, page, path, t, r } = await notebook();
  const tapeId = t.customData!.inkReview!.reviewId, regionId = r.practice!.reviewId;
  await store.commit(new Map([['scratch/000000', [tape(tapeId), tape(regionId)]]]));
  const record = (await store.recoveryRecords())[0], original = structuredClone(record.manifest);
  const restored = await forkDocument(io, record.manifest, 'copy.inknote');
  const conflict = await store.conflictCopy(new Map(), store.manifest);
  assert.deepEqual(record.manifest, original);
  const copy = await DocumentStore.open(io, 'copy.inknote');
  const [copyTape] = await copy.readSurface(page.id), scratch = await copy.readSurface('scratch');
  assert.notEqual(restored.regions[0].practice!.reviewId, regionId);
  assert.notEqual(copyTape.customData!.inkReview!.reviewId, tapeId);
  assert.equal(scratch[0].customData!.inkReview!.reviewId, copyTape.customData!.inkReview!.reviewId);
  assert.equal(scratch[1].customData!.inkReview!.reviewId, restored.regions[0].practice!.reviewId);
  const { items, issues } = await new ReviewStore(io).scanVaultPracticeItems([path, 'copy.inknote', conflict]);
  assert.deepEqual(issues, []);
  assert.equal(new Set(items.map(i => i.reviewId)).size, 6);
  assert.ok(items.every(i => !i.suspended));
});

test('kernel duplicate and paste preserve the original ID regardless of z-order and leave existing conflicts alone', () => {
  const original = tape(), copy = { ...structuredClone(original), id: uid() }, other = tape();
  const previous = [original, other];
  const [duplicate, kept, unchanged] = stripDuplicatedReviews([copy, ...previous], previous);
  assert.ok(duplicate.customData?.inkTape);
  assert.equal(duplicate.customData?.inkReview, undefined);
  assert.equal(kept, original);
  assert.equal(unchanged, other);
  const existed = (id: string) => previous.some(e => e.id === id);
  const fresh = tape();
  const pasted = stripNewReviewConflicts([copy, ...previous, fresh], existed);
  assert.equal(pasted[0].customData?.inkReview, undefined);
  assert.equal(pasted[1], original);
  assert.equal(pasted[3], fresh);
  assert.ok(original.customData?.inkReview);
  assert.deepEqual(copy.customData?.inkReview, original.customData.inkReview);
  assert.equal(stripNewReviewConflicts([copy, original], () => true)[0], copy);
});

test('cloning, clipboard paste, and library detach identities without breaking same-session references or tape toggles', () => {
  const original = tape(), id = original.customData!.inkReview!.reviewId;
  const refs = { pageinkAnchor: { version: 1, elementId: 'paragraph' },
    pageinkText: { version: 1, path: 'note.md', blockId: 'block', snapshotAsset: 'snapshot', width: 200 },
    pageinkCard: { version: 1, kind: 'ink', archiveAsset: 'asset' } } as const;
  Object.assign(original.customData!, refs);
  const payload = { token: 'clipboard', sourceSessionId: 'source', elements: [original], files: {} };
  const [same] = prepareClipboardForSession(payload, 'source'), [other] = prepareClipboardForSession(payload, 'target');
  const [library] = sanitizeForLibrary([original], {})!.elements;
  for (const e of [same, other, library, ...cloneElements([original])]) {
    assert.equal(e.customData?.inkReview, undefined);
    assert.ok(e.customData?.inkTape);
  }
  for (const key of Object.keys(refs)) {
    assert.deepEqual(same.customData?.[key], original.customData?.[key]);
    assert.equal(other.customData?.[key], undefined);
  }
  assert.equal(toggleTapeElement([original], original.id).elements[0].customData?.inkReview?.reviewId, id);
  assert.equal(original.customData?.inkReview?.reviewId, id);
});

test('default and empty packs omit personal history, while unpack always replaces region and element identities', async () => {
  const { io, session, page, r, t } = await notebook();
  const original = structuredClone(session.manifest);
  await new ReviewStore(io).recordReview({ reviewId: r.practice!.reviewId, rating: 3, attempt: answer(), note: '私人记录' });
  const bytes = await pack(session);
  const empty = await pack(session, undefined, undefined, { reviewBackup: { version: 1, exportedAt: now, events: [], attempts: [] } });
  for (const archive of [bytes, empty]) {
    const files = unzipSync(archive);
    assert.ok(!Object.hasOwn(files, 'review.json'));
    assert.ok(!Object.values(files).some(file => strFromU8(file).includes('私人记录')));
  }
  const target = new Vault();
  const restored = await unpack(target, bytes, 'copy.inknote', undefined, undefined, {
    onReviewBackup: async () => { assert.fail('默认快照不能携带复习记录'); },
  });
  const [copy] = await (await DocumentStore.open(target, 'copy.inknote')).readSurface(page.id);
  assert.notEqual(copy.customData?.inkReview?.reviewId, t.customData!.inkReview!.reviewId);
  assert.ok(copy.customData?.inkReview?.reviewId);
  assert.ok(restored.regions[0].practice);
  assert.notEqual(restored.regions[0].practice.reviewId, r.practice!.reviewId);
  assert.deepEqual(session.manifest, original);
  assert.deepEqual(await new ReviewStore(target).listEvents(), []);
});

test('explicit pack restores filtered history, raw handwriting, same-time order and undo chains after publication', async () => {
  const { io, session, page, r, t } = await notebook();
  const source = new ReviewStore(io, 'original'), id = r.practice!.reviewId, tapeId = t.customData!.inkReview!.reviewId;
  const first = await source.recordReview({ reviewId: id, reviewedAt: now, rating: 4, attempt: answer() });
  await source.recordReview({ reviewId: id, reviewedAt: now, rating: 1 });
  const last = await source.recordReview({ reviewId: tapeId, rating: 2, attempt: answer(), note: '重算' });
  await source.undoReview(last.eventId, tapeId);
  await source.recordReview({ reviewId: uid(), rating: 3, note: '无关题目' });
  const reviewBackup = await source.exportBackup(new Set([id, tapeId]));
  assert.equal(reviewBackup.events.length, 4);
  assert.equal(reviewBackup.attempts.length, 2);
  const bytes = await pack(session, undefined, undefined, { reviewBackup });
  assert.ok(unzipSync(bytes)['review.json']);
  const target = new Vault(), reviews = new ReviewStore(target, 'restored');
  let remap: ReadonlyMap<string, string> = new Map();
  const m = await unpack(target, bytes, 'restored.inknote', undefined, undefined, {
    onReviewBackup: async (payload, mapping) => {
      assert.ok(await target.exists('restored.inknote'));
      remap = mapping;
      assert.equal(await reviews.importBackup(payload, mapping), 4);
    },
  });
  const next = remap.get(id)!, nextTape = remap.get(tapeId)!;
  assert.equal(next, m.regions[0].practice?.reviewId);
  const [element] = await (await DocumentStore.open(target, 'restored.inknote')).readSurface(page.id);
  assert.equal(nextTape, element.customData?.inkReview?.reviewId);
  assert.ok(next && next !== id && nextTape && nextTape !== tapeId);
  const events = await reviews.listEvents();
  assert.ok(events.every(e => !reviewBackup.events.some(old => old.attemptId === e.attemptId || old.eventId === e.eventId)));
  const undo = events.find(e => e.kind === 'undo')!, undone = events.find(e => e.eventId === undo.targetEventId)!;
  assert.equal(undo.attemptId, undone.attemptId);
  assert.equal(undone.reviewId, nextTape);
  assert.equal((await reviews.getState(nextTape)).historyCount, 0);
  const original = await source.getState(id, now), restored = await reviews.getState(next, now);
  assert.deepEqual(restored, { ...original, lastEventId: restored.lastEventId, reviewId: next });
  const [attempt] = await reviews.listAttempts(next);
  assert.notEqual(attempt.attemptId, first.attemptId);
  assert.deepEqual(attempt.elements, (await source.listAttempts(id))[0].elements);
  assert.equal((await reviews.listAttempts(nextTape))[0].note, '重算');
  assert.equal((await reviews.listEvents(id)).length, 0);
});

test('archive validates anchors, rejects damaged backups before publishing, and rolls back on callback failure', async () => {
  const { io, session, m, page, r } = await notebook();
  const source = new ReviewStore(io);
  const reviewId = r.practice!.reviewId;
  await source.recordReview({ reviewId, rating: 4, attempt: answer() });
  const reviewBackup = await source.exportBackup(new Set([reviewId]));
  const bytes = await pack(session, undefined, undefined, { reviewBackup }), target = new Vault();
  const files = unzipSync(bytes);
  files['review.json'] = strToU8(JSON.stringify({ ...reviewBackup, attempts: [] }));
  const invalid = zipSync(files);
  await assert.rejects(unpack(target, invalid, 'bad.inknote', undefined, undefined, {
    onReviewBackup: async () => { assert.fail('损坏的备份不能发布'); },
  }), /作答记录/);
  assert.equal(target.writes.length, 0);
  await assert.rejects(unpack(target, bytes, 'bad.inknote', undefined, undefined, {
    onReviewBackup: async () => { throw Error('导入失败'); },
  }), /导入失败/);
  assert.equal(target.files.size, 0);
  await io.write(m.chunks[page.id + '/000000'], JSON.stringify([tape('invalid')]));
  await assert.rejects(pack(session), /重练/);
  const packed = JSON.parse(strFromU8(files['document.json']));
  files[packed.chunks[page.id + '/000000']] = strToU8(JSON.stringify([tape('invalid')]));
  await assert.rejects(unpack(target, zipSync(files), 'bad.inknote'), /重练/);
  assert.equal(target.files.size, 0);
});

test('failed restores roll back partial attempts, batches, entry and resources while retaining existing history', async () => {
  const { io, session, r } = await notebook();
  const source = new ReviewStore(io), reviewId = r.practice!.reviewId;
  for (const rating of [1, 4] as const) await source.recordReview({ reviewId, rating, attempt: answer() });
  const reviewBackup = await source.exportBackup(new Set([reviewId]));
  const bytes = await pack(session, undefined, undefined, { reviewBackup });
  const target = new Vault(), reviews = new ReviewStore(target);
  await reviews.recordReview({ reviewId, rating: 3, attempt: answer() });
  const before = structuredClone(target.files), write = target.write.bind(target);
  for (const failure of ['attempt', 'batch', 'callback', 'cancel']) {
    const controller = new AbortController();
    let attempts = 0;
    target.write = async (path, data) => {
      await write(path, data);
      if (path.startsWith(ATTEMPTS_DIR + '/') && ++attempts === 2 && failure === 'attempt') throw Error('failed attempt');
      if (path.startsWith(EVENTS_DIR + '/') && failure === 'batch') throw Error('failed batch');
    };
    await assert.rejects(unpack(target, bytes, 'restored.inknote', undefined, controller.signal, {
      onReviewBackup: async (backup, remap, written) => {
        assert.equal(await reviews.importBackup(backup, remap, written), 2);
        assert.equal(written.filter(path => path.startsWith(EVENTS_DIR + '/')).length, 1);
        if (failure === 'callback') throw Error('failed callback');
        if (failure === 'cancel') controller.abort();
      },
    }), failure === 'cancel' ? { name: 'AbortError' } : new RegExp('failed ' + failure));
    assert.deepEqual(target.files, before);
    assert.equal((await reviews.listEvents()).length, 1);
  }
});

test('invalid review.json blocks full restore but never prevents an explicit body-only recovery', async () => {
  const { session, page, r } = await notebook(), files = unzipSync(await pack(session));
  const undo = score(r.practice!.reviewId, { kind: 'undo', targetEventId: uid(), rating: undefined });
  for (const invalid of ['{', JSON.stringify({ version: 1, exportedAt: now, events: [undo], attempts: [] })]) {
    const bytes = zipSync({ ...files, 'review.json': strToU8(invalid) }), io = new Vault();
    const onReviewBackup = async () => { assert.fail('invalid review.json must never reach import'); };
    await assert.rejects(unpack(io, bytes, 'full.inknote', undefined, undefined, { onReviewBackup }),
      error => error instanceof InvalidReviewBackup && /review\.json.*仅恢复正文/.test(error.message));
    assert.equal(io.files.size, 0);
    await unpack(io, bytes, 'implicit.inknote');
    await unpack(io, bytes, 'explicit.inknote', undefined, undefined, { skipReviewBackup: true, onReviewBackup });
    for (const path of ['implicit.inknote', 'explicit.inknote']) {
      const copy = await DocumentStore.open(io, path);
      assert.notEqual(copy.manifest.regions[0].practice!.reviewId, r.practice!.reviewId);
      assert.equal((await copy.readSurface(page.id)).length, 2);
    }
    assert.deepEqual(await io.list(REVIEW_ROOT), []);
  }
});

test('a broken review deflate stream is isolated only when the document and all resources still inflate', async () => {
  const { io, session, page, r } = await notebook(), reviews = new ReviewStore(io);
  const reviewId = r.practice!.reviewId;
  await reviews.recordReview({ reviewId, rating: 4, attempt: answer() });
  const reviewBackup = await reviews.exportBackup(new Set([reviewId]));
  const bytes = await pack(session, undefined, undefined, { reviewBackup });
  const corrupt = (name: string) => {
    const offset = Buffer.from(bytes).indexOf(name), header = offset - 30;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.equal(view.getUint32(header, true), 0x04034b50);
    assert.equal(view.getUint16(header + 8, true), 8);
    const extra = view.getUint16(header + 28, true);
    bytes[offset + name.length + extra] |= 6; // Reserved DEFLATE block type, intact ZIP directory.
  };
  corrupt('review.json');
  const target = new Vault(), onReviewBackup = async () => { assert.fail('damaged history reached import'); };
  await assert.rejects(unpack(target, bytes, 'default.inknote'), InvalidReviewBackup);
  await assert.rejects(unpack(target, bytes, 'full.inknote', undefined, undefined, { onReviewBackup }),
    error => error instanceof InvalidReviewBackup && /压缩数据损坏.*仅恢复正文/.test(error.message));
  assert.equal(target.writes.length, 0);
  await unpack(target, bytes, 'body.inknote', undefined, undefined, { skipReviewBackup: true, onReviewBackup });
  const restored = await DocumentStore.open(target, 'body.inknote');
  assert.equal((await restored.readSurface(page.id)).length, 2);
  assert.notEqual(restored.manifest.regions[0].practice!.reviewId, reviewId);
  assert.deepEqual(await target.list(REVIEW_ROOT), []);
  corrupt('resources/000000');
  for (const skipReviewBackup of [false, true]) {
    await assert.rejects(unpack(target, bytes, 'broken.inknote', undefined, undefined, { skipReviewBackup, onReviewBackup }),
      error => error instanceof Error && !(error instanceof InvalidReviewBackup) && /invalid block type/.test(error.message));
  }
  assert.equal(await target.exists('broken.inknote'), false);
});

// Render through the production preview pipeline with a native Skia canvas. Supply the
// browser-only kernel's zero-padded SVG for a single stroke, with its origin at the ink bounds.
const preview = await build({ entryPoints: ['src/preview.ts'], bundle: true, write: false,
  format: 'cjs', platform: 'node', target: 'es2022', external: ['@excalidraw/excalidraw'] });
const kernel = {
  getCommonBounds: ([e]: Element[]) => [e.x, e.y, e.x + e.width, e.y + e.height],
  exportToSvg: async ({ elements: [e] }: { elements: Element[] }) => {
    const attrs: Record<string, string> = {};
    return {
      setAttribute: (key: string, value: string) => { attrs[key] = value; },
      get outerHTML() {
        return `<svg xmlns="http://www.w3.org/2000/svg" width="${attrs.width}" height="${attrs.height}" viewBox="${attrs.viewBox}"><path d="M0 2 H${e.width}" stroke="#000" stroke-width="4"/></svg>`;
      },
    };
  },
};
const { renderPracticeArea }: typeof import('../src/preview') = new Function('module', 'require', 'createEl', 'Image', 'Blob', 'URL',
  preview.outputFiles[0].text + '\nreturn module.exports;')({}, () => kernel, () => createCanvas(1, 1), Image,
  class { constructor(public parts: string[]) {} }, { createObjectURL: (blob: { parts: string[] }) => Buffer.from(blob.parts[0]), revokeObjectURL() {} });
const pixel = (canvas: HTMLCanvasElement, x: number, y: number) => [...canvas.getContext('2d')!.getImageData(x, y, 1, 1).data];

test('unrevealed region and missing target cover every answer pixel after the final tape is deleted', async () => {
  const { session, page } = await notebook();
  const area = { x: 0, y: 0, width: 80, height: 40 };
  const deleted = { ...tape(), isDeleted: true };
  session.surfaces.set(page.id, [deleted, { ...ink(), x: 10, y: 12, width: 40, height: 4 }]);
  const revealed = await renderPracticeArea(session, page, area, 1, { maskMode: 'tapes', revealed: true });
  assert.deepEqual(pixel(revealed, 20, 14), [0, 0, 0, 255]);
  for (const targetElementId of [undefined, deleted.id]) {
    const hidden = await renderPracticeArea(session, page, area, 1, { maskMode: 'tapes', revealed: false, targetElementId });
    const data = hidden.getContext('2d')!.getImageData(0, 0, 80, 40).data;
    assert.ok(data.every((channel, i) => channel === [229, 235, 244, 255][i % 4]));
  }
});

test('a top-row stroke stays in its fixed answer frame and rotates about the tape center', async () => {
  const { io, store, page, path, r } = await notebook();
  const area = { x: 30, y: 20, width: 120, height: 120 };
  const target = { ...createTapeElement(50, 60, 80, 40, '#fff'), angle: Math.PI / 2 as Element['angle'] };
  target.customData!.inkReview = anchor();
  const question = { ...r, ...area, practice: { ...r.practice!, cutoffY: 60 } };
  await store.commit(new Map([[`${page.id}/000000`, [target]]]), { ...store.manifest, regions: [question] });
  const session = new Session(store);
  const { items: [regionItem, tapeItem] } = await new ReviewStore(io).scanVaultPracticeItems([path]);
  assert.deepEqual(tapeItem.answerSize, { width: 80, height: 40 });
  assert.deepEqual(regionItem.answerSize, { width: 120, height: 60 });
  assert.notEqual(tapeItem.rect.width / tapeItem.rect.height, 2);
  const options = { revealed: true, overlayBounds: tapeItem.answerSize, overlayOpacity: 1,
    overlayElements: [{ ...ink(), x: 8, y: 4, width: 20, height: 4 }] };
  const cutoff = await renderPracticeArea(session, page, area, 2, { ...options, maskMode: regionItem.maskMode, cutoffY: regionItem.cutoffY });
  const black = [0, 0, 0, 255], white = [255, 255, 255, 255];
  assert.deepEqual(pixel(cutoff, 45, 138), black);
  assert.deepEqual(pixel(cutoff, 120, 180), white);
  assert.deepEqual(pixel(cutoff, 45, 180), white);
  const rotated = await renderPracticeArea(session, page, area, 2, { ...options, maskMode: tapeItem.maskMode, targetElementId: tapeItem.elementId });
  // Local (18, 6) about (40, 20) -> (+14, -22) from the center at (60, 60).
  assert.deepEqual(pixel(rotated, 148, 76), black);
  assert.deepEqual(pixel(rotated, 76, 92), white);
  assert.deepEqual(pixel(rotated, 120, 120), white);
});

test('a previously cached json batch that later corrupts on disk still blocks exportBackup', async () => {
  const io = new Vault();
  const reviews = new ReviewStore(io, 'writer-a');
  const id = uid();
  const first = await reviews.recordReview({ reviewId: id, rating: 3, reviewedAt: now });
  await reviews.undoReview(first.eventId, id);
  // Prime the shard cache with a valid read.
  assert.equal((await reviews.listEvents(id)).length, 2);
  // Corrupt the undo batch on disk after caching.
  const batches = (await io.list(EVENTS_DIR)).filter((p: string) => p.endsWith('.json')).sort();
  assert.equal(batches.length, 2);
  await io.write(batches[1], '{"version":1,"batchId":"corrupt"');
  await assert.rejects(() => reviews.exportBackup(new Set([id])), IncompleteReviewHistoryError);
});
