import React, { useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { Excalidraw, CaptureUpdateAction, convertToExcalidrawElements } from '@excalidraw/excalidraw';
import type { ExcalidrawImperativeAPI, AppState } from '@excalidraw/excalidraw/types';
import type { LocalPoint } from '@excalidraw/math';
import { Element, Page, Rect, MutableElement } from './model';
import type { InkApi } from './kernel-api';
import { bounds, cloneElements, eraseLinePath, eraseStrokePath, isHighlighterElement, lassoHits, polygonBounds, polygonContains, ScenePoint } from './geometry';
import { Session } from './session';
import { PdfService } from './pdf';
import { layoutPages, PageLayout, PageScene, PagePlacement, placementAt, toSceneRect } from './layout';
import { GridLayer, PageOverlay, PaperLayer } from './PaperLayer';
import { View, ViewStore, clampToDocument, clampZoom, fitRect, sceneViewport, toScene, toScreen, zoomAround } from './view';
import { setInkGestureActive } from './ink-viewport';
import { stabilizedRawPoints } from './ink-input';
import type { ViewMemory } from './host';
import { cardReference } from './cards';
import { scribbleRegion, scribbleHits } from './scribble';
import { closedLoopPolygon, hitStrokePath, recognizeShape, RecognizedShape, strokeWorldPoints } from './ink-gestures';
import { createTapeElement, findTapeAt, isTapeElement, isTapeRevealed } from './tape';
import { stripDuplicatedReviews, stripNewReviewConflicts } from './review-model';
import { createRulerLineElement, projectAlongRulerEdge, rulerEdgeProjection, RulerState } from './ruler';
import type { LassoFilter } from './preferences';

export type KernelTool = 'freedraw' | 'selection' | 'hand' | 'text' | 'rectangle' | 'ellipse' | 'diamond' | 'line' | 'arrow';
export type MarqueePurpose = 'select' | 'capture' | 'bookmark';
export interface CanvasContextMenuEvent {
  clientX: number;
  clientY: number;
  screen: ScenePoint;
  scene: ScenePoint;
  source: 'touch' | 'mouse';
}
export interface CanvasTool {
  kernel: KernelTool; color: string; width: number; opacity: number; fontSize: number; pressure: boolean;
  inkKind?: 'pen' | 'highlighter';
  strokeStyle?: 'solid' | 'dashed' | 'dotted';
  fillColor?: string;
  stabilize?: 0 | 1 | 2;
  erase?: { whole: boolean; radius: number; highlighterOnly?: boolean };
  tape?: { color: string; height: number };
  space?: boolean;
  scribble?: boolean;
  circleLasso?: boolean;
  holdToShape?: boolean;
  lassoFilter?: LassoFilter;
  marquee?: { shape: 'rect' | 'lasso'; purpose: MarqueePurpose; filter?: LassoFilter };
}
export interface SelectionInfo {
  ids: string[];
  rect: Rect;
  busy: boolean;
  canGroup: boolean;
  grouped: boolean;
  locked: boolean;
  allImages: boolean;
  hasStrokeWidth: boolean;
  hasStrokeStyle: boolean;
  hasFill: boolean;
  hasTape: boolean;
  tapeRevealed: boolean;
  strokeColor?: string;
  strokeWidth?: number;
  strokeStyle?: 'solid' | 'dashed' | 'dotted';
  backgroundColor?: string;
  opacity?: number;
  source?: { document: string; page: string; polygon: ScenePoint[] };
}
export type ZoomAction = 'in' | 'out' | 'actual' | 'fitWidth' | 'fitPage' | 'fitAll';
export interface CanvasHandle {
  api: ExcalidrawImperativeAPI;
  views: ViewStore;
  flush(): Promise<void>;
  /** Reloads the scene from the session (after undo/redo or a page layout change). */
  rebuild(): Promise<void>;
  layout(): PageLayout;
  /** Page under the centre of the viewport. */
  currentPage(): PagePlacement;
  reveal(pageId: string, rect?: Rect, flash?: boolean): void;
  zoom(action: ZoomAction): void;
  /** Scene-coordinate centre of the visible area. */
  center(): ScenePoint;
  /** Adds independent copies centred at `at` (default: view centre) and selects them. */
  insert(elements: readonly Element[], at?: ScenePoint): Promise<void>;
  /** Appends already-positioned scene elements without changing selection (used by Zoom Window). */
  appendElements(elements: readonly Element[]): Promise<void>;
  /** Erases along an explicit scene-coordinate path (used by Zoom Window). */
  eraseScenePath(path: readonly ScenePoint[], radius: number, whole: boolean, highlighterOnly?: boolean): Promise<void>;
  elements(pageId?: string): readonly Element[];
  pageOf(element: Element): string | undefined;
  selected(): Element[];
  replaceSelected(update: (element: Element) => Element | null): Promise<void>;
  transformScene(update: (elements: readonly Element[]) => { elements: Element[]; changed: boolean }, nextSelection?: Record<string, true>): Promise<boolean>;
  selectIds(ids: readonly string[]): void;
  clearSelection(): void;
  memory(): ViewMemory;
}
type Kind = 'pages' | 'canvas' | 'scratch';
interface Props {
  session: Session; pdf?: PdfService; kind: Kind;
  /** Changes whenever page geometry or paper appearance changes. */
  pagesKey: string;
  tool: CanvasTool; fingerDraws: boolean; zoomLock?: boolean; nightPaper?: boolean; gridSnap?: boolean; ruler?: RulerState | null; rulerRef?: React.RefObject<RulerState | null>; theme: 'light' | 'dark';
  readOnly?: boolean;
  initialView?: ViewMemory;
  onReady: (handle: CanvasHandle) => void;
  onError: (message: string) => void;
  onSelection?: (selection: SelectionInfo | null) => void;
  onMarquee?: (points: ScenePoint[], purpose: MarqueePurpose) => void;
  onGesture?: (gesture: 'undo' | 'redo') => void;
  onContextMenu?: (event: CanvasContextMenuEvent) => void;
  onAddPage?: () => void;
  onViewChange?: () => void;
  onCardEdit?: (element: Element) => void;
  onScribble?: () => void;
  onShapeRecognized?: (info: { kind: RecognizedShape['kind']; revert: (undoNow: () => Promise<void>) => Promise<void> }) => void;
  onWritingChange?: (writing: boolean) => void;
  onEraseEnd?: () => void;
  onInsertSpace?: (pageId: string, sceneY: number, deltaY: number) => void;
  onToggleTape?: (id: string) => void;
}
const SCRATCH_PAGE: Page = { id: 'scratch', width: 1, height: 1, margins: { top: 0, right: 0, bottom: 0, left: 0 }, template: 'blank' };
const NEVER = CaptureUpdateAction.NEVER;
const editingTarget = (target: EventTarget | null) => (target as HTMLElement | null)?.closest('input, textarea, select, [contenteditable="true"]');
export const selectedContent = (api: ExcalidrawImperativeAPI): Element[] => {
  const ids = api.getAppState().selectedElementIds;
  const elements: readonly Element[] = api.getSceneElements();
  return elements.filter(e => ids[e.id] || e.type === 'text' && e.containerId && ids[e.containerId]);
};

export const InkCanvas = React.memo(React.forwardRef<CanvasHandle | null, Props>(function InkCanvas(props, forwarded) {
  const { session, pdf, kind } = props;
  const scene = useRef<PageScene>();
  const pages = (): readonly Page[] => kind === 'pages' ? session.manifest.pages : kind === 'canvas' ? [session.manifest.pages[0]] : [SCRATCH_PAGE];
  const pagesGeometry = kind === 'pages' ? session.manifest.pages.map(p => `${p.id}:${p.width}x${p.height}:${p.margins.top},${p.margins.right},${p.margins.bottom},${p.margins.left}`).join('|') : kind;
  const layout = useMemo(() => layoutPages(pages()), [pagesGeometry, props.pagesKey]);
  const geometryKey = kind === 'pages' ? geometryOf(layout) : kind;
  const latest = useRef(props); latest.current = props;
  // Coordinates map through the layout the kernel scene was built with, until the next rebuild.
  const layoutRef = useRef(layout); layoutRef.current = scene.current?.layout ?? layout;
  const root = useRef<HTMLDivElement>(null);
  const views = useMemo(() => new ViewStore(), []);
  const [initial, setInitial] = useState<{ elements: Element[]; appState: Partial<AppState> } | null>(null);
  const [loadError, setLoadError] = useState(''), [attempt, setAttempt] = useState(0);
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const ready = useRef(false), [isReady, setIsReady] = useState(false);
  const [renderPending, setRenderPending] = useState(false);
  const [flash, setFlash] = useState<{ rect: Rect; token: string } | null>(null);
  const [marqueePath, setMarqueePath] = useState<ScenePoint[] | null>(null);
  const [lassoFlash, setLassoFlash] = useState<{ points: ScenePoint[]; token: string } | null>(null);
  const [spaceBand, setSpaceBand] = useState<{ y: number; dy: number; sceneDy: number } | null>(null);
  const [tapePreview, setTapePreview] = useState<{ left: number; top: number; width: number; height: number; color: string } | null>(null);
  const [rulerLine, setRulerLine] = useState<{ x1: number; y1: number; x2: number; y2: number; color: string; width: number; opacity: number } | null>(null);
  const [holdRing, setHoldRing] = useState<{ x: number; y: number } | null>(null);
  const holdRingShown = useRef(false);
  const updateHoldRing = (next: { x: number; y: number } | null) => {
    if (!next && !holdRingShown.current) return;
    holdRingShown.current = !!next;
    setHoldRing(next);
  };
  const [penLassoActive, setPenLassoActive] = useState(false);
  const penLassoRef = useRef(false);
  const writingRef = useRef(false);
  const lockedZoom = useRef<number | null>(null);
  const busy = useRef(false), timer = useRef<number>();
  const flushedRevision = useRef<number>();
  const owner = kind === 'scratch' ? 'scratch' : 'body';
  const cachedTopInset = useRef(kind === 'pages' ? (props.readOnly ? 24 : 68) : 24);
  const measureTopInset = () => {
    if (kind !== 'pages') return (cachedTopInset.current = 24);
    const area = root.current;
    const bar = area?.closest('.ink-workspace')?.querySelector<HTMLElement>('.ink-writing-bar:not([hidden]):not(.is-collapsed):not([data-edge=left]):not([data-edge=right])');
    if (bar && area) {
      const barRect = bar.getBoundingClientRect(), areaRect = area.getBoundingClientRect();
      if (barRect.height > 0 && areaRect.height > 0 && barRect.top - areaRect.top <= 48 && barRect.bottom > areaRect.top) {
        return (cachedTopInset.current = Math.max(68, Math.ceil(barRect.bottom - areaRect.top + 12)));
      }
    }
    return (cachedTopInset.current = 24);
  };
  const topInset = () => cachedTopInset.current;
  const setWritingState = (active: boolean) => {
    session.setWriting(owner, active);
    if (writingRef.current !== active) {
      writingRef.current = active;
      latest.current.onWritingChange?.(active);
    }
  };
  const setPenLasso = (active: boolean) => {
    if (penLassoRef.current === active) return;
    penLassoRef.current = active;
    setPenLassoActive(active);
  };

  // ---------- loading ----------
  useEffect(() => {
    let active = true; setLoadError('');
    (async () => {
      const surfaces = new Map<string, readonly Element[]>();
      for (const p of layout.placements) surfaces.set(p.page.id, await session.load(p.page.id));
      await session.loadFiles([...surfaces.values()].flat());
      const pageScene = new PageScene(layout), elements = pageScene.build(id => surfaces.get(id) ?? []);
      if (!active) return;
      scene.current = pageScene;
      setInitial({ elements, appState: initialViewport(elements) });
    })().catch(error => { if (active) { setLoadError((error as Error).message); latest.current.onError((error as Error).message); } });
    return () => { active = false; };
  }, [attempt]);
  useEffect(() => {
    const keep = kind === 'pages' ? (id: string) => session.manifest.pages.some(p => p.id === id) : kind === 'canvas' ? (id: string) => id === session.manifest.pages[0].id : (id: string) => id === 'scratch';
    session.keepers.add(keep);
    return () => { session.keepers.delete(keep); };
  }, []);
  useEffect(() => {
    const element = root.current!;
    const status = (event: Event) => setRenderPending((event as CustomEvent<boolean>).detail);
    const onWheel = (event: WheelEvent) => {
      if (latest.current.zoomLock && (event.ctrlKey || event.metaKey)) { event.preventDefault(); event.stopPropagation(); }
    };
    // On iPadOS/Safari, two-finger touch pinch fires native gesturestart/gesturechange on Excalidraw's
    // container even when InkCanvas handles the touch pointers itself. Swallow those duplicate Safari
    // gesture events during touch interaction so Excalidraw's gesture handler never fights our pinch zoom.
    const onSafariGesture = (event: Event) => {
      if (touches.current.size > 0 || performance.now() - lastTouchTime.current < 400) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    // Keep Obsidian's mobile drawer/edge-swipe handlers from stealing host-owned finger drags,
    // without blocking Excalidraw's own touch handlers when fingerDraws is enabled.
    const onTouchBubble = (event: TouchEvent) => {
      if (!touches.current.size) return;
      event.stopPropagation();
      if (event.type === 'touchmove' && event.cancelable) event.preventDefault();
    };
    element.addEventListener('ink-render-status', status);
    element.addEventListener('wheel', onWheel, { capture: true, passive: false });
    for (const type of ['gesturestart', 'gesturechange', 'gestureend'] as const) element.addEventListener(type, onSafariGesture, { capture: true, passive: false });
    element.addEventListener('touchstart', onTouchBubble, { passive: true });
    element.addEventListener('touchmove', onTouchBubble, { passive: false });
    let frame = 0;
    measureTopInset();
    const observer = new ResizeObserver(entries => {
      measureTopInset();
      const rootEntry = entries.find(entry => entry.target === element);
      if (!rootEntry) return;
      const { width, height } = rootEntry.contentRect, previous = views.get();
      const fit = Math.min(1.25, (previous.width - 48) / layoutRef.current.maxWidth);
      const followsWidth = kind === 'pages' && ready.current && previous.width > 48 && Math.abs(previous.zoom - fit) < 0.02;
      views.set({ width, height });
      window.cancelAnimationFrame(frame);
      if (api && followsWidth && width > 48 && Math.abs(width - previous.width) > 1) frame = window.requestAnimationFrame(() => {
        const v = views.get(), zoom = clampZoom(Math.min(1.25, (v.width - 48) / layoutRef.current.maxWidth), 0.1);
        setView({ ...zoomAround(v, zoom), scrollX: -(layoutRef.current.bounds.x + layoutRef.current.bounds.width / 2 - v.width / zoom / 2) });
      });
    });
    observer.observe(element);
    const bar = kind === 'pages' ? element.closest('.ink-workspace')?.querySelector<HTMLElement>('.ink-writing-bar') : null;
    let barMutation: MutationObserver | undefined;
    if (bar) {
      observer.observe(bar);
      barMutation = new MutationObserver(() => measureTopInset());
      barMutation.observe(bar, { attributes: true, attributeFilter: ['hidden', 'class', 'data-edge', 'style'] });
    }
    return () => {
      element.removeEventListener('ink-render-status', status);
      element.removeEventListener('wheel', onWheel, true);
      for (const type of ['gesturestart', 'gesturechange', 'gestureend'] as const) element.removeEventListener(type, onSafariGesture, true);
      element.removeEventListener('touchstart', onTouchBubble);
      element.removeEventListener('touchmove', onTouchBubble);
      observer.disconnect();
      barMutation?.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, [api]);
  useEffect(() => { measureTopInset(); }, [props.readOnly, kind]);

  function initialViewport(elements: readonly Element[]): Partial<AppState> {
    const width = root.current?.clientWidth || 800, height = root.current?.clientHeight || 600;
    const view: View = { scrollX: 0, scrollY: 0, zoom: 1, width, height }, memory = latest.current.initialView;
    if (kind === 'pages') {
      const target = memory?.page ? layout.byId.get(memory.page) : undefined;
      if (target && memory) {
        const zoom = clampZoom(memory.zoom, 0.1);
        return state({ zoom, scrollX: -(target.paper.x + memory.dx), scrollY: -(target.paper.y + memory.dy) });
      }
      const zoom = clampZoom(Math.min(1.25, (width - 48) / layout.maxWidth), 0.1), first = layout.placements[0].paper;
      const topPad = topInset();
      return state({ zoom, ...clampToDocument({ ...view, zoom, scrollX: -(first.x + first.width / 2 - width / zoom / 2), scrollY: -(first.y - topPad / zoom) }, layout.bounds, 24, latest.current.onAddPage ? 96 : 0, topPad) });
    }
    if (memory) return state({ zoom: clampZoom(memory.zoom), scrollX: -memory.dx, scrollY: -memory.dy });
    const content = bounds(elements);
    if (content) return state(fitRect(view, content, 48, 1));
    return state(kind === 'scratch' ? { zoom: 1, scrollX: 24, scrollY: 24 } : { zoom: 1, scrollX: width / 2, scrollY: height / 2 });
  }
  const state = (v: Pick<View, 'zoom' | 'scrollX' | 'scrollY'>): Pick<AppState, 'zoom' | 'scrollX' | 'scrollY'> => ({ zoom: { value: v.zoom as AppState['zoom']['value'] }, scrollX: v.scrollX, scrollY: v.scrollY });

  // ---------- persistence ----------
  function sanitizeOrphanedRefs(elements: readonly Element[]): readonly Element[] {
    const assets = session.manifest.assets;
    let firstBad = -1;
    for (let i = 0; i < elements.length; i++) {
      const e = elements[i];
      if (e.isDeleted || !e.customData) continue;
      if ((e.customData.pageinkText && !assets[e.customData.pageinkText.snapshotAsset]) ||
        (e.customData.pageinkCard?.kind === 'ink' && !assets[e.customData.pageinkCard.archiveAsset])) {
        firstBad = i;
        break;
      }
    }
    if (firstBad < 0) return elements;
    const next = elements.slice();
    for (let i = firstBad; i < next.length; i++) {
      const e = next[i];
      if (e.isDeleted || !e.customData) continue;
      const badText = e.customData.pageinkText && !assets[e.customData.pageinkText.snapshotAsset];
      const badCard = e.customData.pageinkCard?.kind === 'ink' && !assets[e.customData.pageinkCard.archiveAsset];
      if (!badText && !badCard) continue;
      const data = { ...e.customData };
      if (badText) delete data.pageinkText;
      if (badCard) delete data.pageinkCard;
      next[i] = { ...e, customData: Object.keys(data).length ? data : undefined };
    }
    return next;
  }
  const knownFilesRef = useRef<object | null>(null);
  const knownFilesCount = useRef(0);
  const forceFullSync = useRef(false);
  async function flush(record = true) {
    if (!api || !ready.current || !scene.current) return;
    try {
      (api as InkApi).inkSyncRaw();
      const files = api.getFiles();
      const filesChanged = files !== knownFilesRef.current || Object.keys(files).length !== knownFilesCount.current;
      if (filesChanged) {
        let hasUnaccepted = false;
        const assets = session.manifest.assets;
        for (const id in files) { if (!assets[id]) { hasUnaccepted = true; break; } }
        if (hasUnaccepted) await session.acceptFiles(files);
        knownFilesRef.current = files;
        knownFilesCount.current = Object.keys(files).length;
      }
      const revision = (api as InkApi).inkRevision();
      if (!forceFullSync.current && revision === flushedRevision.current) return;
      const changes = (api as InkApi).inkChanges();
      const effectiveChanges = forceFullSync.current ? null : changes;
      const raw = api.getSceneElementsIncludingDeleted();
      const needsSanitizeScan = effectiveChanges === null || effectiveChanges.some(e => !e.isDeleted && !!(e.customData?.pageinkText || e.customData?.pageinkCard?.kind === 'ink'));
      let safe = needsSanitizeScan ? sanitizeOrphanedRefs(raw) : raw;
      const previous = scene.current;
      if ((effectiveChanges ?? raw).some(e => !e.isDeleted && !!e.customData?.inkReview && !previous.pageOf(e.id))) {
        safe = stripNewReviewConflicts(safe, id => previous.pageOf(id) !== undefined);
      }
      try {
        if (safe !== raw) {
          api.updateScene({ elements: safe, captureUpdate: NEVER });
          (api as InkApi).inkChanges();
          session.changeMany(scene.current.partition(safe), record);
        } else {
          session.changeMany(scene.current.partition(safe, effectiveChanges), record);
        }
        forceFullSync.current = false;
        flushedRevision.current = (api as InkApi).inkRevision();
      } catch (inner) {
        forceFullSync.current = true;
        scene.current.invalidateCache();
        throw inner;
      }
    } catch (error) { latest.current.onError((error as Error).message); throw error; }
  }
  /** Records kernel normalisation (restore, re-indexing) without creating an undo step. */
  function absorb() {
    if (api && scene.current) {
      (api as InkApi).inkChanges();
      session.changeMany(scene.current.partition(api.getSceneElementsIncludingDeleted()), false);
      forceFullSync.current = false;
      flushedRevision.current = (api as InkApi).inkRevision();
    }
  }
  async function rebuild() {
    if (!api || !scene.current) return;
    const next = layoutPages(pages());
    busy.current = true;
    try {
      const missing = next.placements.filter(p => !session.surfaces.has(p.page.id));
      for (const p of missing) await session.load(p.page.id);
      if (missing.length) await session.loadFiles([...session.surfaces.values()].flat());
    } finally { busy.current = false; }
    const elements = scene.current.build(id => session.surfaces.get(id) ?? [], next);
    layoutRef.current = next;
    api.addFiles(Object.values(session.files));
    api.updateScene({ elements, captureUpdate: NEVER });
    scene.current.settle(api.getSceneElements());
    absorb();
    if (kind === 'pages') clampView();
    const pending = deferredReveal.current;
    if (pending) { deferredReveal.current = null; reveal(pending.pageId, pending.rect, pending.highlight); }
  }
  useEffect(() => { if (isReady && ready.current && kind === 'pages' && scene.current && scene.current.layout !== layout && geometryKey !== geometryOf(scene.current.layout)) void rebuild(); }, [geometryKey, isReady]);

  // ---------- ready ----------
  useEffect(() => {
    if (!api || !initial) return;
    let done = false; const started = performance.now();
    const check = () => {
      if (done || api.getAppState().isLoading) return;
      if (api.getSceneElements().length !== initial.elements.length && performance.now() - started < 1200) return;
      done = true; ready.current = true;
      api.addFiles(Object.values(session.files));
      scene.current!.settle(api.getSceneElements());
      absorb();
      session.flushers.set(owner, () => { finishScribble(); return flush(); });
      const s = api.getAppState();
      views.set({ scrollX: s.scrollX, scrollY: s.scrollY, zoom: s.zoom.value });
      if (latest.current.zoomLock) lockedZoom.current = s.zoom.value;
      setIsReady(true);
      latest.current.onReady(handle);
    };
    const unsubscribe = api.onChange(check); check();
    const fallback = window.setInterval(() => { check(); if (done) window.clearInterval(fallback); }, 300);
    let active = true;
    const pointerUp = api.onPointerUp((_tool, _state, event) => {
      if (gestureClaimed.current === event.pointerId) {
        gestureClaimed.current = null;
        scribble.current = null;
        setWritingState(false);
        return;
      }
      if (scribble.current?.id === event.pointerId) scribble.current.finished = true;
      window.clearTimeout(timer.current);
      // The kernel finalises geometry after its pointer-up emitter. A microtask
      // sees the completed stroke before the next input event can start another.
      window.queueMicrotask(() => {
        if (!active || api.getAppState().newElement) return;
        const erased = finishScribble();
        if (!erased) rememberClosedLoop();
        window.clearTimeout(timer.current); setWritingState(false); void flush().catch(() => {});
      });
    });
    // The parent flushes before closing. Reading an already-unmounted engine here can return an
    // empty scene and must never be persisted as a deletion.
    return () => { active = false; ready.current = false; unsubscribe(); pointerUp(); window.clearInterval(fallback); window.clearTimeout(timer.current); setWritingState(false); if (session.flushers.get(owner)) session.flushers.delete(owner); for (const id of [...session.surfaces.keys()]) session.releaseSurface(id); };
  }, [api, initial]);

  // ---------- tool ----------
  const tool = props.tool;
  useEffect(() => {
    setPenLasso(false);
  }, [tool.kernel, tool.inkKind, props.readOnly]);
  const effectiveKernel: KernelTool = penLassoActive && tool.kernel === 'freedraw' ? 'selection' : tool.kernel;
  useEffect(() => {
    if (api && isReady) api.setActiveTool({ type: effectiveKernel, locked: effectiveKernel !== 'selection' && effectiveKernel !== 'hand' });
  }, [api, isReady, effectiveKernel]);
  useEffect(() => {
    if (!api || !isReady) return;
    api.updateScene({ appState: { currentItemStrokeColor: tool.color, currentItemStrokeWidth: tool.width, currentItemOpacity: tool.opacity, currentItemFontSize: tool.fontSize,
      currentItemRoughness: 0, currentItemFontFamily: 2, currentItemStrokeStyle: tool.strokeStyle ?? 'solid', currentItemBackgroundColor: tool.fillColor ?? 'transparent', currentItemFillStyle: 'solid',
      gridModeEnabled: !!props.gridSnap, gridSize: 24, penMode: !props.fingerDraws }, captureUpdate: NEVER });
  }, [api, isReady, tool.kernel, tool.color, tool.width, tool.opacity, tool.fontSize, tool.strokeStyle, tool.fillColor, props.gridSnap, props.fingerDraws]);

  // ---------- viewport ----------
  useEffect(() => {
    lockedZoom.current = props.zoomLock ? views.get().zoom : null;
  }, [props.zoomLock]);
  function clampView() {
    if (!api || kind !== 'pages') return false;
    const s = api.getAppState(), v = { ...views.get(), scrollX: s.scrollX, scrollY: s.scrollY, zoom: s.zoom.value };
    const next = clampToDocument(v, layoutRef.current.bounds, 24, latest.current.onAddPage ? 96 : 0, topInset());
    if (Math.abs(next.scrollX - v.scrollX) < .5 && Math.abs(next.scrollY - v.scrollY) < .5) return false;
    api.updateScene({ appState: { scrollX: next.scrollX, scrollY: next.scrollY }, captureUpdate: NEVER });
    return true;
  }
  function setView(next: Pick<View, 'zoom' | 'scrollX' | 'scrollY'>) {
    if (!api) return;
    if (latest.current.zoomLock) lockedZoom.current = next.zoom;
    api.updateScene({ appState: state(next), captureUpdate: NEVER });
    clampView();
  }
  const onScroll = (scrollX: number, scrollY: number, zoom: { value: number }) => {
    if (ready.current && latest.current.zoomLock && lockedZoom.current !== null && Math.abs(zoom.value - lockedZoom.current) > 0.001) {
      const v = views.get();
      api?.updateScene({ appState: state({ zoom: lockedZoom.current, scrollX: v.scrollX, scrollY: v.scrollY }), captureUpdate: NEVER });
      return;
    }
    if (ready.current && clampView()) return;
    views.set({ scrollX, scrollY, zoom: zoom.value });
    if (ready.current) latest.current.onViewChange?.();
  };
  function currentPage() { const v = views.get(), area = sceneViewport(v); return placementAt(layoutRef.current, area.y + area.height / 2); }
  function zoom(action: ZoomAction) {
    const v = views.get(), l = layoutRef.current;
    if (action === 'in' || action === 'out') return setView(zoomAround(v, v.zoom * (action === 'in' ? 1.25 : 0.8)));
    if (action === 'actual') return setView(zoomAround(v, 1));
    if (kind === 'pages' && action === 'fitWidth') {
      const zoomValue = clampZoom((v.width - 48) / l.maxWidth, 0.1), next = zoomAround(v, zoomValue);
      return setView({ ...next, scrollX: -(l.bounds.x + l.bounds.width / 2 - v.width / zoomValue / 2) });
    }
    if (kind === 'pages' && action === 'fitPage') return setView(fitRect(v, currentPage().paper, 24));
    const content = bounds(api?.getSceneElements() ?? []);
    if (content) setView(fitRect(v, content, 48, kind === 'pages' ? 2 : 1.5));
  }
  const deferredReveal = useRef<{ pageId: string; rect?: Rect; highlight: boolean } | null>(null);
  function reveal(pageId: string, rect?: Rect, highlight = false) {
    const target = layoutRef.current.byId.get(pageId);
    if (!target) {
      if (kind === 'pages' && session.manifest.pages.some(p => p.id === pageId)) {
        deferredReveal.current = { pageId, rect, highlight };
      }
      return;
    }
    deferredReveal.current = null;
    const v = views.get();
    if (rect) {
      const area = toSceneRect(rect, target);
      setView(fitRect(v, { x: area.x - 24, y: area.y - 24, width: area.width + 48, height: area.height + 48 }, 32, Math.max(v.zoom, 1.25)));
      if (highlight) setFlash({ rect: area, token: String(performance.now()) });
    } else setView({ zoom: v.zoom, scrollX: v.scrollX, scrollY: -(target.paper.y - topInset() / v.zoom) });
  }
  useEffect(() => { if (!flash) return; const t = window.setTimeout(() => setFlash(null), 1600); return () => window.clearTimeout(t); }, [flash]);
  useEffect(() => { if (!lassoFlash) return; const t = window.setTimeout(() => setLassoFlash(null), 650); return () => window.clearTimeout(t); }, [lassoFlash]);

  // ---------- selection reporting ----------
  const handlesContextMenu = !props.readOnly && !!props.onContextMenu && !!api && !tool.marquee;
  const selectionFrame = useRef(0), lastSelection = useRef<unknown>(null), hadSelection = useRef(false);
  const onKernelChange = (_elements: readonly unknown[], appState: AppState) => {
    if (!ready.current) return;
    // The kernel's independent 500 ms selection timer can fire even after we cancel a hold.
    if (appState.contextMenu && handlesContextMenu && !busy.current) {
      api.updateScene({ appState: { contextMenu: null }, captureUpdate: NEVER });
    }
    window.clearTimeout(timer.current);
    if (!appState.editingTextElement && !appState.newElement && !appState.isResizing && !appState.isRotating && !appState.selectedElementsAreBeingDragged) {
      timer.current = window.setTimeout(() => void flush().catch(() => {}), 500);
    }
    const any = Object.values(appState.selectedElementIds).some(Boolean);
    if (!any && penLassoRef.current) setPenLasso(false);
    if (!any && !hadSelection.current && lastSelection.current === appState.selectedElementIds) return;
    lastSelection.current = appState.selectedElementIds;
    window.cancelAnimationFrame(selectionFrame.current);
    selectionFrame.current = window.requestAnimationFrame(reportSelection);
  };
  function reportSelection() {
    if (!api) return;
    const s = api.getAppState(), selected = s.editingTextElement ? [] : selectedContent(api), rect = bounds(selected);
    hadSelection.current = !!rect;
    if (!rect) { if (penLassoRef.current) setPenLasso(false); latest.current.onSelection?.(null); return; }
    const source = selected.length === 1 && selected[0].type === 'image' ? selected[0].customData?.source : undefined;
    const firstOuter = selected[0]?.groupIds[selected[0].groupIds.length - 1];
    const alreadySingleGroup = !!(firstOuter && selected.every(e => e.groupIds[e.groupIds.length - 1] === firstOuter));
    const singlePage = kind !== 'pages' || new Set(selected.map(e => pageOfElement(e))).size <= 1;
    const nonImages = selected.filter(e => e.type !== 'image');
    const styleSample = nonImages[0];
    const strokeStyleSample = selected.find(e => ['rectangle', 'ellipse', 'diamond', 'line', 'arrow'].includes(e.type));
    const fillSample = selected.find(e => ['rectangle', 'ellipse', 'diamond'].includes(e.type));
    const tapeItems = selected.filter(isTapeElement);
    latest.current.onSelection?.({
      ids: selected.map(e => e.id),
      rect,
      busy: !!(s.selectedElementsAreBeingDragged || s.isResizing || s.isRotating),
      canGroup: selected.length >= 2 && !alreadySingleGroup && singlePage,
      grouped: selected.some(e => e.groupIds.length > 0),
      locked: selected.every(e => e.locked),
      allImages: nonImages.length === 0,
      hasStrokeWidth: selected.some(e => e.type !== 'image' && e.type !== 'text'),
      hasStrokeStyle: !!strokeStyleSample,
      hasFill: !!fillSample,
      hasTape: tapeItems.length > 0,
      tapeRevealed: tapeItems.length > 0 && tapeItems.every(isTapeRevealed),
      strokeColor: styleSample?.strokeColor,
      strokeWidth: styleSample?.strokeWidth,
      strokeStyle: strokeStyleSample?.strokeStyle,
      backgroundColor: fillSample?.backgroundColor,
      opacity: selected[0]?.opacity,
      source: source?.polygon ? { ...source, polygon: source.polygon } : undefined,
    });
  }
  useEffect(() => () => window.cancelAnimationFrame(selectionFrame.current), []);

  // ---------- editing helpers ----------
  async function insert(elements: readonly Element[], at?: ScenePoint) {
    if (!api || !elements.length) return;
    const box = bounds(elements)!, [cx, cy] = at ?? center();
    const copies = cloneElements(elements, cx - (box.x + box.width / 2), cy - (box.y + box.height / 2)).map(e => ({ ...e, index: null }));
    api.updateScene({ elements: [...api.getSceneElementsIncludingDeleted(), ...copies], appState: { selectedElementIds: Object.fromEntries(copies.filter(e => !(e.type === 'text' && e.containerId)).map(e => [e.id, true])) }, captureUpdate: NEVER });
    // Excalidraw scans the current scene for uncached images during addFiles.
    api.addFiles(Object.values(session.files));
    await flush();
  }
  async function appendElements(elements: readonly Element[]) {
    if (!api || !elements.length) return;
    (api as InkApi).inkAppend(elements);
    await flush();
  }
  async function eraseScenePath(path: readonly ScenePoint[], radius: number, whole: boolean, highlighterOnly = false) {
    if (!api || !path.length) return;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of path) {
      if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
    }
    const candidates = (api as InkApi).inkQuery({ x: minX - radius, y: minY - radius, width: maxX - minX + radius * 2, height: maxY - minY + radius * 2 });
    const patches = new Map<string, Element[]>();
    for (const e of candidates) {
      if (e.locked) continue;
      if (e.type === 'line' && (isHighlighterElement(e) || (!highlighterOnly && e.customData?.inkKind === 'pen'))) {
        const pieces = eraseLinePath(e, path, radius, whole);
        if (pieces.length !== 1 || pieces[0] !== e) patches.set(e.id, pieces);
        continue;
      }
      if (e.type !== 'freedraw') continue;
      if (highlighterOnly && !isHighlighterElement(e)) continue;
      const pieces = eraseStrokePath(e, path, radius, whole);
      if (pieces.length !== 1 || pieces[0] !== e) patches.set(e.id, pieces);
    }
    if (patches.size) {
      (api as InkApi).inkErase(patches);
      await flush();
    }
  }
  async function replaceSelected(update: (element: Element) => Element | null) {
    if (!api) return;
    const ids = new Set(selectedContent(api).map(e => e.id));
    const next: Element[] = [];
    for (const e of api.getSceneElementsIncludingDeleted()) {
      if (!ids.has(e.id)) { next.push(e); continue; }
      const result = update(e);
      if (result) next.push(result === e ? e : { ...result, version: e.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 30), updated: Date.now() });
    }
    const kept = new Set(next.map(e => e.id));
    // Detach bindings to removed elements so the remaining scene stays consistent.
    const consistent = next.map(e => {
      const copy: MutableElement = { ...e }; let changed = false;
      if (copy.boundElements?.some(b => !kept.has(b.id))) { copy.boundElements = copy.boundElements.filter(b => kept.has(b.id)); changed = true; }
      if ('startBinding' in copy) for (const key of ['startBinding', 'endBinding'] as const) if (copy[key] && !kept.has(copy[key].elementId)) { copy[key] = null; changed = true; }
      return changed ? { ...copy, version: e.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 30) } : e;
    });
    api.updateScene({ elements: consistent, appState: kept.size === next.length && [...ids].every(id => kept.has(id)) ? undefined : { selectedElementIds: {} }, captureUpdate: NEVER });
    await flush();
  }
  async function transformScene(update: (elements: readonly Element[]) => { elements: Element[]; changed: boolean }, nextSelection?: Record<string, true>) {
    if (!api) return false;
    const result = update(api.getSceneElementsIncludingDeleted());
    if (!result.changed) return false;
    api.updateScene({ elements: result.elements, appState: nextSelection ? { selectedElementIds: nextSelection } : undefined, captureUpdate: NEVER });
    await flush();
    return true;
  }
  function selectIds(ids: readonly string[]) {
    if (!api) return;
    const set = new Set(ids), selected: Record<string, true> = {};
    for (const e of api.getSceneElements()) {
      if (set.has(e.id) && !(e.type === 'text' && e.containerId && set.has(e.containerId))) selected[e.id] = true;
    }
    api.updateScene({ appState: { selectedElementIds: selected }, captureUpdate: NEVER });
    if (Object.keys(selected).length && latest.current.tool.kernel === 'freedraw') setPenLasso(true);
  }
  function center(): ScenePoint { const v = views.get(); return toScene(v, v.width / 2, v.height / 2); }
  function memory(): ViewMemory {
    const v = views.get(), area = sceneViewport(v);
    if (kind !== 'pages') return { dx: area.x, dy: area.y, zoom: v.zoom };
    const page = placementAt(layoutRef.current, area.y + Math.min(area.height / 2, 40 / v.zoom));
    return { page: page.page.id, dx: area.x - page.paper.x, dy: area.y - page.paper.y, zoom: v.zoom };
  }
  function pageOfElement(e: Element): string | undefined {
    if (!scene.current) return undefined;
    const ownerPage = scene.current.pageOf(e.id);
    if (ownerPage) return ownerPage;
    const box = bounds([e]);
    return placementAt(scene.current.layout, box ? box.y + box.height / 2 : e.y).page.id;
  }
  function sceneElements(pageId?: string): readonly Element[] {
    if (!api) return [];
    const live = api.getSceneElements();
    if (!pageId || !scene.current) return live;
    return live.filter(e => pageOfElement(e) === pageId);
  }
  const handle: CanvasHandle = {
    get api() { return api!; }, views, flush: () => flush(), rebuild, layout: () => layoutRef.current, currentPage, reveal, zoom, center, insert, appendElements, eraseScenePath,
    elements: sceneElements, pageOf: pageOfElement,
    selected: () => api ? selectedContent(api) : [], replaceSelected, transformScene, selectIds, memory,
    clearSelection: () => { setPenLasso(false); api?.updateScene({ appState: { selectedElementIds: {} }, captureUpdate: NEVER }); },
  };
  useImperativeHandle<CanvasHandle | null, CanvasHandle | null>(forwarded, () => (api && ready.current ? handle : null));

  // ---------- pointer input ----------
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const appliedTouches = useRef(new Map<number, { x: number; y: number }>());
  const touchFrame = useRef(0);
  const touchBox = useRef<{ left: number; top: number } | null>(null);
  const lastTouchTime = useRef(0);
  const lastPenTime = useRef(-Infinity);
  const lastTouchContextMenuTime = useRef(-Infinity);
  const menuHold = useRef<{ id: number; clientX: number; clientY: number; timer: number; ringTimer: number } | null>(null);
  const gesture = useRef<{ fingers: number; started: number; travel: number; samples: { t: number; x: number; y: number }[] } | null>(null);
  const inertia = useRef(0);
  const penDown = useRef(false), erasing = useRef<number | null>(null), lastErase = useRef<ScenePoint>();
  const spaceDrag = useRef<{ id: number; startScreenY: number; sceneY: number; pageId: string; deltaSceneY: number } | null>(null);
  const tapeDrag = useRef<{ id: number; startScreen: ScenePoint; startScene: ScenePoint; curScreen: ScenePoint; curScene: ScenePoint; hitTapeId?: string; color: string; height: number } | null>(null);
  const rulerDrag = useRef<{ id: number; edge: -1 | 1; ruler: RulerState; startScreen: [number, number]; curScreen: [number, number]; startScene: ScenePoint; color: string; width: number; opacity: number; inkKind: 'pen' | 'highlighter' } | null>(null);
  const eraseQueue = useRef<ScenePoint[]>([]), eraseFrame = useRef(0);
  const scribble = useRef<{ id: number; started: number; zoom: number; finished: boolean; previous?: string } | null>(null);
  const recentLoop = useRef<{ id: string; versionNonce: number; polygon: ScenePoint[]; bounds: Rect; time: number } | null>(null);
  const loopHold = useRef<{ id: number; start: ScenePoint; loopId: string; polygon: ScenePoint[]; timer: number; ringTimer: number } | null>(null);
  const drawHold = useRef<{ id: number; last: ScenePoint; anchor: ScenePoint; travel: number; timer: number; ringTimer: number } | null>(null);
  const drawHoldGen = useRef(0);
  const gestureClaimed = useRef<number | null>(null);
  const marquee = useRef<{ id: number; points: ScenePoint[] } | null>(null);
  const eraserCursor = useRef<HTMLDivElement>(null);
  const local = (event: React.PointerEvent): ScenePoint => { const box = root.current!.getBoundingClientRect(); return [event.clientX - box.left, event.clientY - box.top]; };
  const localClient = (clientX: number, clientY: number): ScenePoint => { const box = root.current!.getBoundingClientRect(); return [clientX - box.left, clientY - box.top]; };
  const scenePoint = (event: React.PointerEvent): ScenePoint => { const s = api!.getAppState(), [x, y] = local(event); return [x / s.zoom.value - s.scrollX, y / s.zoom.value - s.scrollY]; };
  const drawsWith = (event: React.PointerEvent) => event.pointerType !== 'touch' || props.fingerDraws;
  const staticCanvas = () => root.current?.querySelector<HTMLCanvasElement>('canvas.static');

  function cancelMenuHold() {
    const hold = menuHold.current;
    if (!hold) return;
    window.clearTimeout(hold.timer);
    window.clearTimeout(hold.ringTimer);
    menuHold.current = null;
    updateHoldRing(null);
  }
  function cancelHolds() {
    cancelMenuHold();
    drawHoldGen.current++;
    if (loopHold.current) { window.clearTimeout(loopHold.current.timer); window.clearTimeout(loopHold.current.ringTimer); loopHold.current = null; }
    if (drawHold.current) { window.clearTimeout(drawHold.current.timer); window.clearTimeout(drawHold.current.ringTimer); drawHold.current = null; }
    updateHoldRing(null);
  }

  function openContextMenu(clientX: number, clientY: number, source: CanvasContextMenuEvent['source']) {
    if (!api || !root.current) return;
    const screen = localClient(clientX, clientY), s = api.getAppState();
    const scene: ScenePoint = [screen[0] / s.zoom.value - s.scrollX, screen[1] / s.zoom.value - s.scrollY];
    latest.current.onContextMenu?.({ clientX, clientY, screen, scene, source });
  }
  const allowMenuHold = handlesContextMenu && !tool.erase && !tool.space && !tool.tape &&
    (!props.fingerDraws || effectiveKernel === 'selection' || effectiveKernel === 'hand');
  useEffect(() => { if (!allowMenuHold) cancelMenuHold(); }, [allowMenuHold]);

  function startMenuHold(event: React.PointerEvent) {
    if (!allowMenuHold || busy.current || penDown.current || performance.now() - lastPenTime.current < 350 || editingTarget(event.target)) return;
    const { pointerId, clientX, clientY } = event;
    const ringTimer = window.setTimeout(() => {
      const [x, y] = localClient(clientX, clientY);
      updateHoldRing({ x, y });
    }, 150);
    const timer = window.setTimeout(() => {
      cancelMenuHold();
      if (busy.current || penDown.current || performance.now() - lastPenTime.current < 350) return;
      lastTouchContextMenuTime.current = performance.now();
      if (!props.fingerDraws) clearTouches();
      openContextMenu(clientX, clientY, 'touch');
    }, 460);
    menuHold.current = { id: pointerId, clientX, clientY, timer, ringTimer };
  }

  function flashLassoPolygon(scenePolygon: readonly ScenePoint[]) {
    const v = views.get();
    setLassoFlash({ points: scenePolygon.map(([x, y]) => toScreen(v, x, y)), token: String(performance.now()) });
  }

  function finishScribble(): boolean {
    const g = scribble.current;
    if (!api || !g?.finished) return false;
    scribble.current = null;
    const elements = api.getSceneElements(), stroke = elements[elements.length - 1];
    if (!stroke || stroke.type !== 'freedraw' || stroke.id === g.previous) return false;
    // Recognise from the kernel's completed samples, including coalesced input.
    // The derived 2px path avoids jitter and never changes the stored stroke.
    const points: ScenePoint[] = [];
    for (const [x, y] of stroke.points) {
      const point: ScenePoint = [stroke.x + x, stroke.y + y], previous = points[points.length - 1];
      if (!previous || Math.hypot(point[0] - previous[0], point[1] - previous[1]) * g.zoom >= 2) points.push(point);
    }
    const region = scribbleRegion(points, g.zoom, performance.now() - g.started);
    if (!region) return false;
    const candidates = (api as InkApi).inkQuery(polygonBounds(region));
    const patches = new Map<string, Element[]>();
    for (const e of candidates) {
      if (e.id === stroke.id) continue;
      if (scribbleHits(e, region)) patches.set(e.id, []);
    }
    if (!patches.size) return false; // An ordinary mark on blank paper remains ink.
    // Remove the gesture itself before recording: undo restores only the original handwriting.
    patches.set(stroke.id, []); (api as InkApi).inkErase(patches);
    latest.current.onScribble?.();
    return true;
  }

  function rememberClosedLoop() {
    if (!api || !latest.current.tool.circleLasso || latest.current.tool.kernel !== 'freedraw') return;
    const elements = api.getSceneElements(), stroke = elements[elements.length - 1];
    if (!stroke || stroke.type !== 'freedraw' || stroke.locked) return;
    const poly = closedLoopPolygon(strokeWorldPoints(stroke), api.getAppState().zoom.value);
    if (poly) recentLoop.current = { id: stroke.id, versionNonce: stroke.versionNonce, polygon: poly, bounds: polygonBounds(poly), time: performance.now() };
  }

  function flushErase() {
    eraseFrame.current = 0;
    const batch = eraseQueue.current;
    if (!api || !latest.current.tool.erase || !batch.length) { eraseQueue.current = []; return; }
    eraseQueue.current = [];
    const activeErase = latest.current.tool.erase;
    const radius = activeErase.radius / api.getAppState().zoom.value;
    const path: ScenePoint[] = lastErase.current ? [lastErase.current, ...batch] : batch;
    lastErase.current = batch[batch.length - 1];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of path) {
      if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1]; if (p[1] > maxY) maxY = p[1];
    }
    const candidates = (api as InkApi).inkQuery({ x: minX - radius, y: minY - radius, width: maxX - minX + radius * 2, height: maxY - minY + radius * 2 });
    const patches = new Map<string, Element[]>();
    for (const e of candidates) {
      if (e.locked) continue;
      if (e.type === 'line' && (isHighlighterElement(e) || (!activeErase.highlighterOnly && e.customData?.inkKind === 'pen'))) {
        const pieces = eraseLinePath(e, path, radius, activeErase.whole);
        if (pieces.length !== 1 || pieces[0] !== e) patches.set(e.id, pieces);
        continue;
      }
      if (e.type !== 'freedraw') continue;
      if (activeErase.highlighterOnly && !isHighlighterElement(e)) continue;
      const pieces = eraseStrokePath(e, path, radius, activeErase.whole);
      if (pieces.length !== 1 || pieces[0] !== e) patches.set(e.id, pieces);
    }
    if (patches.size) (api as InkApi).inkErase(patches);
  }

  function queueErase(event: React.PointerEvent, immediate = false) {
    if (!api || !tool.erase) return;
    const box = root.current!.getBoundingClientRect();
    const s = api.getAppState(), invZ = 1 / s.zoom.value;
    const coalesced = event.nativeEvent.getCoalescedEvents?.();
    if (coalesced?.length) {
      for (const sample of coalesced) {
        eraseQueue.current.push([(sample.clientX - box.left) * invZ - s.scrollX, (sample.clientY - box.top) * invZ - s.scrollY]);
      }
    } else {
      eraseQueue.current.push([(event.clientX - box.left) * invZ - s.scrollX, (event.clientY - box.top) * invZ - s.scrollY]);
    }
    if (immediate) {
      window.cancelAnimationFrame(eraseFrame.current);
      flushErase();
    } else if (!eraseFrame.current) {
      eraseFrame.current = window.requestAnimationFrame(flushErase);
    }
  }

  function lassoMatches(e: Element, filter?: LassoFilter): boolean {
    if (!filter || filter === 'all') return true;
    if (filter === 'highlighter') return isHighlighterElement(e);
    return e.type === 'freedraw' && !isHighlighterElement(e);
  }

  function lassoSelect(points: ScenePoint[], filter?: LassoFilter, excludeIds?: ReadonlySet<string>): number {
    if (!api) return 0;
    const selected: Record<string, true> = {};
    const candidates = (api as InkApi).inkQuery(polygonBounds(points));
    for (const e of candidates) {
      if (excludeIds?.has(e.id)) continue;
      if (lassoMatches(e, filter) && lassoHits(e, points)) selected[e.id] = true;
    }
    if (!Object.keys(selected).length) {
      api.updateScene({ appState: { selectedElementIds: {} }, captureUpdate: NEVER });
      return 0;
    }
    // Bring grouped and bound objects into the same operation, preserving editing relationships.
    const groups = new Set(candidates.filter(e => selected[e.id]).flatMap(e => e.groupIds));
    for (const e of api.getSceneElements()) {
      if (excludeIds?.has(e.id)) continue;
      if (e.groupIds.some(g => groups.has(g))) selected[e.id] = true;
      if (e.type === 'text' && e.containerId && selected[e.id]) selected[e.containerId] = true;
    }
    api.updateScene({ appState: { selectedElementIds: selected }, captureUpdate: NEVER });
    return Object.keys(selected).length;
  }

  function triggerCircleLasso(pointerId: number, removeIds: string[], polygon: ScenePoint[]) {
    if (!api) return;
    const filter = latest.current.tool.lassoFilter ?? 'all';
    const exclude = new Set(removeIds);
    const candidates = (api as InkApi).inkQuery(polygonBounds(polygon));
    const hasHits = candidates.some(e => !exclude.has(e.id) && lassoMatches(e, filter) && lassoHits(e, polygon));
    if (!hasHits) return;
    gestureClaimed.current = pointerId;
    scribble.current = null;
    recentLoop.current = null;
    cancelHolds();
    api.updateScene({ appState: { newElement: null }, captureUpdate: NEVER });
    const patches = new Map<string, Element[]>();
    for (const id of removeIds) patches.set(id, []);
    if (patches.size) (api as InkApi).inkErase(patches);
    const count = lassoSelect(polygon, filter, exclude);
    if (count > 0) {
      setPenLasso(true);
      flashLassoPolygon(polygon);
      void flush().catch(() => {});
    }
  }

  function triggerDrawHold(pointerId: number) {
    if (!api) return;
    const live = api.getAppState().newElement;
    if (!live || live.type !== 'freedraw') return;
    const activeTool = latest.current.tool;
    const filter = activeTool.lassoFilter ?? 'all';
    const zoom = api.getAppState().zoom.value;
    const worldPts = strokeWorldPoints(live);
    const closed = closedLoopPolygon(worldPts, zoom);
    const exclude = new Set([live.id]);
    const enclosesContent = !!(closed && (api as InkApi).inkQuery(polygonBounds(closed)).some(e => !exclude.has(e.id) && lassoMatches(e, filter) && lassoHits(e, closed)));
    const shape = activeTool.holdToShape ? recognizeShape(worldPts, zoom, { lineOnly: activeTool.inkKind === 'highlighter', enclosesContent }) : null;
    if (shape) {
      gestureClaimed.current = pointerId;
      scribble.current = null;
      cancelHolds();
      const gen = ++drawHoldGen.current;
      const created = createShapeElement(shape, live, activeTool.inkKind);
      // Snapshot initial coordinates before Excalidraw can mutate the elements in place during drag.
      const originCoords = new Map(created.map(e => [e.id, { x: e.x, y: e.y }]));
      (api as InkApi).inkSyncRaw();
      const liveEl = live as Element;
      const liveRawPoints = stabilizedRawPoints(live) ?? liveEl.customData?.inkRawPoints;
      const rawStroke = liveRawPoints && liveEl.customData?.inkRawPoints !== liveRawPoints
        ? { ...liveEl, customData: { ...liveEl.customData, inkRawPoints: liveRawPoints } }
        : { ...liveEl };
      // Commit the raw hand-drawn stroke to history first so Undo restores the original raw points & pressures.
      api.updateScene({ appState: { newElement: null }, captureUpdate: NEVER });
      void flush().then(() => {
        if (gen !== drawHoldGen.current || !ready.current || !api.getSceneElementsIncludingDeleted().some(e => e.id === live.id && !e.isDeleted)) return;
        const remaining = api.getSceneElementsIncludingDeleted().filter(e => e.id !== live.id);
        api.updateScene({ elements: [...remaining, ...created], captureUpdate: NEVER });
        return flush().then(() => {
          if (gen !== drawHoldGen.current || !ready.current) return;
          const shapeIds = new Set(created.map(e => e.id));
          const timeline = owner === 'scratch' ? session.scratchHistory : session.bodyHistory;
          const revAfter = (api as InkApi).inkRevision();
          const historyRevAfter = timeline.revision;
          const revert = async (undoNow: () => Promise<void>) => {
            if (!api || !ready.current || latest.current.readOnly) return;
            await flush();
            if (!api || !ready.current || latest.current.readOnly) return;
            if ((api as InkApi).inkRevision() === revAfter && timeline.revision === historyRevAfter) {
              await undoNow();
              return;
            }
            if (!api.getSceneElementsIncludingDeleted().some(e => shapeIds.has(e.id) && !e.isDeleted)) return;
            const curSelected = api.getAppState().selectedElementIds;
            const hadSelectedShape = Object.keys(curSelected).some(id => curSelected[id] && shapeIds.has(id));
            const nextSelection = hadSelectedShape
              ? Object.fromEntries(Object.entries(curSelected).filter(([id, v]) => v && !shapeIds.has(id))) as Record<string, true>
              : undefined;
            await transformScene(elements => {
              const foundIndex = elements.findIndex(e => shapeIds.has(e.id) && !e.isDeleted);
              if (foundIndex < 0) return { elements: [...elements], changed: false };
              const found = elements[foundIndex];
              const originPos = originCoords.get(found.id);
              const dx = originPos ? found.x - originPos.x : 0;
              const dy = originPos ? found.y - originPos.y : 0;
              const now = Date.now();
              const restored: Element = {
                ...rawStroke,
                x: rawStroke.x + dx,
                y: rawStroke.y + dy,
                index: found.index,
                isDeleted: false,
                version: rawStroke.version + 1,
                versionNonce: Math.floor(Math.random() * 2 ** 30),
                updated: now,
              };
              const next: Element[] = [];
              let inserted = false;
              for (const el of elements) {
                if (shapeIds.has(el.id)) {
                  if (!inserted) { next.push(restored); inserted = true; }
                  continue;
                }
                const copy: MutableElement = { ...el };
                let detached = false;
                if (copy.type === 'text' && copy.containerId && shapeIds.has(copy.containerId)) {
                  copy.containerId = null;
                  detached = true;
                }
                if (copy.boundElements?.some(b => shapeIds.has(b.id))) {
                  copy.boundElements = copy.boundElements.filter(b => !shapeIds.has(b.id));
                  detached = true;
                }
                if ('startBinding' in copy) {
                  for (const key of ['startBinding', 'endBinding'] as const) {
                    if (copy[key] && shapeIds.has(copy[key].elementId)) { copy[key] = null; detached = true; }
                  }
                }
                next.push(detached ? { ...copy, version: el.version + 1, versionNonce: Math.floor(Math.random() * 2 ** 30), updated: now } : el);
              }
              return { elements: next, changed: true };
            }, nextSelection);
          };
          latest.current.onShapeRecognized?.({ kind: shape.kind, revert });
        });
      }).catch(() => {});
      return;
    }
    if (activeTool.circleLasso && closed && enclosesContent) {
      triggerCircleLasso(pointerId, [live.id], closed);
    } else {
      updateHoldRing(null);
    }
  }

  function findClosedLoopAt(pt: ScenePoint, zoom: number): { id: string; polygon: ScenePoint[] } | null {
    if (!api) return null;
    const tol = 16 / zoom;
    const recent = recentLoop.current;
    if (recent && performance.now() - recent.time < 15000) {
      const el = (api as InkApi).inkQuery(recent.bounds).find(e => e.id === recent.id && !e.isDeleted && !e.locked);
      if (el && el.versionNonce === recent.versionNonce) {
        if (hitStrokePath(el, pt, tol) || polygonContains(recent.polygon, pt)) {
          return { id: el.id, polygon: recent.polygon };
        }
      } else {
        recentLoop.current = null;
      }
    }
    const nearby = (api as InkApi).inkQuery({ x: pt[0] - tol, y: pt[1] - tol, width: tol * 2, height: tol * 2 });
    for (let i = nearby.length - 1; i >= 0; i--) {
      const e = nearby[i];
      if (e.type !== 'freedraw' || e.locked || !hitStrokePath(e, pt, tol)) continue;
      const poly = closedLoopPolygon(strokeWorldPoints(e), zoom);
      if (poly) return { id: e.id, polygon: poly };
    }
    return null;
  }
  function insideSelection(event: React.PointerEvent) {
    if (!api) return false;
    const rect = bounds(selectedContent(api)); if (!rect) return false;
    const s = api.getAppState(), pad = 28 / s.zoom.value, [x, y] = scenePoint(event);
    return x > rect.x - pad && x < rect.x + rect.width + pad && y > rect.y - pad * 1.6 && y < rect.y + rect.height + pad;
  }
  function panBy(dx: number, dy: number) {
    if (!api) return;
    const s = api.getAppState();
    api.updateScene({ appState: { scrollX: s.scrollX + dx / s.zoom.value, scrollY: s.scrollY + dy / s.zoom.value }, captureUpdate: NEVER });
  }
  function flushTouchGesture() {
    touchFrame.current = 0;
    if (!api || !touches.current.size) return;
    const ids = [...touches.current.keys()];
    if (ids.length >= 2) {
      const idA = ids[0], idB = ids[1];
      const curA = touches.current.get(idA)!, curB = touches.current.get(idB)!;
      const oldA = appliedTouches.current.get(idA) ?? curA, oldB = appliedTouches.current.get(idB) ?? curB;
      if (curA.x !== oldA.x || curA.y !== oldA.y || curB.x !== oldB.x || curB.y !== oldB.y) {
        const s = api.getAppState();
        const oldDist = Math.hypot(oldA.x - oldB.x, oldA.y - oldB.y);
        const newDist = Math.hypot(curA.x - curB.x, curA.y - curB.y);
        const zoomValue = latest.current.zoomLock ? s.zoom.value : clampZoom(s.zoom.value * newDist / Math.max(1, oldDist), kind === 'pages' ? 0.1 : undefined);
        const box = touchBox.current ?? (touchBox.current = root.current!.getBoundingClientRect());
        const ox = (oldA.x + oldB.x) / 2 - box.left, oy = (oldA.y + oldB.y) / 2 - box.top;
        const nx = (curA.x + curB.x) / 2 - box.left, ny = (curA.y + curB.y) / 2 - box.top;
        api.updateScene({ appState: { zoom: { value: zoomValue as AppState['zoom']['value'] }, scrollX: s.scrollX + nx / zoomValue - ox / s.zoom.value, scrollY: s.scrollY + ny / zoomValue - oy / s.zoom.value }, captureUpdate: NEVER });
      }
      appliedTouches.current.set(idA, { ...curA });
      appliedTouches.current.set(idB, { ...curB });
      for (let i = 2; i < ids.length; i++) appliedTouches.current.set(ids[i], { ...touches.current.get(ids[i])! });
    } else {
      const id = ids[0], cur = touches.current.get(id)!, old = appliedTouches.current.get(id) ?? cur;
      const dx = cur.x - old.x, dy = cur.y - old.y;
      if (dx || dy) {
        const s = api.getAppState();
        const lockHorizontal = latest.current.zoomLock && kind === 'pages' && layoutRef.current.maxWidth * s.zoom.value <= views.get().width - 16;
        panBy(lockHorizontal ? 0 : dx, dy);
      }
      appliedTouches.current.set(id, { ...cur });
    }
  }
  function clearTouches() {
    window.cancelAnimationFrame(touchFrame.current);
    touchFrame.current = 0;
    touches.current.clear();
    appliedTouches.current.clear();
    touchBox.current = null;
    gesture.current = null;
    setInkGestureActive(staticCanvas(), false);
  }
  function startInertia(vx: number, vy: number) {
    window.cancelAnimationFrame(inertia.current);
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.min(32, now - last); last = now;
      const decay = Math.pow(0.94, dt / 16);
      vx *= decay; vy *= decay;
      if (Math.hypot(vx, vy) < 0.03) return;
      panBy(vx * dt, vy * dt);
      inertia.current = window.requestAnimationFrame(step);
    };
    inertia.current = window.requestAnimationFrame(step);
  }
  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    window.cancelAnimationFrame(inertia.current);
    cancelMenuHold();
    if (busy.current) { event.stopPropagation(); event.preventDefault(); return; }
    if (event.pointerType === 'touch') {
      if (penDown.current) { event.stopPropagation(); event.preventDefault(); return; }
      const touchSize = Math.max(event.width || 0, event.height || 0);
      const nearPen = performance.now() - lastPenTime.current < 350;
      // Normal iPad fingertips routinely report 40-65px contact size; only reject large palm slabs,
      // or oversized touches while finger drawing / right after Apple Pencil lift.
      const isPalm = touches.current.size === 0 && (touchSize > 110 || ((props.fingerDraws || nearPen) && touchSize > 68));
      if (isPalm) { event.stopPropagation(); event.preventDefault(); return; }
    }
    if (event.pointerType === 'touch' && !props.fingerDraws) {
      // Fingers navigate (Pencil writes); with finger drawing on, the kernel handles touch itself.
      event.stopPropagation(); event.preventDefault();
      if (penDown.current) return; // palm while writing
      lastTouchTime.current = performance.now();
      // Settle any pending single-finger pan before adding a second finger so prior pan delta is never misread as pinch zoom.
      if (touches.current.size > 0) {
        window.cancelAnimationFrame(touchFrame.current);
        flushTouchGesture();
      } else {
        touchBox.current = root.current!.getBoundingClientRect();
      }
      const pt = { x: event.clientX, y: event.clientY };
      touches.current.set(event.pointerId, pt);
      appliedTouches.current.set(event.pointerId, { ...pt });
      if (touches.current.size >= 2) setInkGestureActive(staticCanvas(), true);
      event.currentTarget.setPointerCapture(event.pointerId);
      const g = gesture.current;
      if (!g) gesture.current = { fingers: 1, started: performance.now(), travel: 0, samples: [{ t: performance.now(), x: event.clientX, y: event.clientY }] };
      else g.fingers = Math.max(g.fingers, touches.current.size);
      if (touches.current.size === 1) startMenuHold(event);
      return;
    }
    penDown.current = event.pointerType === 'pen';
    if (penDown.current) { lastPenTime.current = performance.now(); clearTouches(); }
    if (!api || !drawsWith(event) || event.button > 0) return;
    if (props.readOnly) return;
    cancelHolds();
    // Finger drawing belongs to the kernel, so only the primary touch can arm a hold.
    if (event.pointerType === 'touch' && event.isPrimary) startMenuHold(event);
    gestureClaimed.current = null;
    finishScribble();
    window.clearTimeout(timer.current);
    setWritingState(true);
    if (tool.scribble && tool.kernel === 'freedraw' && !penLassoRef.current && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const elements = api.getSceneElements();
      scribble.current = { id: event.pointerId, started: performance.now(), zoom: api.getAppState().zoom.value, finished: false, previous: elements[elements.length - 1]?.id };
    }
    if (tool.space) {
      event.stopPropagation(); event.preventDefault();
      if (spaceDrag.current) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      const [, sy] = local(event), [, sceneY] = scenePoint(event);
      const pageId = kind === 'pages' ? placementAt(layoutRef.current, sceneY).page.id : pages()[0].id;
      spaceDrag.current = { id: event.pointerId, startScreenY: sy, sceneY, pageId, deltaSceneY: 0 };
      setSpaceBand({ y: sy, dy: 0, sceneDy: 0 });
      return;
    }
    if (tool.tape) {
      event.stopPropagation(); event.preventDefault();
      if (tapeDrag.current) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      const startScreen = local(event), startScene = scenePoint(event);
      const hit = findTapeAt(api.getSceneElements(), startScene);
      tapeDrag.current = { id: event.pointerId, startScreen, startScene, curScreen: startScreen, curScene: startScene, hitTapeId: hit?.id, color: tool.tape.color, height: tool.tape.height };
      return;
    }
    if (tool.erase) {
      event.stopPropagation(); event.preventDefault();
      if (erasing.current !== null) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      erasing.current = event.pointerId; lastErase.current = undefined; eraseQueue.current = []; queueErase(event, true); return;
    }
    if (tool.marquee) {
      if (tool.marquee.purpose === 'select' && insideSelection(event)) return;
      event.stopPropagation(); event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId);
      if (tool.marquee.purpose === 'select') handle.clearSelection();
      marquee.current = { id: event.pointerId, points: [local(event)] }; setMarqueePath([...marquee.current.points]);
      return;
    }
    const activeRuler = latest.current.rulerRef?.current ?? props.ruler;
    if (activeRuler && tool.kernel === 'freedraw' && !penLassoRef.current && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const hit = rulerEdgeProjection(local(event), activeRuler);
      if (hit) {
        event.stopPropagation(); event.preventDefault();
        if (rulerDrag.current) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        scribble.current = null;
        const s = api.getAppState();
        const startScene: ScenePoint = [hit.projected[0] / s.zoom.value - s.scrollX, hit.projected[1] / s.zoom.value - s.scrollY];
        const snapRuler = { ...activeRuler };
        rulerDrag.current = {
          id: event.pointerId, edge: hit.edge, ruler: snapRuler,
          startScreen: hit.projected, curScreen: hit.projected, startScene,
          color: tool.color, width: tool.width, opacity: tool.opacity, inkKind: tool.inkKind ?? 'pen',
        };
        setRulerLine({ x1: hit.projected[0], y1: hit.projected[1], x2: hit.projected[0], y2: hit.projected[1], color: tool.color, width: Math.max(1.5, tool.width * s.zoom.value), opacity: tool.opacity / 100 });
        return;
      }
    }
    if (tool.kernel === 'freedraw' && !penLassoRef.current && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const clientPt: ScenePoint = [event.clientX, event.clientY];
      if (tool.circleLasso) {
        const box = root.current!.getBoundingClientRect(), s = api.getAppState();
        const screenPt: ScenePoint = [event.clientX - box.left, event.clientY - box.top];
        const hitLoop = findClosedLoopAt([screenPt[0] / s.zoom.value - s.scrollX, screenPt[1] / s.zoom.value - s.scrollY], s.zoom.value);
        if (hitLoop) {
          const pointerId = event.pointerId;
          const ringTimer = window.setTimeout(() => { if (loopHold.current?.id === pointerId) updateHoldRing({ x: screenPt[0], y: screenPt[1] }); }, 140);
          const t = window.setTimeout(() => {
            if (loopHold.current?.id !== pointerId || !api) return;
            const liveId = api.getAppState().newElement?.id;
            const removeIds = liveId && liveId !== hitLoop.id ? [hitLoop.id, liveId] : [hitLoop.id];
            triggerCircleLasso(pointerId, removeIds, hitLoop.polygon);
          }, 340);
          loopHold.current = { id: pointerId, start: clientPt, loopId: hitLoop.id, polygon: hitLoop.polygon, timer: t, ringTimer };
        }
      }
      if (tool.holdToShape || tool.circleLasso) {
        drawHold.current = { id: event.pointerId, last: clientPt, anchor: clientPt, travel: 0, timer: 0, ringTimer: 0 };
      }
    }
  };
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'pen') lastPenTime.current = performance.now();
    if (event.pointerType === 'touch' && penDown.current) { event.stopPropagation(); return; }
    const hold = menuHold.current;
    if (hold?.id === event.pointerId && Math.hypot(event.clientX - hold.clientX, event.clientY - hold.clientY) > 8) cancelMenuHold();
    const stroke = scribble.current;
    if (stroke?.id === event.pointerId && !stroke.finished && performance.now() - stroke.started > 2200) scribble.current = null;
    if (tool.erase && event.pointerType !== 'touch' && eraserCursor.current) {
      const [x, y] = local(event), r = tool.erase.radius;
      eraserCursor.current.classList.add('is-visible');
      Object.assign(eraserCursor.current.style, { width: `${r * 2}px`, height: `${r * 2}px`, transform: `translate(${x - r}px, ${y - r}px)` });
    }
    const old = touches.current.get(event.pointerId);
    if (old) {
      event.stopPropagation();
      if (!menuHold.current) cancelHolds();
      if (!api) return;
      lastTouchTime.current = performance.now();
      const g = gesture.current!;
      g.travel += Math.hypot(event.clientX - old.x, event.clientY - old.y);
      if (touches.current.size === 1) {
        const s = api.getAppState();
        const lockHorizontal = props.zoomLock && kind === 'pages' && layoutRef.current.maxWidth * s.zoom.value <= views.get().width - 16;
        g.samples.push({ t: lastTouchTime.current, x: lockHorizontal ? old.x : event.clientX, y: event.clientY });
        if (g.samples.length > 6) g.samples.shift();
      }
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (!touchFrame.current) touchFrame.current = window.requestAnimationFrame(flushTouchGesture);
      return;
    }
    if (spaceDrag.current?.id === event.pointerId) {
      event.stopPropagation();
      const [, sy] = local(event), dy = sy - spaceDrag.current.startScreenY;
      const zoom = api?.getAppState().zoom.value ?? 1;
      spaceDrag.current.deltaSceneY = dy / zoom;
      setSpaceBand({ y: spaceDrag.current.startScreenY, dy, sceneDy: dy / zoom });
      return;
    }
    if (tapeDrag.current?.id === event.pointerId) {
      event.stopPropagation();
      const curScreen = local(event), curScene = scenePoint(event);
      const td = tapeDrag.current;
      td.curScreen = curScreen; td.curScene = curScene;
      const dx = Math.abs(curScreen[0] - td.startScreen[0]), dy = Math.abs(curScreen[1] - td.startScreen[1]);
      if (Math.hypot(dx, dy) >= 6) {
        const zoom = api?.getAppState().zoom.value ?? 1;
        const minH = td.height * zoom;
        const h = Math.max(minH, dy);
        const top = dy >= minH ? Math.min(td.startScreen[1], curScreen[1]) : td.startScreen[1] - h / 2;
        setTapePreview({ left: Math.min(td.startScreen[0], curScreen[0]), top, width: Math.max(12, dx), height: h, color: td.color });
      }
      return;
    }
    if (rulerDrag.current?.id === event.pointerId) {
      event.stopPropagation();
      const rd = rulerDrag.current;
      const activeRuler = latest.current.rulerRef?.current ?? rd.ruler;
      const proj = projectAlongRulerEdge(local(event), activeRuler, rd.edge);
      rd.curScreen = proj;
      const zoom = api?.getAppState().zoom.value ?? 1;
      setRulerLine({ x1: rd.startScreen[0], y1: rd.startScreen[1], x2: proj[0], y2: proj[1], color: rd.color, width: Math.max(1.5, rd.width * zoom), opacity: rd.opacity / 100 });
      return;
    }
    if (erasing.current !== null) {
      event.stopPropagation();
      if (erasing.current === event.pointerId) queueErase(event);
      return;
    }
    if (marquee.current?.id === event.pointerId) {
      event.stopPropagation();
      const p = local(event), m = marquee.current;
      m.points = tool.marquee?.shape === 'rect' ? [m.points[0], p] : [...m.points, p];
      setMarqueePath(tool.marquee?.shape === 'rect' ? rectPath(m.points[0], p) : m.points);
      return;
    }
    if (loopHold.current?.id === event.pointerId) {
      const dx = event.clientX - loopHold.current.start[0], dy = event.clientY - loopHold.current.start[1];
      if (dx * dx + dy * dy > 64) {
        window.clearTimeout(loopHold.current.timer); window.clearTimeout(loopHold.current.ringTimer); loopHold.current = null; updateHoldRing(null);
      }
    }
    if (drawHold.current?.id === event.pointerId && gestureClaimed.current !== event.pointerId) {
      const cx = event.clientX, cy = event.clientY, h = drawHold.current;
      h.travel += Math.hypot(cx - h.last[0], cy - h.last[1]);
      h.last = [cx, cy];
      const adx = cx - h.anchor[0], ady = cy - h.anchor[1];
      if (adx * adx + ady * ady > 25) {
        h.anchor = [cx, cy];
        window.clearTimeout(h.timer); window.clearTimeout(h.ringTimer); updateHoldRing(null);
        if (h.travel >= 24) {
          const pointerId = event.pointerId;
          h.ringTimer = window.setTimeout(() => {
            if (drawHold.current?.id === pointerId && root.current) {
              const [lx, ly] = localClient(drawHold.current.last[0], drawHold.current.last[1]);
              updateHoldRing({ x: lx, y: ly });
            }
          }, 160);
          h.timer = window.setTimeout(() => { if (drawHold.current?.id === pointerId) triggerDrawHold(pointerId); }, 450);
        }
      }
    }
  };
  const finishTouch = (event: React.PointerEvent<HTMLDivElement>) => {
    cancelMenuHold();
    event.stopPropagation();
    lastTouchTime.current = performance.now();
    window.cancelAnimationFrame(touchFrame.current);
    flushTouchGesture();
    touches.current.delete(event.pointerId);
    appliedTouches.current.delete(event.pointerId);
    if (touches.current.size < 2) setInkGestureActive(staticCanvas(), false);
    const g = gesture.current; if (!g || touches.current.size) return;
    touchBox.current = null;
    gesture.current = null;
    const duration = performance.now() - g.started;
    if (event.type === 'pointerup' && duration < 300 && g.travel < 14 && g.fingers >= 2) { latest.current.onGesture?.(g.fingers === 2 ? 'undo' : 'redo'); return; }
    if (g.fingers === 1 && g.samples.length > 2) {
      const first = g.samples[0], last = g.samples[g.samples.length - 1], dt = last.t - first.t;
      if (dt > 0 && performance.now() - last.t < 60) {
        const v = views.get();
        const lockHorizontal = props.zoomLock && kind === 'pages' && layoutRef.current.maxWidth * v.zoom <= v.width - 16;
        startInertia(lockHorizontal ? 0 : (last.x - first.x) / dt, (last.y - first.y) / dt);
      }
    }
  };
  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' && penDown.current) { event.stopPropagation(); return; }
    if (touches.current.has(event.pointerId)) return finishTouch(event);
    if (event.pointerType === 'pen') { penDown.current = false; lastPenTime.current = performance.now(); }
    cancelHolds();
    setWritingState(false);
    if (spaceDrag.current?.id === event.pointerId) {
      event.stopPropagation();
      const drag = spaceDrag.current;
      spaceDrag.current = null; setSpaceBand(null);
      if (Math.abs(drag.deltaSceneY) >= 4) latest.current.onInsertSpace?.(drag.pageId, drag.sceneY, drag.deltaSceneY);
      return;
    }
    if (tapeDrag.current?.id === event.pointerId) {
      event.stopPropagation();
      const td = tapeDrag.current;
      tapeDrag.current = null; setTapePreview(null);
      const endScreen = local(event), endScene = scenePoint(event);
      const dist = Math.hypot(endScreen[0] - td.startScreen[0], endScreen[1] - td.startScreen[1]);
      if (dist < 6) {
        if (td.hitTapeId) latest.current.onToggleTape?.(td.hitTapeId);
      } else {
        const dx = Math.abs(endScene[0] - td.startScene[0]), dy = Math.abs(endScene[1] - td.startScene[1]);
        const h = Math.max(td.height, dy);
        const x = Math.min(td.startScene[0], endScene[0]);
        const y = dy >= td.height ? Math.min(td.startScene[1], endScene[1]) : td.startScene[1] - h / 2;
        const tape = createTapeElement(x, y, Math.max(20, dx), h, td.color);
        void appendElements([tape]).catch(() => {});
      }
      return;
    }
    if (rulerDrag.current?.id === event.pointerId) {
      event.stopPropagation();
      const rd = rulerDrag.current;
      rulerDrag.current = null; setRulerLine(null);
      const activeRuler = latest.current.rulerRef?.current ?? rd.ruler;
      const proj = projectAlongRulerEdge(local(event), activeRuler, rd.edge);
      if (api && Math.hypot(proj[0] - rd.startScreen[0], proj[1] - rd.startScreen[1]) >= 2) {
        const s = api.getAppState();
        const endScene: ScenePoint = [proj[0] / s.zoom.value - s.scrollX, proj[1] / s.zoom.value - s.scrollY];
        const line = createRulerLineElement(rd.startScene, endScene, { color: rd.color, width: rd.width, opacity: rd.opacity, inkKind: rd.inkKind });
        void appendElements([line]).catch(() => {});
      }
      return;
    }
    if (erasing.current !== null) {
      event.stopPropagation();
      if (erasing.current === event.pointerId) {
        erasing.current = null;
        window.cancelAnimationFrame(eraseFrame.current); flushErase();
        void flush().catch(() => {});
        latest.current.onEraseEnd?.();
      }
      return;
    }
    const m = marquee.current;
    if (m?.id === event.pointerId) {
      event.stopPropagation(); marquee.current = null; setMarqueePath(null);
      if (!api || !tool.marquee) return;
      const s = api.getAppState();
      const screen = tool.marquee.shape === 'rect' ? (m.points.length > 1 ? rectPath(m.points[0], m.points[1]) : []) : m.points;
      const points = screen.map(([x, y]) => [x / s.zoom.value - s.scrollX, y / s.zoom.value - s.scrollY] as ScenePoint);
      if (points.length < 3 || polygonBounds(screen).width < 3 && polygonBounds(screen).height < 3) return;
      if (tool.marquee.purpose === 'select') lassoSelect(points, tool.marquee.filter);
      else latest.current.onMarquee?.(points, tool.marquee.purpose);
    }
  };
  const clearToolDrags = (pointerId?: number) => {
    if (pointerId === undefined || spaceDrag.current?.id === pointerId) { spaceDrag.current = null; setSpaceBand(null); }
    if (pointerId === undefined || tapeDrag.current?.id === pointerId) { tapeDrag.current = null; setTapePreview(null); }
    if (pointerId === undefined || rulerDrag.current?.id === pointerId) { rulerDrag.current = null; setRulerLine(null); }
    if (pointerId === undefined || erasing.current === pointerId) {
      if (erasing.current !== null) {
        erasing.current = null;
        window.cancelAnimationFrame(eraseFrame.current); flushErase();
        void flush().catch(() => {});
      }
    }
    if (pointerId === undefined || marquee.current?.id === pointerId) { marquee.current = null; setMarqueePath(null); }
  };
  const onPointerCancel = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'touch' && penDown.current) { event.stopPropagation(); return; }
    if (touches.current.has(event.pointerId)) return finishTouch(event);
    if (event.pointerType === 'pen') lastPenTime.current = performance.now();
    penDown.current = false;
    cancelHolds();
    gestureClaimed.current = null;
    scribble.current = null; setWritingState(false);
    clearToolDrags(event.pointerId);
  };
  const resetInputRef = useRef<() => void>(() => {});
  resetInputRef.current = () => { penDown.current = false; clearTouches(); cancelHolds(); clearToolDrags(); setWritingState(false); };
  useEffect(() => {
    const win = root.current?.ownerDocument.defaultView ?? window;
    const onBlur = () => resetInputRef.current();
    win.addEventListener('blur', onBlur);
    return () => { win.removeEventListener('blur', onBlur); window.cancelAnimationFrame(inertia.current); window.cancelAnimationFrame(eraseFrame.current); window.cancelAnimationFrame(touchFrame.current); setInkGestureActive(staticCanvas(), false); cancelHolds(); };
  }, []);

  const dark = props.theme === 'dark' && kind !== 'pages';
  const nightPaper = kind === 'pages' && !!props.nightPaper;
  const marqueeMode = tool.marquee ? ` is-marquee` : '';
  return <div ref={root} className={`ink-editor ink-editor-${kind}${tool.erase ? ' is-erasing' : ''}${tool.space ? ' is-space' : ''}${marqueeMode}${dark ? ' is-dark' : ''}${nightPaper ? ' is-night-paper' : ''}`} data-pressure={tool.pressure ? 'physical' : 'fixed'} data-ink-kind={tool.inkKind ?? ''} data-stabilize={tool.stabilize ?? 0}
    onContextMenuCapture={event => {
      if (performance.now() - lastTouchContextMenuTime.current < 800) {
        event.preventDefault(); event.stopPropagation(); return;
      }
      if (!handlesContextMenu || busy.current || editingTarget(event.target)) return;
      event.preventDefault(); event.stopPropagation();
      openContextMenu(event.clientX, event.clientY, 'mouse');
    }}
    onDoubleClickCapture={event => {
      if (!api || props.readOnly || !latest.current.onCardEdit || tool.marquee || tool.erase || tool.kernel !== 'selection') return;
      const box = root.current!.getBoundingClientRect(), s = api.getAppState(), x = (event.clientX - box.left) / s.zoom.value - s.scrollX, y = (event.clientY - box.top) / s.zoom.value - s.scrollY;
      const card = [...api.getSceneElements()].reverse().find(e => {
        if (!cardReference(e)) return false;
        const dx = x - e.x - e.width / 2, dy = y - e.y - e.height / 2;
        return Math.abs(dx * Math.cos(e.angle) + dy * Math.sin(e.angle)) <= e.width / 2 && Math.abs(-dx * Math.sin(e.angle) + dy * Math.cos(e.angle)) <= e.height / 2;
      });
      if (card) { event.stopPropagation(); event.preventDefault(); latest.current.onCardEdit(card); }
    }}
    onPointerLeave={() => { eraserCursor.current?.classList.remove('is-visible'); }}
    onLostPointerCapture={event => {
      const hadToolDrag = spaceDrag.current?.id === event.pointerId || tapeDrag.current?.id === event.pointerId || rulerDrag.current?.id === event.pointerId || erasing.current === event.pointerId || marquee.current?.id === event.pointerId;
      if (event.pointerType === 'pen') { penDown.current = false; lastPenTime.current = performance.now(); }
      if (menuHold.current?.id === event.pointerId || loopHold.current?.id === event.pointerId || drawHold.current?.id === event.pointerId) cancelHolds();
      if (touches.current.has(event.pointerId)) {
        window.cancelAnimationFrame(touchFrame.current);
        flushTouchGesture();
        touches.current.delete(event.pointerId);
        appliedTouches.current.delete(event.pointerId);
        if (touches.current.size < 2) setInkGestureActive(staticCanvas(), false);
        if (!touches.current.size) { touchBox.current = null; gesture.current = null; }
      }
      clearToolDrags(event.pointerId);
      if (event.pointerType === 'pen' || hadToolDrag || (!penDown.current && !touches.current.size)) setWritingState(false);
    }}
    onPointerDownCapture={onPointerDown} onPointerMoveCapture={onPointerMove} onPointerUpCapture={onPointerUp} onPointerCancelCapture={onPointerCancel}>
    {kind === 'pages' ? <PaperLayer layout={layout} views={views} pdf={pdf} sourceIssue={session.sourceIssue}/> : <GridLayer views={views} template={kind === 'canvas' ? session.manifest.pages[0].template : 'blank'} dark={dark}/>}
    {initial ? <Excalidraw langCode="zh-CN" excalidrawAPI={setApi} theme={dark ? 'dark' : 'light'} viewModeEnabled={props.readOnly ?? false} gridModeEnabled={!!props.gridSnap}
      onDuplicate={stripDuplicatedReviews}
      initialData={{ elements: initial.elements, files: { ...session.files }, appState: { viewBackgroundColor: 'transparent', currentItemRoughness: 0, gridModeEnabled: !!props.gridSnap, gridSize: 24, penMode: !props.fingerDraws, ...initial.appState } }}
      UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false, export: false, saveAsImage: false, changeViewBackgroundColor: false, clearCanvas: false, toggleTheme: false } }}
      handleKeyboardGlobally={false} detectScroll={false} onScrollChange={onScroll} onChange={onKernelChange}/>
      : <div className="ink-canvas-status" role="status">{loadError ? <><span>{loadError}</span><button type="button" onClick={() => setAttempt(n => n + 1)}>重试</button></> : <span className="ink-spinner" aria-label="正在载入"/>}</div>}
    {initial && !isReady && <div className="ink-canvas-status is-cover" role="status"><span className="ink-spinner" aria-label="正在准备"/></div>}
    {kind === 'pages' && isReady && <PageOverlay layout={layout} views={views} onAddPage={props.onAddPage} flash={flash}/>}
    {kind !== 'pages' && flash && isReady && <PageOverlay layout={layout} views={views} flash={flash}/>}
    {marqueePath && <svg className="ink-marquee" aria-hidden="true"><polygon points={marqueePath.map(p => p.join(',')).join(' ')}/></svg>}
    {spaceBand && <div className="ink-space-overlay" aria-hidden="true">
      <div className="ink-space-line" style={{ top: spaceBand.y }}/>
      <div className={`ink-space-band${spaceBand.dy < 0 ? ' is-negative' : ''}`} style={{ top: Math.min(spaceBand.y, spaceBand.y + spaceBand.dy), height: Math.abs(spaceBand.dy) }}/>
      <span className="ink-space-badge" style={{ top: spaceBand.y + spaceBand.dy }}>{spaceBand.sceneDy >= 0 ? `+${Math.round(spaceBand.sceneDy)}` : `${Math.round(spaceBand.sceneDy)}`} px</span>
    </div>}
    {tapePreview && <div className="ink-tape-preview" aria-hidden="true" style={{ left: tapePreview.left, top: tapePreview.top, width: tapePreview.width, height: tapePreview.height, background: tapePreview.color }}/>}
    {rulerLine && <svg className="ink-marquee" aria-hidden="true"><line x1={rulerLine.x1} y1={rulerLine.y1} x2={rulerLine.x2} y2={rulerLine.y2} stroke={rulerLine.color} strokeWidth={rulerLine.width} strokeOpacity={rulerLine.opacity} strokeLinecap="round"/></svg>}
    {lassoFlash && <svg key={lassoFlash.token} className="ink-marquee ink-lasso-flash" aria-hidden="true"><polygon points={lassoFlash.points.map(p => p.join(',')).join(' ')}/></svg>}
    {holdRing && <div className="ink-hold-ring" aria-hidden="true" style={{ transform: `translate(${holdRing.x}px, ${holdRing.y}px)` }}><span/></div>}
    {penLassoActive && <div className="ink-mode-hint ink-pen-lasso-hint" role="status">套索已选中，拖动或使用操作栏；点空白处继续书写<button type="button" onClick={() => handle.clearSelection()}>继续书写</button></div>}
    {renderPending && <div className="ink-render-status" role="status"><span className="ink-spinner"/>正在绘制</div>}
    {tool.erase && <div ref={eraserCursor} className="ink-eraser-cursor" aria-hidden="true"/>}
  </div>;
}), (a, b) => a.session === b.session && a.pdf === b.pdf && a.kind === b.kind && a.pagesKey === b.pagesKey && a.fingerDraws === b.fingerDraws && a.zoomLock === b.zoomLock && a.nightPaper === b.nightPaper && a.gridSnap === b.gridSnap &&
  a.ruler?.x === b.ruler?.x && a.ruler?.y === b.ruler?.y && a.ruler?.angle === b.ruler?.angle && a.ruler?.length === b.ruler?.length && a.theme === b.theme && a.readOnly === b.readOnly &&
  a.tool.kernel === b.tool.kernel && a.tool.inkKind === b.tool.inkKind && a.tool.space === b.tool.space && a.tool.tape?.color === b.tool.tape?.color && a.tool.tape?.height === b.tool.tape?.height && a.tool.color === b.tool.color && a.tool.width === b.tool.width && a.tool.opacity === b.tool.opacity && a.tool.fontSize === b.tool.fontSize && a.tool.pressure === b.tool.pressure &&
  a.tool.strokeStyle === b.tool.strokeStyle && a.tool.fillColor === b.tool.fillColor && a.tool.stabilize === b.tool.stabilize &&
  a.tool.scribble === b.tool.scribble && a.tool.circleLasso === b.tool.circleLasso && a.tool.holdToShape === b.tool.holdToShape && a.tool.lassoFilter === b.tool.lassoFilter &&
  a.tool.erase?.whole === b.tool.erase?.whole && a.tool.erase?.radius === b.tool.erase?.radius && a.tool.erase?.highlighterOnly === b.tool.erase?.highlighterOnly &&
  a.tool.marquee?.shape === b.tool.marquee?.shape && a.tool.marquee?.purpose === b.tool.marquee?.purpose && a.tool.marquee?.filter === b.tool.marquee?.filter &&
  !!a.onAddPage === !!b.onAddPage && !!a.onContextMenu === !!b.onContextMenu);

