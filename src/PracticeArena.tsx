import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { AppState } from '@excalidraw/excalidraw/types';
import { InkCanvas, type CanvasHandle, type CanvasTool } from './InkCanvas';
import { IconButton, InkIcon } from './InkIcon';
import { isImeComposing, LayerContext, Segmented, Switch } from './ui';
import { bounds, cloneElements } from './geometry';
import type { ViewMemory } from './host';
import { newManifest, uid, type Element } from './model';
import { renderAttemptPreview } from './preview';
import { Session } from './session';
import { DocumentStore, type FileIO } from './storage';
import { isTapeElement } from './tape';
import { fitRect, toScreen, type ViewStore } from './view';
import type {
  PracticeArenaProps, PracticeLaunchFilter, PracticeQueueMode, PracticeSessionSnapshot,
} from './practice-types';
import type {
  PracticeAttempt, PracticeCardState, PracticeItem, PracticeMaskMode, ReviewEvent, ReviewRating,
} from './review-model';

const PAD_PEN_COLORS = [
  { color: '#1f2329', label: '黑色' },
  { color: '#2463c8', label: '蓝色' },
  { color: '#d23b3b', label: '红色' },
] as const;

const PAD_PEN_WIDTHS = [
  { width: 1, label: '细' },
  { width: 2, label: '中' },
  { width: 4, label: '粗' },
] as const;

const RATING_OPTIONS: readonly {
  rating: ReviewRating;
  keyLabel: string;
  label: string;
  subtitle: string;
  tone: string;
}[] = [
  { rating: 1, keyLabel: '1', label: '重来', subtitle: '没做出', tone: 'again' },
  { rating: 2, keyLabel: '2', label: '困难', subtitle: '有提示才会', tone: 'hard' },
  { rating: 3, keyLabel: '3', label: '良好', subtitle: '独立完成', tone: 'good' },
  { rating: 4, keyLabel: '4', label: '容易', subtitle: '轻松秒杀', tone: 'easy' },
];

const RATING_LABELS: Record<ReviewRating, string> = {
  1: '重来',
  2: '困难',
  3: '良好',
  4: '容易',
};

const MASK_HINTS: Record<PracticeMaskMode, string> = {
  cutoff: '从分割线下方开始推导',
  tapes: '默写胶带遮挡内容',
  full: '完整重做',
};

const ATTEMPT_VECTOR_TYPES = new Set(['freedraw', 'line', 'arrow', 'rectangle', 'ellipse', 'diamond', 'text']);
const PAD_REF_WIDTH = 640;
const PAD_REF_DEFAULT_HEIGHT = 420;

interface PadReferenceFrame {
  width: number;
  height: number;
}

interface NormalizedAttempt {
  width: number;
  height: number;
  elements: Element[];
}

interface EphemeralSessionHandle {
  session: Session;
  dispose: () => void;
}

type RevealPhase = 'masked' | 'revealing' | 'revealed';

interface CardPhaseState {
  cardKey: string;
  revealPhase: RevealPhase;
  cardReady: boolean;
  cardRendering: boolean;
  renderError: string;
  cardNaturalSize: { width: number; height: number } | null;
  compareMode: 'side' | 'overlay';
  selectedAttemptId: string;
  cardZoom: number;
  saveAttempt: boolean;
  retryNonce: number;
}

interface LastRatingAction {
  event: ReviewEvent;
  item: PracticeItem;
  rating: ReviewRating;
}

function isAbortError(error: unknown): boolean {
  return (error instanceof Error || error instanceof DOMException) && error.name === 'AbortError';
}

function filterKeyOf(filter: PracticeLaunchFilter): string {
  return `${filter.mode}|${filter.conceptPath ?? ''}|${filter.documentId ?? ''}`;
}

function itemSourceKey(item: PracticeItem): string {
  return `${item.reviewId}::${item.documentId}::${item.documentPath}::${item.pageId}::${item.kind}::${item.regionId ?? item.elementId ?? ''}`;
}

function matchesPracticeFilter(
  item: PracticeItem,
  state: PracticeCardState | undefined,
  filter: PracticeLaunchFilter,
  now = Date.now(),
): boolean {
  if (item.suspended) return false;
  if (filter.mode === 'document') {
    return !!filter.documentId && item.documentId === filter.documentId;
  }
  if (filter.mode === 'concept') {
    return !!filter.conceptPath && item.concepts.includes(filter.conceptPath);
  }
  if (filter.mode === 'due') {
    return !state || state.state === 'new' || state.dueAt <= now;
  }
  return true;
}

function buildQueueForRound(
  snapshot: PracticeSessionSnapshot,
  filter: PracticeLaunchFilter,
  ratedInRound: ReadonlySet<string>,
  skippedOrder: readonly string[],
  pinnedReviewId: string | null,
  stateOverrides: ReadonlyMap<string, PracticeCardState>,
): PracticeItem[] {
  const byId = new Map<string, PracticeItem>();
  for (const item of snapshot.items) {
    if (!item.suspended || !byId.has(item.reviewId)) {
      byId.set(item.reviewId, item);
    }
  }
  const skippedSet = new Set(skippedOrder);

  const primary = snapshot.queue.filter(item => !ratedInRound.has(item.reviewId) && !skippedSet.has(item.reviewId));
  const skippedTail = skippedOrder
    .filter(id => !ratedInRound.has(id))
    .map(id => snapshot.queue.find(item => item.reviewId === id))
    .filter((item): item is PracticeItem => !!item);

  let ordered = [...primary, ...skippedTail];
  if (pinnedReviewId && !ratedInRound.has(pinnedReviewId)) {
    const pinned = byId.get(pinnedReviewId);
    if (pinned) {
      const state = stateOverrides.get(pinned.reviewId) ?? snapshot.states.get(pinned.reviewId);
      if (matchesPracticeFilter(pinned, state, filter)) {
        ordered = [pinned, ...ordered.filter(item => item.reviewId !== pinnedReviewId)];
      }
    }
  }
  return ordered;
}

function defaultCardPhase(cardKey: string, saveAttemptDefault: boolean): CardPhaseState {
  return {
    cardKey,
    revealPhase: 'masked',
    cardReady: false,
    cardRendering: false,
    renderError: '',
    cardNaturalSize: null,
    compareMode: 'side',
    selectedAttemptId: 'current',
    cardZoom: 1,
    saveAttempt: saveAttemptDefault,
    retryNonce: 0,
  };
}

function conceptShortName(path: string): string {
  const clean = path.replace(/\.md$/i, '');
  const slash = clean.lastIndexOf('/');
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function formatRelativeTime(timestamp: number): string {
  const diff = Math.max(0, Date.now() - timestamp);
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '昨天';
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(days / 365)} 年前`;
}

/** Pure in-memory FileIO so the practice scratchpad never touches real vault files. */
function createMemoryIO(): FileIO {
  const text = new Map<string, string>();
  const bin = new Map<string, ArrayBuffer>();
  return {
    read(path) {
      const value = text.get(path);
      return value === undefined ? Promise.reject(new Error(`Missing memory file: ${path}`)) : Promise.resolve(value);
    },
    write(path, data) {
      text.set(path, data);
      return Promise.resolve();
    },
    readBinary(path) {
      const value = bin.get(path);
      return value === undefined ? Promise.reject(new Error(`Missing memory binary: ${path}`)) : Promise.resolve(value);
    },
    writeBinary(path, bytes) {
      bin.set(path, bytes);
      return Promise.resolve();
    },
    exists(path) {
      return Promise.resolve(text.has(path) || bin.has(path));
    },
    mkdir() {
      return Promise.resolve();
    },
    remove(path) {
      text.delete(path);
      bin.delete(path);
      return Promise.resolve();
    },
    list(prefix) {
      const norm = prefix.endsWith('/') ? prefix : `${prefix}/`;
      const keys = [...new Set([...text.keys(), ...bin.keys()])].filter(k => k.startsWith(norm));
      return Promise.resolve(keys);
    },
  };
}

/**
 * Pure in-memory ephemeral session for the scratchpad.
 * Overrides scheduling/writing/saving so no 180s autosave timer can ever be armed
 * during live sketching or child InkCanvas unmount cleanup.
 */
function createEphemeralSession(): EphemeralSessionHandle {
  const manifest = newManifest('手写默写板', 'canvas', 'blank');
  const store = new DocumentStore(createMemoryIO(), '__pageink_practice_scratch__.inknote', manifest);
  const session = new Session(store, manifest);
  let disposed = false;

  const clearTimer = () => {
    if (session.timer !== undefined) {
      window.clearTimeout(session.timer);
      session.timer = undefined;
    }
  };

  session.schedule = () => {
    clearTimer();
    if (disposed) return;
    session.saveState = 'saved';
    session.notify();
  };

  session.setWriting = () => {
    clearTimer();
  };

  session.save = () => {
    clearTimer();
    session.dirty.clear();
    session.metadataDirty = false;
    session.saveState = 'saved';
    session.saveError = '';
    return Promise.resolve();
  };

  const dispose = () => {
    disposed = true;
    clearTimer();
    session.dirty.clear();
    session.metadataDirty = false;
    session.flushers.clear();
    session.keepers.clear();
    session.listeners.clear();
  };

  return { session, dispose };
}

/**
 * Derives a fixed 1:1-aspect answer-area reference coordinate frame [0, 0, W, H]
 * from the unrotated local answer target dimensions (falling back to cutoff/rect)
 * without clamping away slender tape/cutoff aspect ratios.
 */
function computePadReferenceFrame(
  item: Pick<PracticeItem, 'rect' | 'maskMode' | 'cutoffY' | 'answerSize'> | null,
): PadReferenceFrame {
  if (!item) {
    return { width: PAD_REF_WIDTH, height: PAD_REF_DEFAULT_HEIGHT };
  }
  let ansW = 0;
  let ansH = 0;
  if (
    item.answerSize
    && Number.isFinite(item.answerSize.width)
    && Number.isFinite(item.answerSize.height)
    && item.answerSize.width > 0
    && item.answerSize.height > 0
  ) {
    ansW = item.answerSize.width;
    ansH = item.answerSize.height;
  } else if (
    Number.isFinite(item.rect.width)
    && Number.isFinite(item.rect.height)
    && item.rect.width > 0
    && item.rect.height > 0
  ) {
    ansW = item.rect.width;
    ansH = item.rect.height;
    if (item.maskMode === 'cutoff' && typeof item.cutoffY === 'number' && Number.isFinite(item.cutoffY)) {
      const clampedCutoff = Math.max(0, Math.min(item.rect.height * 0.95, item.cutoffY));
      ansH = Math.max(1, item.rect.height - clampedCutoff);
    }
  } else {
    return { width: PAD_REF_WIDTH, height: PAD_REF_DEFAULT_HEIGHT };
  }

  // Preserve exact answer-area aspect ratio without clamping or rounding distortion
  // so overlay mapping aligns 1:1 even for very thin or tall targets (e.g. 640x10).
  const height = PAD_REF_WIDTH * (ansH / ansW);
  return { width: PAD_REF_WIDTH, height };
}

function extractNormalizedAttempt(raw: readonly Element[], frame: PadReferenceFrame): NormalizedAttempt | null {
  const live = raw.filter(e => !e.isDeleted && !isTapeElement(e) && ATTEMPT_VECTOR_TYPES.has(e.type));
  if (!live.length) return null;
  const box = bounds(live);
  if (
    !box
    || !Number.isFinite(box.x)
    || !Number.isFinite(box.y)
    || !Number.isFinite(box.width)
    || !Number.isFinite(box.height)
    || (box.width <= 0 && box.height <= 0)
  ) {
    return null;
  }

  // Strictly preserve the fixed [0, 0, frame.width, frame.height] coordinate system
  // without expanding, clamping, or shifting when strokes brush past the frame edges.
  return {
    width: frame.width,
    height: frame.height,
    elements: cloneElements(live, 0, 0),
  };
}

function PadReferenceGuide({ views, frame }: { views: ViewStore | null; frame: PadReferenceFrame }) {
  const subscribe = useCallback(
    (listener: () => void) => (views ? views.subscribe(listener) : () => {}),
    [views],
  );
  const getSnapshot = useCallback(() => (views ? views.get() : null), [views]);
  const view = useSyncExternalStore(subscribe, getSnapshot);

  if (!view || !view.width || !view.height) return null;
  const [left, top] = toScreen(view, 0, 0);
  const width = frame.width * view.zoom;
  const height = frame.height * view.zoom;

  return (
    <div className="ink-practice-pad-guide-layer" aria-hidden="true">
      <div
        className="ink-practice-pad-guide-box"
        style={{
          transform: `translate(${left}px, ${top}px)`,
          width: `${width}px`,
          height: `${height}px`,
        }}
      >
        <span className="ink-practice-pad-guide-label">对应原答案作答区</span>
      </div>
    </div>
  );
}

function HistoricalAttemptPanel({ attempt, label }: { attempt: PracticeAttempt; label: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const ratio = attempt.width > 0 && attempt.height > 0 ? attempt.width / attempt.height : 1.6;
    const targetW = Math.round(420 * dpr);
    const targetH = Math.round(Math.max(80, Math.min(340, 420 / ratio)) * dpr);
    void renderAttemptPreview(attempt, targetW, targetH).then(rendered => {
      if (cancelled) return;
      const target = canvasRef.current;
      if (!target) return;
      target.width = rendered.width;
      target.height = rendered.height;
      const ctx = target.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(rendered, 0, 0);
    }).catch(err => {
      if (!cancelled && !isAbortError(err)) setFailed(true);
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [attempt]);

  return (
    <div className="ink-practice-history-compare">
      <div className="ink-practice-history-compare-head">
        <span>历史作答对照：{label}</span>
      </div>
      <div className="ink-practice-history-compare-stage">
        {loading && <div className="ink-practice-inline-status"><span className="ink-spinner" aria-hidden="true"/>渲染历史笔迹…</div>}
        {failed && !loading && <div className="ink-practice-inline-status is-error"><InkIcon name="warning"/>历史笔迹渲染失败</div>}
        <canvas ref={canvasRef} className={`ink-practice-history-canvas${!loading && !failed ? ' is-ready' : ''}`}/>
      </div>
    </div>
  );
}

export function PracticeArena({ host, initialFilter, onFilterChange }: PracticeArenaProps) {
  const prefs = useSyncExternalStore(host.prefs.subscribe, host.prefs.get);
  const [theme, setTheme] = useState<'light' | 'dark'>(() => host.theme());
  useEffect(() => {
    setTheme(host.theme());
    return host.onThemeChange(() => setTheme(host.theme()));
  }, [host]);

  const arenaRef = useRef<HTMLDivElement | null>(null);
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const setArenaNode = useCallback((node: HTMLDivElement | null) => {
    arenaRef.current = node;
    setLayer(node);
  }, []);

  const [filter, setFilter] = useState<PracticeLaunchFilter>(initialFilter);
  const currentFilterKey = filterKeyOf(filter);
  const filterRef = useRef(filter);
  const filterKeyRef = useRef(currentFilterKey);

  const commitFilter = useCallback((next: PracticeLaunchFilter) => {
    filterRef.current = next;
    filterKeyRef.current = filterKeyOf(next);
    setFilter(next);
  }, []);

  const docContextRef = useRef<{ id: string; title?: string } | null>(
    initialFilter.documentId ? { id: initialFilter.documentId, title: initialFilter.documentTitle } : null,
  );
  if (filter.documentId && docContextRef.current?.id !== filter.documentId) {
    docContextRef.current = { id: filter.documentId, title: filter.documentTitle };
  }

  const [snapshotState, setSnapshotState] = useState<{ filterKey: string; snapshot: PracticeSessionSnapshot } | null>(null);
  const activeSnapshot = snapshotState && snapshotState.filterKey === currentFilterKey ? snapshotState.snapshot : null;
  const snapshotRef = useRef<PracticeSessionSnapshot | null>(null);
  snapshotRef.current = activeSnapshot;

  const [stateOverrides, setStateOverrides] = useState<Map<string, PracticeCardState>>(() => new Map());
  const stateOverridesRef = useRef(stateOverrides);
  stateOverridesRef.current = stateOverrides;

  const [sessionLoading, setSessionLoading] = useState(true);
  const [sessionError, setSessionError] = useState('');
  const [reloadSeq, setReloadSeq] = useState(0);

  // Round progression & active-card lock state
  const [roundId, setRoundId] = useState(1);
  const roundIdRef = useRef(roundId);
  const bumpRound = useCallback(() => {
    const next = roundIdRef.current + 1;
    roundIdRef.current = next;
    setRoundId(next);
    return next;
  }, []);

  const [lockedItem, setLockedItem] = useState<PracticeItem | null>(null);
  const [lockedRemoved, setLockedRemoved] = useState(false);
  const lockedRemovedRef = useRef(false);
  const lockedItemRef = useRef<PracticeItem | null>(null);
  const activeSourceKeyRef = useRef<string | null>(null);
  const commitLockedItem = useCallback((next: PracticeItem | null) => {
    lockedItemRef.current = next;
    activeSourceKeyRef.current = next ? itemSourceKey(next) : null;
    setLockedItem(next);
  }, []);
  const commitLockedRemoved = useCallback((removed: boolean) => {
    lockedRemovedRef.current = removed;
    setLockedRemoved(removed);
  }, []);

  const [ratedInRound, setRatedInRound] = useState<Set<string>>(() => new Set());
  const ratedInRoundRef = useRef(ratedInRound);
  ratedInRoundRef.current = ratedInRound;

  const [skippedOrder, setSkippedOrder] = useState<string[]>([]);
  const skippedOrderRef = useRef(skippedOrder);
  skippedOrderRef.current = skippedOrder;

  const [pinnedReviewId, setPinnedReviewId] = useState<string | null>(null);
  const pinnedReviewIdRef = useRef(pinnedReviewId);
  pinnedReviewIdRef.current = pinnedReviewId;

  const [roundRatings, setRoundRatings] = useState<Record<ReviewRating, number>>({ 1: 0, 2: 0, 3: 0, 4: 0 });
  const [lastAction, setLastAction] = useState<LastRatingAction | null>(null);
  const [undoNotice, setUndoNotice] = useState('');

  // Atomic per-card interaction & reveal state keyed by `${roundId}:${itemSourceKey(item)}`
  const [cardPhase, setCardPhase] = useState<CardPhaseState>(() =>
    defaultCardPhase('', prefs.review.saveAttemptByDefault),
  );
  const [overlayOpacity, setOverlayOpacity] = useState(0.65);

  const [attemptsState, setAttemptsState] = useState<{
    reviewId: string | null;
    list: PracticeAttempt[];
    loading: boolean;
  }>({ reviewId: null, list: [], loading: false });

  // Card rendering refs
  const cardCanvasRef = useRef<HTMLCanvasElement>(null);
  const renderGenRef = useRef(0);

  // Action error & submission lock
  const [actionError, setActionError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const submitOpRef = useRef(0);

  // Scratchpad tool & viewport refs
  const padWrapRef = useRef<HTMLDivElement | null>(null);
  const scratchHandleRef = useRef<CanvasHandle | null>(null);
  const scratchHandleKeyRef = useRef<string | null>(null);
  const [padViews, setPadViews] = useState<ViewStore | null>(null);
  const [scratchRev, setScratchRev] = useState(0);
  const [padToolKind, setPadToolKind] = useState<'pen' | 'eraser'>('pen');
  const [padColor, setPadColor] = useState<string>(PAD_PEN_COLORS[0].color);
  const [padWidth, setPadWidth] = useState<number>(PAD_PEN_WIDTHS[1].width);
  const [padEraserMode, setPadEraserMode] = useState<'partial' | 'stroke'>('partial');

  const blindMode = prefs.review.blindMode;
  const blindActive = filter.mode === 'blind' || blindMode;

  // Keep filter synced if parent updates initialFilter.
  const initialFilterKey = filterKeyOf(initialFilter);
  const prevInitialKeyRef = useRef(initialFilterKey);
  useEffect(() => {
    if (prevInitialKeyRef.current === initialFilterKey) return;
    prevInitialKeyRef.current = initialFilterKey;
    commitLockedItem(null);
    commitFilter(initialFilter);
    bumpRound();
    commitLockedRemoved(false);
    setRatedInRound(new Set());
    setSkippedOrder([]);
    setPinnedReviewId(null);
    setRoundRatings({ 1: 0, 2: 0, 3: 0, 4: 0 });
    setLastAction(null);
    setUndoNotice('');
    setActionError('');
  }, [initialFilterKey, initialFilter, commitLockedItem, commitLockedRemoved, commitFilter, bumpRound]);

  const applyFilter = useCallback((next: PracticeLaunchFilter) => {
    commitLockedItem(null);
    commitFilter(next);
    onFilterChange?.(next);
    bumpRound();
    commitLockedRemoved(false);
    setRatedInRound(new Set());
    setSkippedOrder([]);
    setPinnedReviewId(null);
    setRoundRatings({ 1: 0, 2: 0, 3: 0, 4: 0 });
    setLastAction(null);
    setUndoNotice('');
    setActionError('');
  }, [onFilterChange, commitLockedItem, commitLockedRemoved, commitFilter, bumpRound]);

  // Subscribe to store/vault changes.
  useEffect(() => host.subscribe(() => setReloadSeq(n => n + 1)), [host]);

  // Load practice session snapshot with AbortController.
  // Background refreshes update stats, states, and remaining queue without swapping
  // out or resetting the currently locked card.
  useEffect(() => {
    const controller = new AbortController();
    const loadFilterKey = filterKeyOf(filter);
    setSessionLoading(true);
    setSessionError('');
    void host.loadSession(filter, controller.signal).then(next => {
      if (controller.signal.aborted || filterKeyRef.current !== loadFilterKey) return;

      // Auto-select first concept if user switched to concept mode without a chosen path.
      if (
        filter.mode === 'concept'
        && (!filter.conceptPath || !next.stats.byConcept.has(filter.conceptPath))
        && next.stats.byConcept.size > 0
      ) {
        const sortedConcepts = [...next.stats.byConcept.entries()].sort((a, b) =>
          (b[1].due - a[1].due) || (b[1].weakCount - a[1].weakCount) || a[0].localeCompare(b[0]),
        );
        const firstPath = sortedConcepts[0]?.[0];
        if (firstPath && firstPath !== filter.conceptPath) {
          const autoFilter: PracticeLaunchFilter = { ...filter, conceptPath: firstPath };
          commitLockedItem(null);
          commitLockedRemoved(false);
          bumpRound();
          setLastAction(null);
          commitFilter(autoFilter);
          onFilterChange?.(autoFilter);
          return;
        }
      }

      setSnapshotState({ filterKey: loadFilterKey, snapshot: next });
      setStateOverrides(new Map());

      const locked = lockedItemRef.current;
      if (locked) {
        const lockedSource = itemSourceKey(locked);
        const fresh = next.items.find(item => itemSourceKey(item) === lockedSource);
        if (fresh && !fresh.suspended) {
          commitLockedItem(fresh);
          commitLockedRemoved(false);
        } else {
          // Keep current item & scratchpad intact; invalidate any in-flight rating/undo
          // so stale async completions cannot clear the pause notice or discard writing.
          submitOpRef.current += 1;
          submittingRef.current = false;
          setSubmitting(false);
          commitLockedRemoved(true);
        }
      } else {
        const ordered = buildQueueForRound(
          next,
          filter,
          ratedInRoundRef.current,
          skippedOrderRef.current,
          pinnedReviewIdRef.current,
          new Map(),
        );
        const head = ordered[0] ?? null;
        commitLockedItem(head);
        commitLockedRemoved(false);
      }
    }).catch(err => {
      if (controller.signal.aborted || isAbortError(err)) return;
      setSessionError(err instanceof Error ? err.message : '加载重练队列失败');
    }).finally(() => {
      if (!controller.signal.aborted) setSessionLoading(false);
    });
    return () => { controller.abort(); };
  }, [host, filter, reloadSeq, onFilterChange, commitLockedItem, commitLockedRemoved, commitFilter, bumpRound]);

  // Compute remaining queue and active card metadata while respecting the locked card.
  const { remainingQueue, activeItem, activeState } = useMemo(() => {
    if (!activeSnapshot) {
      return {
        remainingQueue: [] as PracticeItem[],
        activeItem: null as PracticeItem | null,
        activeState: null as PracticeCardState | null,
      };
    }
    const baseOrdered = buildQueueForRound(
      activeSnapshot,
      filter,
      ratedInRound,
      skippedOrder,
      pinnedReviewId,
      stateOverrides,
    );

    let ordered = baseOrdered;
    let current: PracticeItem | null;

    if (lockedItem) {
      const lockedSource = itemSourceKey(lockedItem);
      current = lockedItem;
      if (!lockedRemoved) {
        ordered = [lockedItem, ...baseOrdered.filter(item => itemSourceKey(item) !== lockedSource)];
      } else {
        ordered = baseOrdered.filter(item => itemSourceKey(item) !== lockedSource);
      }
    } else {
      current = baseOrdered[0] ?? null;
    }

    const state = current
      ? (stateOverrides.get(current.reviewId) ?? activeSnapshot.states.get(current.reviewId) ?? null)
      : null;

    return { remainingQueue: ordered, activeItem: current, activeState: state };
  }, [activeSnapshot, filter, ratedInRound, skippedOrder, pinnedReviewId, stateOverrides, lockedItem, lockedRemoved]);

  const activeReviewId = activeItem?.reviewId ?? null;
  const activeSourceKey = activeItem ? itemSourceKey(activeItem) : null;
  if (!lockedItemRef.current) {
    activeSourceKeyRef.current = activeSourceKey;
  }
  // Synchronously advance the round during render whenever blind masking upgrades from
  // off -> on (whether via top toggle or external settings, and whether revealed or mid-writing),
  // so frame 0 immediately returns to masked with a fresh scratchpad and attemptId.
  const [prevBlindActive, setPrevBlindActive] = useState(blindActive);
  let effectiveRoundId = roundId;
  if (prevBlindActive !== blindActive) {
    setPrevBlindActive(blindActive);
    if (!prevBlindActive && blindActive) {
      effectiveRoundId = roundIdRef.current + 1;
      roundIdRef.current = effectiveRoundId;
      setRoundId(effectiveRoundId);
      setCardPhase(defaultCardPhase('', prefs.review.saveAttemptByDefault));
      setActionError('');
    }
  }

  const currentKey = activeSourceKey ? `${effectiveRoundId}:${activeSourceKey}` : null;
  const currentKeyRef = useRef<string | null>(currentKey);
  currentKeyRef.current = currentKey;

  // Derived per-card state: any mismatch against `currentKey` immediately falls back to
  // masked + loading on the very first render frame (prevents leaking blind metadata or stale reveals).
  const cardState = currentKey && cardPhase.cardKey === currentKey
    ? cardPhase
    : defaultCardPhase(currentKey ?? '', prefs.review.saveAttemptByDefault);

  const updateCardPhase = useCallback((key: string, updater: (prev: CardPhaseState) => CardPhaseState) => {
    setCardPhase(prev => {
      const base = prev.cardKey === key ? prev : defaultCardPhase(key, host.prefs.get().review.saveAttemptByDefault);
      return updater(base);
    });
  }, [host]);

  const isRevealed = cardState.revealPhase === 'revealed' && cardState.cardReady && !cardState.renderError;
  const isRevealing = cardState.revealPhase === 'revealing';
  const wantRevealed = cardState.revealPhase !== 'masked';
  const hideSourceMeta = blindActive && !isRevealed;

  // Bind ephemeral scratchpad lifecycle & attemptId directly to `currentKey`.
  const scratchForKey = useMemo(() => {
    if (!currentKey) return null;
    return {
      key: currentKey,
      attemptId: uid(),
      ...createEphemeralSession(),
    };
  }, [currentKey]);

  const scratchSessionRef = useRef<Session | null>(scratchForKey?.session ?? null);
  scratchSessionRef.current = scratchForKey?.session ?? null;

  useEffect(() => {
    if (!scratchForKey) {
      scratchHandleRef.current = null;
      scratchHandleKeyRef.current = null;
      setPadViews(null);
      return;
    }
    setScratchRev(0);
    setPadViews(null);
    const active = scratchForKey.session;
    const onChange = () => setScratchRev(n => n + 1);
    active.listeners.add(onChange);
    return () => {
      active.listeners.delete(onChange);
      scratchForKey.dispose();
      if (scratchHandleKeyRef.current === scratchForKey.key) {
        scratchHandleRef.current = null;
        scratchHandleKeyRef.current = null;
      }
    };
  }, [scratchForKey]);

  // Fixed 1:1-aspect reference frame matching the current item's answer target dimensions.
  const ansW = activeItem?.answerSize?.width;
  const ansH = activeItem?.answerSize?.height;
  const rectW = activeItem?.rect.width;
  const rectH = activeItem?.rect.height;
  const itemMaskMode = activeItem?.maskMode;
  const itemCutoffY = activeItem?.cutoffY;
  const padRefFrame = useMemo(
    () => computePadReferenceFrame(
      rectW !== undefined && rectH !== undefined && itemMaskMode !== undefined
        ? {
          rect: { x: 0, y: 0, width: rectW, height: rectH },
          maskMode: itemMaskMode,
          cutoffY: itemCutoffY,
          ...(ansW !== undefined && ansH !== undefined ? { answerSize: { width: ansW, height: ansH } } : {}),
        }
        : null,
    ),
    [ansW, ansH, rectW, rectH, itemMaskMode, itemCutoffY],
  );
  const padRefFrameRef = useRef(padRefFrame);
  padRefFrameRef.current = padRefFrame;

  const initialPadView = useMemo<ViewMemory>(() => {
    const w = padWrapRef.current?.clientWidth || 0;
    const h = padWrapRef.current?.clientHeight || 0;
    if (w > 80 && h > 80) {
      const fit = fitRect(
        { scrollX: 0, scrollY: 0, zoom: 1, width: w, height: h },
        { x: 0, y: 0, width: padRefFrame.width, height: padRefFrame.height },
        24,
        1.25,
      );
      return { dx: -fit.scrollX, dy: -fit.scrollY, zoom: fit.zoom };
    }
    return { dx: -24, dy: -24, zoom: 1 };
  }, [currentKey, padRefFrame.width, padRefFrame.height]);

  const alignPadToReferenceFrame = useCallback((handle: CanvasHandle, frame: PadReferenceFrame) => {
    const currentView = handle.views.get();
    const width = currentView.width || padWrapRef.current?.clientWidth || 0;
    const height = currentView.height || padWrapRef.current?.clientHeight || 0;
    if (width <= 80 || height <= 80) return;

    const fit = fitRect(
      { ...currentView, width, height },
      { x: 0, y: 0, width: frame.width, height: frame.height },
      24,
      1.25,
    );
    const zoom = host.prefs.get().zoomLock ? currentView.zoom : fit.zoom;
    const scrollX = host.prefs.get().zoomLock
      ? width / zoom / 2 - frame.width / 2
      : fit.scrollX;
    const scrollY = host.prefs.get().zoomLock
      ? Math.max(24 / zoom, height / zoom / 2 - frame.height / 2)
      : fit.scrollY;

    handle.api.updateScene({
      appState: {
        scrollX,
        scrollY,
        zoom: { value: zoom as AppState['zoom']['value'] },
      },
    });
    handle.views.set({ scrollX, scrollY, zoom });
  }, [host]);

  const handlePadReady = useCallback((handle: CanvasHandle) => {
    const key = currentKeyRef.current;
    scratchHandleRef.current = handle;
    scratchHandleKeyRef.current = key;
    setPadViews(handle.views);
    alignPadToReferenceFrame(handle, padRefFrameRef.current);
  }, [alignPadToReferenceFrame]);

  // Load archived handwritten attempts for the active item (scoped to activeReviewId).
  useEffect(() => {
    if (!activeReviewId) {
      setAttemptsState({ reviewId: null, list: [], loading: false });
      return;
    }
    let cancelled = false;
    setAttemptsState(prev => ({
      reviewId: activeReviewId,
      list: prev.reviewId === activeReviewId ? prev.list : [],
      loading: true,
    }));
    void host.listAttempts(activeReviewId).then(list => {
      if (!cancelled) setAttemptsState({ reviewId: activeReviewId, list, loading: false });
    }).catch(err => {
      if (!cancelled && !isAbortError(err)) {
        setAttemptsState({ reviewId: activeReviewId, list: [], loading: false });
      }
    });
    return () => { cancelled = true; };
  }, [host, activeReviewId, reloadSeq]);

  const attempts = attemptsState.reviewId === activeReviewId ? attemptsState.list : [];
  const attemptsLoading = attemptsState.reviewId === activeReviewId ? attemptsState.loading : false;

  // Extract live normalized attempt from the ephemeral scratchpad within the fixed reference frame.
  const currentNormalizedAttempt = useMemo(() => {
    void scratchRev;
    if (!scratchForKey) return null;
    const handle = scratchHandleKeyRef.current === scratchForKey.key ? scratchHandleRef.current : null;
    const liveElements = handle?.elements('scratch') ?? scratchForKey.session.surfaces.get('scratch') ?? [];
    return extractNormalizedAttempt(liveElements, padRefFrame);
  }, [scratchRev, scratchForKey, padRefFrame]);

  const selectedHistoricalAttempt = useMemo(
    () => (cardState.selectedAttemptId === 'current'
      ? null
      : attempts.find(a => a.attemptId === cardState.selectedAttemptId) ?? null),
    [attempts, cardState.selectedAttemptId],
  );

  // Determine overlay payload only when revealed + overlay compare mode is active.
  const overlayPayload = useMemo(() => {
    if (!wantRevealed || cardState.compareMode !== 'overlay') return null;
    if (selectedHistoricalAttempt) {
      return {
        elements: selectedHistoricalAttempt.elements,
        bounds: { width: selectedHistoricalAttempt.width, height: selectedHistoricalAttempt.height },
      };
    }
    if (currentNormalizedAttempt) {
      return {
        elements: currentNormalizedAttempt.elements,
        bounds: { width: currentNormalizedAttempt.width, height: currentNormalizedAttempt.height },
      };
    }
    return null;
  }, [wantRevealed, cardState.compareMode, selectedHistoricalAttempt, currentNormalizedAttempt]);

  const activeItemRef = useRef<PracticeItem | null>(activeItem);
  activeItemRef.current = activeItem;

  // Render problem card canvas via host.renderCard with generation + cardKey verification.
  // Only a successful draw of the revealed canvas transitions revealPhase -> 'revealed'.
  const renderTargetKey = activeItem
    ? `${activeItem.documentId}|${activeItem.documentPath}|${activeItem.pageId}|${activeItem.regionId ?? ''}|${activeItem.elementId ?? ''}|${activeItem.maskMode}|${activeItem.cutoffY ?? ''}|${activeItem.rect.x},${activeItem.rect.y},${activeItem.rect.width},${activeItem.rect.height}|${activeItem.answerSize ? `${activeItem.answerSize.width}x${activeItem.answerSize.height}` : ''}`
    : '';

  useEffect(() => {
    const item = activeItemRef.current;
    const targetKey = currentKey;
    if (!item || !targetKey || lockedRemoved) return;

    const controller = new AbortController();
    const gen = ++renderGenRef.current;
    const requestedRevealed = wantRevealed;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const renderScale = Math.max(0.5, Math.min(3, cardState.cardZoom * dpr));

    updateCardPhase(targetKey, prev => ({
      ...prev,
      cardRendering: true,
      renderError: '',
    }));

    void host.renderCard(
      item,
      {
        revealed: requestedRevealed,
        scale: renderScale,
        nightPaper: prefs.nightPaper,
        ...(overlayPayload ? {
          overlayElements: overlayPayload.elements,
          overlayBounds: overlayPayload.bounds,
          overlayOpacity,
        } : {}),
      },
      controller.signal,
    ).then(rendered => {
      if (controller.signal.aborted || renderGenRef.current !== gen || currentKeyRef.current !== targetKey) return;
      const target = cardCanvasRef.current;
      const ctx = target?.getContext('2d');
      if (!target || !ctx) {
        updateCardPhase(targetKey, prev => ({
          ...prev,
          cardRendering: false,
          renderError: '画布初始化失败，请重试渲染',
          revealPhase: requestedRevealed ? 'revealing' : 'masked',
        }));
        return;
      }
      target.width = rendered.width;
      target.height = rendered.height;
      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(rendered, 0, 0);
      updateCardPhase(targetKey, prev => ({
        ...prev,
        cardReady: true,
        cardRendering: false,
        renderError: '',
        cardNaturalSize: { width: Math.round(rendered.width / dpr), height: Math.round(rendered.height / dpr) },
        revealPhase: requestedRevealed ? 'revealed' : prev.revealPhase,
      }));
    }).catch(err => {
      if (controller.signal.aborted || isAbortError(err) || renderGenRef.current !== gen || currentKeyRef.current !== targetKey) return;
      updateCardPhase(targetKey, prev => ({
        ...prev,
        cardRendering: false,
        renderError: err instanceof Error ? err.message : '题目预览渲染失败',
        revealPhase: requestedRevealed ? 'revealing' : 'masked',
      }));
    });

    return () => { controller.abort(); };
  }, [
    host,
    currentKey,
    renderTargetKey,
    lockedRemoved,
    wantRevealed,
    cardState.cardZoom,
    cardState.retryNonce,
    prefs.nightPaper,
    overlayPayload,
    overlayOpacity,
    updateCardPhase,
  ]);

  // Scratchpad tool & history actions
  const scratchTool = useMemo<CanvasTool>(() => {
    if (padToolKind === 'eraser') {
      return {
        kernel: 'hand',
        color: padColor,
        width: padWidth,
        opacity: 100,
        fontSize: prefs.text.size,
        pressure: false,
        erase: { whole: padEraserMode === 'stroke', radius: padEraserMode === 'stroke' ? 14 : 12 },
      };
    }
    return {
      kernel: 'freedraw',
      inkKind: 'pen',
      color: padColor,
      width: padWidth,
      opacity: 100,
      fontSize: prefs.text.size,
      pressure: prefs.pen.pressure,
      stabilize: prefs.pen.stabilize,
      scribble: prefs.pen.scribble,
      holdToShape: prefs.pen.holdToShape,
    };
  }, [padToolKind, padColor, padWidth, padEraserMode, prefs.pen.pressure, prefs.pen.stabilize, prefs.pen.scribble, prefs.pen.holdToShape, prefs.text.size]);

  const stepScratchHistory = useCallback(async (isRedo: boolean) => {
    const handle = scratchHandleKeyRef.current === currentKeyRef.current ? scratchHandleRef.current : null;
    const session = scratchSessionRef.current;
    if (!handle || !session) return;
    await handle.flush();
    const change = isRedo ? session.scratchHistory.redo() : session.scratchHistory.undo();
    if (!change) return;
    for (const part of change.parts) {
      await session.load(part.surface);
      session.change(part.surface, part.elements, false);
    }
    await handle.rebuild();
    setScratchRev(n => n + 1);
  }, []);

  const clearScratch = useCallback(async () => {
    const handle = scratchHandleKeyRef.current === currentKeyRef.current ? scratchHandleRef.current : null;
    if (!handle) return;
    await handle.flush();
    handle.api.updateScene({ elements: [] });
    await handle.flush();
    setScratchRev(n => n + 1);
  }, []);

  const handleRetryRender = useCallback(() => {
    if (!currentKey || lockedRemoved) return;
    updateCardPhase(currentKey, prev => ({
      ...prev,
      renderError: '',
      retryNonce: prev.retryNonce + 1,
    }));
  }, [currentKey, lockedRemoved, updateCardPhase]);

  const handleReveal = useCallback(async () => {
    if (!activeItem || !currentKey || lockedRemoved || submittingRef.current) return;
    if (cardState.revealPhase === 'revealed' && !cardState.renderError) return;
    if (cardState.revealPhase === 'revealing' && cardState.cardRendering) return;

    const keyAtStart = currentKey;
    const handle = scratchHandleKeyRef.current === keyAtStart ? scratchHandleRef.current : null;
    if (handle) {
      await handle.flush();
      if (currentKeyRef.current !== keyAtStart) return;
      setScratchRev(n => n + 1);
    }

    updateCardPhase(keyAtStart, prev => ({
      ...prev,
      revealPhase: 'revealing',
      renderError: '',
      retryNonce: prev.revealPhase === 'revealing' ? prev.retryNonce + 1 : prev.retryNonce,
    }));
  }, [activeItem, currentKey, lockedRemoved, cardState.revealPhase, cardState.renderError, cardState.cardRendering, updateCardPhase]);

  const handleToggleCompare = useCallback(async (nextMode: 'side' | 'overlay') => {
    if (!currentKey) return;
    const keyAtStart = currentKey;
    if (nextMode === 'overlay') {
      const handle = scratchHandleKeyRef.current === keyAtStart ? scratchHandleRef.current : null;
      if (handle) {
        await handle.flush();
        if (currentKeyRef.current !== keyAtStart) return;
        setScratchRev(n => n + 1);
      }
    }
    updateCardPhase(keyAtStart, prev => ({ ...prev, compareMode: nextMode }));
  }, [currentKey, updateCardPhase]);

  const handleSkip = useCallback(() => {
    if (!activeItem || submittingRef.current) return;
    const id = activeItem.reviewId;
    const nextPinned = pinnedReviewIdRef.current === id ? null : pinnedReviewIdRef.current;

    if (lockedRemoved) {
      const currentSource = itemSourceKey(activeItem);
      const nextHead = remainingQueue.find(item => itemSourceKey(item) !== currentSource) ?? null;
      commitLockedItem(nextHead);
      commitLockedRemoved(false);
      setPinnedReviewId(nextPinned);
      bumpRound();
      setActionError('');
      return;
    }

    const nextSkipped = [...skippedOrderRef.current.filter(x => x !== id), id];
    const nextOrdered = activeSnapshot
      ? buildQueueForRound(activeSnapshot, filterRef.current, ratedInRoundRef.current, nextSkipped, nextPinned, stateOverridesRef.current)
      : [];
    const nextHead = nextOrdered[0] ?? null;

    commitLockedItem(nextHead);
    commitLockedRemoved(false);
    setPinnedReviewId(nextPinned);
    setSkippedOrder(nextSkipped);
    bumpRound();
    setActionError('');
  }, [activeItem, lockedRemoved, remainingQueue, activeSnapshot, commitLockedItem, commitLockedRemoved, bumpRound]);

  const handleRate = useCallback(async (rating: ReviewRating) => {
    if (!activeItem || !currentKey || !scratchForKey || lockedRemoved || !isRevealed || submittingRef.current) return;
    const targetItem = activeItem;
    const keyAtStart = currentKey;
    const attemptId = scratchForKey.attemptId;
    const frameAtStart = padRefFrameRef.current;
    const startRound = roundIdRef.current;
    const startFilterKey = filterKeyRef.current;
    const startSourceKey = activeSourceKey;
    const isStale = () => (
      roundIdRef.current !== startRound
      || filterKeyRef.current !== startFilterKey
      || activeSourceKeyRef.current !== startSourceKey
      || lockedRemovedRef.current
    );

    const opId = ++submitOpRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setActionError('');
    try {
      const handle = scratchHandleKeyRef.current === keyAtStart ? scratchHandleRef.current : null;
      if (handle) await handle.flush();
      if (isStale()) return;

      const rawElements = handle?.elements('scratch') ?? scratchForKey.session.surfaces.get('scratch') ?? [];
      const normalized = extractNormalizedAttempt(rawElements, frameAtStart);
      const shouldSaveAttempt = cardState.saveAttempt && !!normalized;
      const result = await host.recordRating({
        item: targetItem,
        attemptId,
        rating,
        saveAttempt: shouldSaveAttempt,
        ...(shouldSaveAttempt && normalized ? { attempt: normalized } : {}),
      });

      // Abort all UI mutations if user switched filter, round, or active card while awaiting.
      if (isStale()) return;

      const nextOverrides = new Map(stateOverridesRef.current);
      nextOverrides.set(targetItem.reviewId, result.nextState);
      const nextRated = new Set(ratedInRoundRef.current);
      nextRated.add(targetItem.reviewId);
      const nextSkipped = skippedOrderRef.current.filter(id => id !== targetItem.reviewId);
      const nextPinned = pinnedReviewIdRef.current === targetItem.reviewId ? null : pinnedReviewIdRef.current;

      const nextOrdered = snapshotRef.current
        ? buildQueueForRound(snapshotRef.current, filterRef.current, nextRated, nextSkipped, nextPinned, nextOverrides)
        : [];
      const nextHead = nextOrdered[0] ?? null;

      commitLockedItem(nextHead);
      setLastAction({ event: result.event, item: targetItem, rating });
      setUndoNotice('');
      setStateOverrides(nextOverrides);
      setRatedInRound(nextRated);
      setSkippedOrder(nextSkipped);
      setPinnedReviewId(nextPinned);
      commitLockedRemoved(false);
      setRoundRatings(prev => ({ ...prev, [rating]: prev[rating] + 1 }));
      bumpRound();
      setReloadSeq(n => n + 1);
    } catch (err) {
      if (!isStale()) {
        setActionError(err instanceof Error ? err.message : '保存评分失败，请重试');
      }
    } finally {
      if (submitOpRef.current === opId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [activeItem, activeSourceKey, currentKey, scratchForKey, lockedRemoved, isRevealed, cardState.saveAttempt, host, commitLockedItem, commitLockedRemoved, bumpRound]);

  const handleUndoLastRating = useCallback(async () => {
    if (!lastAction || submittingRef.current) return;
    const action = lastAction;
    const startRound = roundIdRef.current;
    const startFilterKey = filterKeyRef.current;
    const startSourceKey = activeSourceKey;
    const isStale = () => (
      roundIdRef.current !== startRound
      || filterKeyRef.current !== startFilterKey
      || activeSourceKeyRef.current !== startSourceKey
      || lockedRemovedRef.current
    );

    const opId = ++submitOpRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setActionError('');
    try {
      const restored = await host.undoRating(action.event.eventId, action.item.reviewId);

      // Abort all UI mutations if user switched filter, round, or active card while awaiting.
      if (isStale()) return;

      const nextOverrides = new Map(stateOverridesRef.current);
      nextOverrides.set(action.item.reviewId, restored);
      setStateOverrides(nextOverrides);
      setLastAction(null);

      const currentFilter = filterRef.current;
      const latestSnapshot = snapshotRef.current;
      const actionSourceKey = itemSourceKey(action.item);
      const latestCandidate = latestSnapshot
        ? latestSnapshot.items.find(item => itemSourceKey(item) === actionSourceKey) ?? null
        : action.item;

      const canReinsert = !!latestCandidate
        && !latestCandidate.suspended
        && matchesPracticeFilter(latestCandidate, restored, currentFilter);

      setRoundRatings(prev => ({
        ...prev,
        [action.rating]: Math.max(0, prev[action.rating] - 1),
      }));

      if (canReinsert && latestCandidate) {
        const nextRated = new Set(ratedInRoundRef.current);
        nextRated.delete(latestCandidate.reviewId);
        commitLockedItem(latestCandidate);
        setRatedInRound(nextRated);
        setPinnedReviewId(latestCandidate.reviewId);
        commitLockedRemoved(false);
        bumpRound();
        setUndoNotice('');
      } else {
        setUndoNotice('已撤销上次评分');
      }

      setReloadSeq(n => n + 1);
    } catch (err) {
      if (!isStale()) {
        setActionError(err instanceof Error ? err.message : '撤销上次评分失败');
      }
    } finally {
      if (submitOpRef.current === opId) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  }, [host, lastAction, activeSourceKey, commitLockedItem, commitLockedRemoved, bumpRound]);

  // Scoped capture-phase keyboard shortcuts on PracticeArena root.
  // Prevents background scoring when focus is in another pane and intercepts 1-4 before
  // Excalidraw can remap them to tool switches.
  const handleArenaKeyDownCapture = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const root = arenaRef.current;
    const target = event.target as Node | null;
    if (!root || !target || !root.contains(target)) return;
    if (isImeComposing(event) || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (!activeItem || lockedRemoved || submittingRef.current) return;

    const targetEl = target.instanceOf(HTMLElement) ? target : null;
    if (
      targetEl
      && (targetEl.isContentEditable
        || targetEl.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'))
    ) {
      return;
    }

    const doc = root.ownerDocument;
    if (
      root.querySelector('[role="dialog"], [aria-modal="true"]')
      || doc.querySelector('.modal-container, .ink-practice-backdrop, [role="dialog"][aria-modal="true"]')
    ) {
      return;
    }

    if (!isRevealed) {
      if ((event.key === ' ' || event.key === 'Enter') && !event.shiftKey) {
        if (
          targetEl
          && targetEl.closest('button, a, summary, [role="button"], [role="radio"], [role="tab"], [role="switch"], [role="slider"]')
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        void handleReveal();
      }
      return;
    }

    if (event.key === '1' || event.key === '2' || event.key === '3' || event.key === '4') {
      event.preventDefault();
      event.stopPropagation();
      void handleRate(Number(event.key) as ReviewRating);
    }
  }, [activeItem, lockedRemoved, isRevealed, handleReveal, handleRate]);

  // Build mode switcher options.
  const modeOptions = useMemo(() => {
    const base: { value: PracticeQueueMode; label: string; title?: string }[] = [
      { value: 'due', label: '今日到期', title: '按 FSRS 记忆调度优先重练到期题' },
      { value: 'blind', label: '跨笔记盲练', title: '跨笔记交错抽题，检验真实迁移能力' },
      { value: 'concept', label: '按知识点', title: '按关联 Markdown 知识点集中攻克' },
    ];
    if (docContextRef.current) {
      base.push({
        value: 'document',
        label: '单本笔记',
        title: docContextRef.current.title ? `仅重练「${docContextRef.current.title}」` : '仅重练当前笔记',
      });
    }
    return base;
  }, [filter.documentId, filter.documentTitle]);

  const conceptEntries = useMemo(() => {
    if (!activeSnapshot) return [];
    return [...activeSnapshot.stats.byConcept.entries()].sort((a, b) =>
      (b[1].due - a[1].due) || (b[1].weakCount - a[1].weakCount) || a[0].localeCompare(b[0]),
    );
  }, [activeSnapshot]);

  const handleModeChange = (mode: PracticeQueueMode) => {
    if (mode === filter.mode) return;
    if (mode === 'concept') {
      const nextPath = filter.conceptPath && activeSnapshot?.stats.byConcept.has(filter.conceptPath)
        ? filter.conceptPath
        : conceptEntries[0]?.[0];
      applyFilter({ ...filter, mode, conceptPath: nextPath });
    } else if (mode === 'document' && docContextRef.current) {
      applyFilter({ ...filter, mode, documentId: docContextRef.current.id, documentTitle: docContextRef.current.title });
    } else {
      applyFilter({ ...filter, mode });
    }
  };

  const handleToggleBlindMode = (next: boolean) => {
    if (filterRef.current.mode === 'blind') return;
    host.prefs.update({ review: { blindMode: next } });
  };

  const handleRestartRound = () => {
    const nextHead = activeSnapshot?.queue[0] ?? null;
    commitLockedItem(nextHead);
    setRatedInRound(new Set());
    setSkippedOrder([]);
    setPinnedReviewId(null);
    setRoundRatings({ 1: 0, 2: 0, 3: 0, 4: 0 });
    setLastAction(null);
    setUndoNotice('');
    commitLockedRemoved(false);
    bumpRound();
    setReloadSeq(n => n + 1);
  };

  const suspendedItems = useMemo(() => (activeSnapshot?.items ?? []).filter(item => item.suspended), [activeSnapshot]);
  const totalActiveItems = useMemo(() => (activeSnapshot?.items ?? []).filter(item => !item.suspended).length, [activeSnapshot]);
  const diagnosticLines = useMemo(() => {
    const lines: string[] = [...(activeSnapshot?.issues ?? [])];
    for (const item of suspendedItems) {
      lines.push(`「${item.title || item.documentTitle}」检测到同步冲突已暂停重练${item.conflictPaths?.length ? `（${item.conflictPaths.join('、')}）` : ''}。`);
    }
    return lines;
  }, [activeSnapshot?.issues, suspendedItems]);

  const completedInRound = ratedInRound.size;
  const totalInRound = completedInRound + remainingQueue.length;
  const currentPosition = totalInRound > 0 ? Math.min(completedInRound + 1, totalInRound) : 0;
  const dueRemaining = activeSnapshot?.stats.global.due ?? 0;

  const canUndoScratch = !!scratchForKey?.session.scratchHistory.canUndo;
  const canRedoScratch = !!scratchForKey?.session.scratchHistory.canRedo;
  const hasScratchInk = !!currentNormalizedAttempt;

  return (
    <LayerContext.Provider value={layer}>
      <div
        ref={setArenaNode}
        tabIndex={-1}
        onKeyDownCapture={handleArenaKeyDownCapture}
        className={`ink-workspace ink-practice-arena${theme === 'dark' ? ' is-dark' : ''}`}
      >
        {/* Top navigation & mode bar */}
        <header className="ink-practice-topbar">
          <div className="ink-practice-topbar-left">
            <button
              type="button"
              className="ink-practice-back-btn"
              onClick={() => void host.openLibrary().catch(err => setActionError(err instanceof Error ? err.message : '返回笔记库失败'))}
            >
              <InkIcon name="left"/>
              <span>返回笔记库</span>
            </button>

            <Segmented
              label="重练模式"
              value={filter.mode}
              onChange={handleModeChange}
              options={modeOptions}
            />

            {filter.mode === 'concept' && (
              <div className="ink-practice-filter-control">
                {conceptEntries.length > 0 ? (
                  <select
                    className="ink-practice-concept-select"
                    aria-label="选择知识点"
                    value={filter.conceptPath ?? ''}
                    onChange={event => applyFilter({ ...filter, mode: 'concept', conceptPath: event.target.value || undefined })}
                  >
                    {conceptEntries.map(([path, stat]) => (
                      <option key={path} value={path}>
                        {conceptShortName(path)}（{stat.due} 到期{stat.weakCount > 0 ? ` · ${stat.weakCount} 薄弱` : ''} / 共 {stat.total}）
                      </option>
                    ))}
                  </select>
                ) : (
                  <span className="ink-practice-filter-empty">暂无已关联的知识点</span>
                )}
              </div>
            )}

            {filter.mode === 'document' && docContextRef.current && (
              <span className="ink-practice-doc-pill" title={docContextRef.current.title ?? docContextRef.current.id}>
                <InkIcon name="notebook"/>
                <span>{docContextRef.current.title || '当前笔记'}</span>
              </span>
            )}
          </div>

          <div className="ink-practice-topbar-right">
            {totalInRound > 0 && (
              <span className="ink-practice-progress" aria-live="polite">
                <strong>第 {currentPosition} / {totalInRound} 题</strong>
                <small>今日剩余 {dueRemaining}</small>
              </span>
            )}

            {filter.mode === 'blind' ? (
              <div
                className="ink-practice-blind-toggle is-locked"
                role="status"
                title="跨笔记盲练模式始终开启盲练防剧透"
              >
                <InkIcon name="eyeOff"/>
                <span>盲练已锁定</span>
              </div>
            ) : (
              <div className="ink-practice-blind-toggle" title="盲练：未揭晓前隐藏来源文档、页码、知识点与提示语">
                <Switch
                  checked={blindActive}
                  onChange={handleToggleBlindMode}
                  label="盲练"
                  icon={blindActive ? 'eyeOff' : 'eye'}
                />
              </div>
            )}

            <button
              type="button"
              className="ink-practice-source-btn"
              disabled={!activeItem || hideSourceMeta || lockedRemoved}
              title={lockedRemoved ? '当前题目已被移除或暂停' : hideSourceMeta ? '盲练未揭晓，揭晓后可打开原笔记' : '跳转到原笔记对应页面与区域'}
              onClick={() => {
                if (activeItem) {
                  void host.openSource(activeItem).catch(err => setActionError(err instanceof Error ? err.message : '无法打开原笔记'));
                }
              }}
            >
              <InkIcon name="external"/>
              <span>打开原笔记</span>
            </button>
          </div>
        </header>

        {/* Non-blocking diagnostics / conflict notice */}
        {diagnosticLines.length > 0 && (
          <details className="ink-practice-diagnostics">
            <summary>
              <InkIcon name="warning"/>
              <span>扫描发现 {diagnosticLines.length} 项提示或冲突暂停题（不影响继续重练）</span>
            </summary>
            <ul>
              {diagnosticLines.map((line, index) => <li key={index}>{line}</li>)}
            </ul>
          </details>
        )}

        {/* Current locked item removed/suspended notice (preserves scratchpad) */}
        {lockedRemoved && activeItem && (
          <div className="ink-practice-removed-bar" role="alert">
            <InkIcon name="warning"/>
            <span>当前题目已被移除或暂停，你可以继续查看已写内容或跳过进入下一题</span>
            <button
              type="button"
              className="ink-practice-removed-next-btn"
              disabled={submitting}
              onClick={handleSkip}
            >
              <span>跳过进入下一题</span>
            </button>
          </div>
        )}

        {/* Lightweight undo rating toast bar */}
        {lastAction && (
          <div className="ink-practice-undo-bar" role="status" aria-live="polite">
            <InkIcon name="check"/>
            <span>已记录评分「{RATING_LABELS[lastAction.rating]}」</span>
            <button
              type="button"
              className="ink-practice-undo-btn"
              disabled={submitting}
              onClick={() => void handleUndoLastRating()}
            >
              <InkIcon name="undo"/>
              <span>撤销上次评分</span>
            </button>
            <IconButton icon="close" label="关闭提示" onClick={() => setLastAction(null)}/>
          </div>
        )}

        {!lastAction && undoNotice && (
          <div className="ink-practice-undo-bar" role="status" aria-live="polite">
            <InkIcon name="check"/>
            <span>{undoNotice}</span>
            <IconButton icon="close" label="关闭提示" onClick={() => setUndoNotice('')}/>
          </div>
        )}

        {(sessionError || actionError) && (
          <div className="ink-practice-error-bar" role="alert">
            <InkIcon name="warning"/>
            <span>{sessionError || actionError}</span>
            <IconButton icon="close" label="关闭错误提示" onClick={() => { setSessionError(''); setActionError(''); }}/>
          </div>
        )}

        {/* Main stage */}
        {sessionLoading && !activeSnapshot ? (
          <div className="ink-practice-center-state" role="status">
            <span className="ink-spinner" aria-hidden="true"/>
            <span>正在扫描重练题库并计算记忆曲线…</span>
          </div>
        ) : !activeItem || !currentKey || !scratchForKey ? (
          <div className="ink-practice-center-state">
            {totalActiveItems === 0 ? (
              <div className="ink-practice-empty-card">
                <div className="ink-practice-empty-icon"><InkIcon name="scratch"/></div>
                <h2>还没有重练题目</h2>
                <p>在任意手写笔记或 PDF 中框选一道题，点击选区栏的「重练」并拖出「从这里重做」分割线，即可开始离线 FSRS 手写重练与跨笔记知识点盲练。</p>
                <div className="ink-practice-empty-actions">
                  <button
                    type="button"
                    className="mod-cta ink-practice-btn-primary"
                    onClick={() => void host.openLibrary()}
                  >
                    <InkIcon name="notebook"/>
                    <span>返回笔记库</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="ink-practice-empty-card is-done">
                <div className="ink-practice-empty-icon is-success"><InkIcon name="check"/></div>
                <h2>
                  {completedInRound > 0
                    ? '本轮手写重练已完成'
                    : filter.mode === 'due'
                      ? '今日到期重练已全部清空'
                      : '当前筛选下暂无待练题目'}
                </h2>
                <p>
                  {completedInRound > 0
                    ? `本轮共完成 ${completedInRound} 题手写重练，FSRS 已自动安排下次复习时间。`
                    : filter.mode === 'due'
                      ? `题库中共有 ${totalActiveItems} 道重练题，今日到期已全部复习完毕。可以来一轮跨笔记盲练巩固迁移能力。`
                      : '可以切换到「跨笔记盲练」或「今日到期」继续练习。'}
                </p>

                {completedInRound > 0 && (
                  <div className="ink-practice-summary-grid" aria-label="本轮四档评分分布">
                    {RATING_OPTIONS.map(opt => (
                      <div key={opt.rating} className={`ink-practice-summary-cell is-${opt.tone}`}>
                        <strong>{roundRatings[opt.rating]}</strong>
                        <span>{opt.label}</span>
                      </div>
                    ))}
                  </div>
                )}

                <div className="ink-practice-empty-actions">
                  {filter.mode !== 'blind' ? (
                    <button
                      type="button"
                      className="mod-cta ink-practice-btn-primary"
                      onClick={() => applyFilter({ mode: 'blind' })}
                    >
                      <InkIcon name="eyeOff"/>
                      <span>开始跨笔记盲练</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="mod-cta ink-practice-btn-primary"
                      onClick={handleRestartRound}
                    >
                      <InkIcon name="relink"/>
                      <span>再来一轮盲练</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="ink-practice-btn-ghost"
                    onClick={() => void host.openLibrary()}
                  >
                    <span>返回笔记库</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        ) : (
          <>
            <div className="ink-practice-split">
              {/* Left / Top Pane: Problem Context & Reveal/Overlay Comparison */}
              <section className="ink-practice-pane ink-practice-source-pane" aria-label="原题与对照区">
                <div className="ink-practice-pane-head">
                  <div className="ink-practice-meta-block">
                    {hideSourceMeta ? (
                      activeItem.maskMode === 'full' ? (
                        <div className="ink-practice-blind-full-stem">
                          <div className="ink-practice-item-title-row">
                            <h2 className="ink-practice-item-title">
                              请默写：{activeItem.title.trim() || '未命名重练题'}
                            </h2>
                          </div>
                          <div className="ink-practice-blind-pill">
                            <InkIcon name="eyeOff"/>
                            <span>整块盲练 · 揭晓后显示来源与知识点</span>
                          </div>
                        </div>
                      ) : (
                        <div className="ink-practice-blind-pill">
                          <InkIcon name="eyeOff"/>
                          <span>盲练题目 · 揭晓后显示来源与知识点</span>
                        </div>
                      )
                    ) : (
                      <>
                        <div className="ink-practice-item-title-row">
                          <h2 className="ink-practice-item-title">{activeItem.title || '未命名重练题'}</h2>
                          <span className="ink-practice-source-tag">
                            {activeItem.documentTitle} · 第 {activeItem.pageNumber} 页
                          </span>
                        </div>
                        {activeItem.concepts.length > 0 && (
                          <div className="ink-practice-chips" role="list" aria-label="关联知识点">
                            {activeItem.concepts.map(path => (
                              <button
                                key={path}
                                type="button"
                                className="ink-practice-chip ink-practice-chip-btn"
                                title={`打开知识点笔记：${path}`}
                                onClick={() => void host.openConcept(path).catch(err => setActionError(err instanceof Error ? err.message : '无法打开知识点'))}
                              >
                                <InkIcon name="docText"/>
                                <span>{conceptShortName(path)}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <div className="ink-practice-card-tools">
                    <span className={`ink-practice-mask-tag${isRevealed ? ' is-revealed' : ''}`}>
                      <InkIcon name={isRevealed ? 'eye' : activeItem.maskMode === 'tapes' ? 'tape' : 'eyeOff'}/>
                      <span>
                        {isRevealed
                          ? '已揭晓原答案'
                          : isRevealing && cardState.cardRendering
                            ? '正在揭晓原答案…'
                            : MASK_HINTS[activeItem.maskMode]}
                      </span>
                    </span>

                    <div className="ink-practice-zoom-group" role="group" aria-label="原题缩放">
                      <IconButton
                        icon="zoomOut"
                        label="缩小原题"
                        disabled={cardState.cardZoom <= 0.6 || lockedRemoved}
                        onClick={() => updateCardPhase(currentKey, prev => ({
                          ...prev,
                          cardZoom: Math.max(0.5, Math.round((prev.cardZoom - 0.25) * 100) / 100),
                        }))}
                      />
                      <button
                        type="button"
                        className="ink-practice-zoom-reset"
                        title="重置为 100%"
                        disabled={lockedRemoved}
                        onClick={() => updateCardPhase(currentKey, prev => ({ ...prev, cardZoom: 1 }))}
                      >
                        {Math.round(cardState.cardZoom * 100)}%
                      </button>
                      <IconButton
                        icon="zoomIn"
                        label="放大原题"
                        disabled={cardState.cardZoom >= 2.25 || lockedRemoved}
                        onClick={() => updateCardPhase(currentKey, prev => ({
                          ...prev,
                          cardZoom: Math.min(2.25, Math.round((prev.cardZoom + 0.25) * 100) / 100),
                        }))}
                      />
                    </div>
                  </div>
                </div>

                {!hideSourceMeta && activeItem.prompt && (
                  <div className="ink-practice-prompt-banner">
                    <InkIcon name="info"/>
                    <span>提示：{activeItem.prompt}</span>
                  </div>
                )}

                {isRevealed && (
                  <div className="ink-practice-compare-bar">
                    <Segmented
                      label="对照视图模式"
                      value={cardState.compareMode}
                      onChange={mode => void handleToggleCompare(mode)}
                      options={[
                        { value: 'side', label: '并排对照', title: '左侧看原答案，右侧看默写笔迹' },
                        { value: 'overlay', label: '半透明叠层对照', title: '将手写笔迹半透明叠加在原答案上逐行核对' },
                      ]}
                    />

                    {cardState.compareMode === 'overlay' && (
                      <label className="ink-practice-opacity-control">
                        <span>叠层透明度</span>
                        <input
                          type="range"
                          min={20}
                          max={90}
                          step={5}
                          value={Math.round(overlayOpacity * 100)}
                          aria-label="叠层笔迹透明度"
                          onChange={event => setOverlayOpacity(Number(event.target.value) / 100)}
                        />
                        <span className="ink-practice-opacity-val">{Math.round(overlayOpacity * 100)}%</span>
                      </label>
                    )}

                    {cardState.compareMode === 'overlay' && !overlayPayload && (
                      <span className="ink-practice-overlay-empty">右侧默写板暂无笔迹，动笔后自动叠加对照</span>
                    )}
                  </div>
                )}

                <div className="ink-practice-card-scroll">
                  <div className="ink-practice-card-stage">
                    {((cardState.cardRendering && (!cardState.cardReady || isRevealing)) || (!cardState.cardReady && !cardState.renderError && !lockedRemoved)) && (
                      <div className={`ink-practice-card-loading${cardState.cardReady ? ' is-overlay' : ''}`} role="status">
                        <span className="ink-spinner" aria-hidden="true"/>
                        <span>{isRevealing ? '正在渲染原答案画面…' : '正在渲染原题画面…'}</span>
                      </div>
                    )}
                    {cardState.renderError && (
                      <div className="ink-practice-card-error" role="alert">
                        <InkIcon name="warning"/>
                        <span>{cardState.renderError}</span>
                        {!lockedRemoved && (
                          <button
                            type="button"
                            className="ink-practice-retry-btn"
                            onClick={handleRetryRender}
                          >
                            <InkIcon name="relink"/>
                            <span>重试渲染</span>
                          </button>
                        )}
                      </div>
                    )}
                    <canvas
                      key={currentKey}
                      ref={cardCanvasRef}
                      className={`ink-practice-card-canvas${cardState.cardReady && !cardState.renderError ? ' is-ready' : ''}`}
                      style={cardState.cardNaturalSize ? { width: cardState.cardNaturalSize.width, height: cardState.cardNaturalSize.height } : undefined}
                    />
                  </div>

                  {isRevealed && cardState.compareMode === 'side' && selectedHistoricalAttempt && (
                    <HistoricalAttemptPanel
                      attempt={selectedHistoricalAttempt}
                      label={`第 ${attempts.length - attempts.indexOf(selectedHistoricalAttempt)} 次 · ${formatRelativeTime(selectedHistoricalAttempt.createdAt)} · ${RATING_LABELS[selectedHistoricalAttempt.rating]}`}
                    />
                  )}
                </div>

                {/* Attempt history switcher strip after reveal */}
                {isRevealed && (attempts.length > 0 || attemptsLoading) && (
                  <div className="ink-practice-attempt-strip" role="tablist" aria-label="历次作答切换">
                    <span className="ink-practice-attempt-strip-label">
                      <InkIcon name="history"/>
                      <span>作答对照</span>
                    </span>
                    <div className="ink-practice-attempt-tabs">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={cardState.selectedAttemptId === 'current'}
                        className="ink-practice-attempt-tab"
                        onClick={() => updateCardPhase(currentKey, prev => ({ ...prev, selectedAttemptId: 'current' }))}
                      >
                        本次默写
                      </button>
                      {attempts.map((attempt, index) => (
                        <button
                          key={attempt.attemptId}
                          type="button"
                          role="tab"
                          aria-selected={cardState.selectedAttemptId === attempt.attemptId}
                          className="ink-practice-attempt-tab"
                          onClick={() => updateCardPhase(currentKey, prev => ({ ...prev, selectedAttemptId: attempt.attemptId }))}
                        >
                          第 {attempts.length - index} 次 · {formatRelativeTime(attempt.createdAt)} · {RATING_LABELS[attempt.rating]}
                        </button>
                      ))}
                      {attemptsLoading && <span className="ink-practice-attempt-loading">加载历次作答…</span>}
                    </div>
                  </div>
                )}
              </section>

              {/* Right / Bottom Pane: Dedicated Blank Handwritten Recall Pad */}
              <section className="ink-practice-pane ink-practice-pad-pane" aria-label="手写默写板">
                <div className="ink-practice-pad-bar">
                  <div className="ink-practice-pad-title">
                    <InkIcon name="pen"/>
                    <span>本次手写默写板</span>
                    <small>零污染原笔记</small>
                  </div>

                  <div className="ink-practice-pad-tools">
                    <div className="ink-practice-pad-colors" role="radiogroup" aria-label="默写笔颜色">
                      {PAD_PEN_COLORS.map(item => (
                        <button
                          key={item.color}
                          type="button"
                          role="radio"
                          aria-checked={padToolKind === 'pen' && padColor === item.color}
                          aria-label={item.label}
                          title={`${item.label}钢笔`}
                          className="ink-practice-color-dot"
                          onClick={() => {
                            setPadToolKind('pen');
                            setPadColor(item.color);
                          }}
                        >
                          <span style={{ background: item.color }}/>
                        </button>
                      ))}
                    </div>

                    <span className="ink-divider" aria-hidden="true"/>

                    <div className="ink-practice-pad-widths" role="radiogroup" aria-label="默写笔粗细">
                      {PAD_PEN_WIDTHS.map(item => (
                        <button
                          key={item.width}
                          type="button"
                          role="radio"
                          aria-checked={padToolKind === 'pen' && padWidth === item.width}
                          className="ink-practice-width-btn"
                          title={`笔宽：${item.label}`}
                          onClick={() => {
                            setPadToolKind('pen');
                            setPadWidth(item.width);
                          }}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>

                    <span className="ink-divider" aria-hidden="true"/>

                    <div className="ink-practice-pad-eraser" role="group" aria-label="橡皮擦">
                      <button
                        type="button"
                        className="ink-practice-eraser-btn"
                        aria-pressed={padToolKind === 'eraser' && padEraserMode === 'partial'}
                        title="局部橡皮擦"
                        onClick={() => {
                          setPadToolKind('eraser');
                          setPadEraserMode('partial');
                        }}
                      >
                        <InkIcon name="eraser"/>
                        <span>局部</span>
                      </button>
                      <button
                        type="button"
                        className="ink-practice-eraser-btn"
                        aria-pressed={padToolKind === 'eraser' && padEraserMode === 'stroke'}
                        title="整笔橡皮擦"
                        onClick={() => {
                          setPadToolKind('eraser');
                          setPadEraserMode('stroke');
                        }}
                      >
                        <span>整笔</span>
                      </button>
                    </div>

                    <span className="ink-divider" aria-hidden="true"/>

                    <div className="ink-practice-pad-history">
                      <IconButton icon="undo" label="撤销默写" disabled={!canUndoScratch} onClick={() => void stepScratchHistory(false)}/>
                      <IconButton icon="redo" label="重做默写" disabled={!canRedoScratch} onClick={() => void stepScratchHistory(true)}/>
                      <IconButton icon="trash" label="清空默写板" disabled={!hasScratchInk && !canUndoScratch} onClick={() => void clearScratch()}/>
                    </div>
                  </div>
                </div>

                <div ref={padWrapRef} className="ink-practice-pad-canvas-wrap">
                  <InkCanvas
                    key={scratchForKey.key}
                    ref={scratchHandleRef}
                    session={scratchForKey.session}
                    kind="scratch"
                    pagesKey={`practice-pad-${scratchForKey.key}`}
                    initialView={initialPadView}
                    tool={scratchTool}
                    fingerDraws={prefs.fingerDraws}
                    zoomLock={prefs.zoomLock}
                    theme={theme}
                    onReady={handlePadReady}
                    onError={message => setActionError(message)}
                    onGesture={gesture => void stepScratchHistory(gesture === 'redo')}
                  />
                  <PadReferenceGuide views={padViews} frame={padRefFrame}/>
                </div>
              </section>
            </div>

            {/* Bottom action & FSRS 4-grade rating bar */}
            <footer className="ink-practice-footer">
              {!isRevealed ? (
                <div className="ink-practice-reveal-bar">
                  <button
                    type="button"
                    className="ink-practice-btn-ghost"
                    disabled={submitting}
                    onClick={handleSkip}
                  >
                    <span>{lockedRemoved ? '跳过进入下一题' : '跳过本题'}</span>
                  </button>
                  <button
                    type="button"
                    className="mod-cta ink-practice-reveal-cta"
                    disabled={submitting || lockedRemoved || (isRevealing && cardState.cardRendering)}
                    onClick={() => void handleReveal()}
                  >
                    {isRevealing && cardState.cardRendering ? (
                      <>
                        <span className="ink-spinner" aria-hidden="true"/>
                        <span>正在揭晓答案…</span>
                      </>
                    ) : (
                      <>
                        <InkIcon name="eye"/>
                        <span>{isRevealing && cardState.renderError ? '重试揭晓答案' : '揭晓答案并对照'}</span>
                        <kbd>Space</kbd>
                      </>
                    )}
                  </button>
                </div>
              ) : (
                <div className="ink-practice-rate-bar">
                  <div className="ink-practice-save-attempt-row">
                    <Switch
                      checked={cardState.saveAttempt}
                      onChange={next => updateCardPhase(currentKey, prev => ({ ...prev, saveAttempt: next }))}
                      label="保存本次手写笔迹供下次对照"
                      icon="pen"
                    />
                    {!hasScratchInk && (
                      <span className="ink-practice-no-ink-hint">默写板当前为空，本次将仅记录评分</span>
                    )}
                  </div>

                  <div className="ink-practice-rating-grid" role="group" aria-label="FSRS 记忆评分">
                    {RATING_OPTIONS.map(opt => {
                      const preview = activeState?.previews[opt.rating];
                      return (
                        <button
                          key={opt.rating}
                          type="button"
                          className={`ink-practice-rate-btn is-${opt.tone}`}
                          disabled={submitting || lockedRemoved || !isRevealed}
                          onClick={() => void handleRate(opt.rating)}
                        >
                          <span className="ink-practice-rate-top">
                            <kbd>{opt.keyLabel}</kbd>
                            <strong>{opt.label}</strong>
                            <span className="ink-practice-rate-interval">{preview?.intervalLabel ?? '—'}</span>
                          </span>
                          <small>{opt.subtitle}</small>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </footer>
          </>
        )}
      </div>
    </LayerContext.Provider>
  );
}