function createShapeElement(shape: RecognizedShape, template: { strokeColor: string; strokeWidth: number; opacity: number }, inkKind?: 'pen' | 'highlighter'): Element[] {
  const customData = inkKind ? { inkKind } : undefined;
  const style = { strokeColor: template.strokeColor, strokeWidth: template.strokeWidth, opacity: template.opacity, roughness: 0, backgroundColor: 'transparent', ...(customData ? { customData } : {}) };
  if (shape.kind === 'line' || shape.kind === 'arrow') {
    const dx = shape.end[0] - shape.start[0], dy = shape.end[1] - shape.start[1];
    const points: LocalPoint[] = [[0, 0] as LocalPoint, [dx, dy] as LocalPoint];
    return convertToExcalidrawElements([{ type: shape.kind, x: shape.start[0], y: shape.start[1], width: Math.abs(dx), height: Math.abs(dy), points, ...style }]);
  }
  return convertToExcalidrawElements([{ type: shape.kind, x: shape.x, y: shape.y, width: Math.max(4, shape.width), height: Math.max(4, shape.height), ...style }]);
}
const rectPath = (a: ScenePoint, b: ScenePoint): ScenePoint[] => [a, [b[0], a[1]], b, [a[0], b[1]]];
const geometryOf = (layout: PageLayout) => layout.placements.map(({ page: p, x, y, paper }) => `${p.id}:${x},${y}:${paper.x},${paper.y},${paper.width}x${paper.height}`).join('|');
