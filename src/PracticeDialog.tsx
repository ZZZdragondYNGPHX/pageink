import React, { useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { IconButton, InkIcon } from './InkIcon';
import { isImeComposing, LayerContext, Segmented } from './ui';
import { renderAttemptPreview } from './preview';
import type { PracticeDialogProps } from './practice-types';
import type { PracticeAttempt, PracticeMaskMode, ReviewRating } from './review-model';

const MIN_CUTOFF_RATIO = 0.08;
const MAX_CUTOFF_RATIO = 0.92;
const DEFAULT_CUTOFF_RATIO = 0.42;

const RATING_META: Record<ReviewRating, { label: string; tone: string }> = {
  1: { label: '重来', tone: 'again' },
  2: { label: '困难', tone: 'hard' },
  3: { label: '良好', tone: 'good' },
  4: { label: '容易', tone: 'easy' },
};

const MASK_OPTIONS: readonly { value: PracticeMaskMode; label: string; title: string }[] = [
  { value: 'cutoff', label: '从这里重做', title: '保留上方题干或前序推导，遮挡分割线以下步骤' },
  { value: 'tapes', label: '按胶带遮挡', title: '重练时仅遮挡区域内的遮挡胶带内容' },
  { value: 'full', label: '整块重做', title: '重练时遮挡整块选区，仅凭标题与提示重做' },
];

const NO_TAPES_WARNING = '当前选区内没有遮挡胶带，请先画胶带或使用「从这里重做」分割线';

function isAbortError(error: unknown): boolean {
  return (error instanceof Error || error instanceof DOMException) && error.name === 'AbortError';
}

function clampCutoffY(value: number | undefined, height: number): number {
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 100;
  const min = safeHeight * MIN_CUTOFF_RATIO;
  const max = safeHeight * MAX_CUTOFF_RATIO;
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : safeHeight * DEFAULT_CUTOFF_RATIO;
  return Math.round(Math.max(min, Math.min(max, raw)) * 10) / 10;
}

function conceptLabel(path: string): { name: string; folder: string } {
  const clean = path.replace(/\.md$/i, '');
  const slash = clean.lastIndexOf('/');
  return slash >= 0 ? { name: clean.slice(slash + 1), folder: clean.slice(0, slash) } : { name: clean, folder: '' };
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

function AttemptThumb({ attempt }: { attempt: PracticeAttempt }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    void renderAttemptPreview(attempt, 160, 96).then(rendered => {
      if (cancelled) return;
      const target = canvasRef.current;
      if (!target) return;
      target.width = rendered.width;
      target.height = rendered.height;
      const ctx = target.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(rendered, 0, 0);
    }).catch(error => {
      if (!cancelled && !isAbortError(error)) setFailed(true);
    });
    return () => { cancelled = true; };
  }, [attempt]);

  if (failed) return <div className="ink-practice-attempt-thumb is-fallback"><InkIcon name="warning"/></div>;
  return <div className="ink-practice-attempt-thumb"><canvas ref={canvasRef}/></div>;
}

export function PracticeDialog(props: PracticeDialogProps) {
  const { open, draft } = props;
  const propsRef = useRef(props);
  propsRef.current = props;
  const layer = useContext(LayerContext);
  const titleId = useId();
  const titleInputId = useId();
  const conceptInputId = useId();
  const promptInputId = useId();

  const isTape = draft.kind === 'tape';
  const rectHeight = draft.rect.height > 0 ? draft.rect.height : 100;

  const [title, setTitle] = useState(draft.title);
  const [maskMode, setMaskMode] = useState<PracticeMaskMode>(isTape ? 'tapes' : draft.maskMode);
  const [cutoffY, setCutoffY] = useState<number>(() => clampCutoffY(draft.cutoffY, rectHeight));
  const [concepts, setConcepts] = useState<string[]>(draft.concepts);
  const [prompt, setPrompt] = useState(draft.prompt);

  const [conceptQuery, setConceptQuery] = useState('');
  const [conceptOpen, setConceptOpen] = useState(false);
  const [activeSuggest, setActiveSuggest] = useState(0);

  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [previewReady, setPreviewReady] = useState(false);
  const [draggingCutoff, setDraggingCutoff] = useState(false);

  const [attempts, setAttempts] = useState<PracticeAttempt[]>([]);
  const [attemptsLoading, setAttemptsLoading] = useState(false);
  const [attemptsError, setAttemptsError] = useState('');
  const [attemptsOpen, setAttemptsOpen] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const dialogRef = useRef<HTMLElement>(null);
  const previewWrapRef = useRef<HTMLDivElement>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const dragPointerId = useRef<number | null>(null);
  const blurTimerRef = useRef<number | undefined>(undefined);
  const submitting = useRef(false);

  useEffect(() => () => { window.clearTimeout(blurTimerRef.current); }, []);

  useEffect(() => {
    if (!open) return;
    setTitle(draft.title);
    setMaskMode(draft.kind === 'tape' ? 'tapes' : draft.maskMode);
    setCutoffY(clampCutoffY(draft.cutoffY, draft.rect.height));
    setConcepts([...draft.concepts]);
    setPrompt(draft.prompt);
    setConceptQuery('');
    setConceptOpen(false);
    setActiveSuggest(0);
    setError('');
    setAttemptsOpen(false);
    submitting.current = false;
    setBusy(false);
  }, [open, draft]);

  // Render real region/tape preview canvas with AbortController cleanup.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setPreviewLoading(true);
    setPreviewError('');
    setPreviewReady(false);
    void propsRef.current.renderPreview(controller.signal).then(rendered => {
      if (controller.signal.aborted) return;
      const target = previewCanvasRef.current;
      if (!target) return;
      target.width = rendered.width;
      target.height = rendered.height;
      const ctx = target.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, target.width, target.height);
      ctx.drawImage(rendered, 0, 0);
      setPreviewReady(true);
    }).catch(err => {
      if (controller.signal.aborted || isAbortError(err)) return;
      setPreviewError(err instanceof Error ? err.message : '预览渲染失败');
    }).finally(() => {
      if (!controller.signal.aborted) setPreviewLoading(false);
    });
    return () => { controller.abort(); };
  }, [open, draft]);

  // Load archived handwritten attempts when editing an existing practice item.
  const hasLoadAttempts = !!props.loadAttempts;
  useEffect(() => {
    if (!open || !draft.reviewId || !propsRef.current.loadAttempts) {
      setAttempts([]);
      setAttemptsError('');
      setAttemptsLoading(false);
      return;
    }
    let cancelled = false;
    setAttemptsLoading(true);
    setAttemptsError('');
    void propsRef.current.loadAttempts(draft.reviewId).then(list => {
      if (!cancelled) setAttempts(list);
    }).catch(err => {
      if (!cancelled && !isAbortError(err)) {
        setAttemptsError(err instanceof Error ? err.message : '无法加载历史作答');
      }
    }).finally(() => {
      if (!cancelled) setAttemptsLoading(false);
    });
    return () => { cancelled = true; };
  }, [open, draft.reviewId, hasLoadAttempts]);

  // Focus dialog on open and handle Escape outside focused children.
  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      const target = dialogRef.current?.querySelector<HTMLElement>('[data-autofocus]');
      (target ?? dialogRef.current)?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const allConcepts = useMemo(() => (open ? propsRef.current.listConcepts() : []), [open, draft]);

  const suggestions = useMemo(() => {
    const selected = new Set(concepts);
    const q = conceptQuery.trim().toLowerCase();
    const list = allConcepts.filter(path => {
      if (selected.has(path)) return false;
      if (!q) return true;
      const { name, folder } = conceptLabel(path);
      return name.toLowerCase().includes(q) || folder.toLowerCase().includes(q) || path.toLowerCase().includes(q);
    });
    return list.slice(0, 16);
  }, [allConcepts, concepts, conceptQuery]);

  useEffect(() => {
    setActiveSuggest(prev => (suggestions.length ? Math.min(prev, suggestions.length - 1) : 0));
  }, [suggestions.length]);

  if (!open) return null;

  const cutoffRatio = Math.max(MIN_CUTOFF_RATIO, Math.min(MAX_CUTOFF_RATIO, cutoffY / rectHeight));
  const cutoffPercent = Math.round(cutoffRatio * 100);
  const showCutoff = !isTape && maskMode === 'cutoff';
  const noTapesInRegion = !isTape && draft.hasTapes === false;
  const invalidTapesMode = noTapesInRegion && maskMode === 'tapes';

  const handleMaskModeChange = (nextMode: PracticeMaskMode) => {
    setMaskMode(nextMode);
    if (nextMode !== 'tapes' && error === NO_TAPES_WARNING) {
      setError('');
    }
  };

  const updateCutoffFromClientY = (clientY: number) => {
    const wrap = previewWrapRef.current;
    if (!wrap) return;
    const box = wrap.getBoundingClientRect();
    if (box.height <= 0) return;
    const ratio = Math.max(MIN_CUTOFF_RATIO, Math.min(MAX_CUTOFF_RATIO, (clientY - box.top) / box.height));
    setCutoffY(Math.round(ratio * rectHeight * 10) / 10);
  };

  const onCutoffPointerDown = (event: React.PointerEvent<HTMLElement>) => {
    if (!showCutoff || busy || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragPointerId.current = event.pointerId;
    setDraggingCutoff(true);
    event.currentTarget.setPointerCapture(event.pointerId);
    updateCutoffFromClientY(event.clientY);
  };

  const onCutoffPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    if (dragPointerId.current !== event.pointerId) return;
    event.preventDefault();
    event.stopPropagation();
    updateCutoffFromClientY(event.clientY);
  };

  const onCutoffPointerEnd = (event: React.PointerEvent<HTMLElement>) => {
    if (dragPointerId.current !== event.pointerId) return;
    event.stopPropagation();
    dragPointerId.current = null;
    setDraggingCutoff(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const onCutoffKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!showCutoff || isImeComposing(event)) return;
    const step = event.shiftKey ? 0.08 : 0.02;
    let nextRatio: number | null = null;
    if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') nextRatio = cutoffRatio - step;
    else if (event.key === 'ArrowDown' || event.key === 'ArrowRight') nextRatio = cutoffRatio + step;
    else if (event.key === 'PageUp') nextRatio = cutoffRatio - 0.1;
    else if (event.key === 'PageDown') nextRatio = cutoffRatio + 0.1;
    else if (event.key === 'Home') nextRatio = MIN_CUTOFF_RATIO;
    else if (event.key === 'End') nextRatio = MAX_CUTOFF_RATIO;
    if (nextRatio === null) return;
    event.preventDefault();
    event.stopPropagation();
    const clamped = Math.max(MIN_CUTOFF_RATIO, Math.min(MAX_CUTOFF_RATIO, nextRatio));
    setCutoffY(Math.round(clamped * rectHeight * 10) / 10);
  };

  const addConcept = (path: string) => {
    const trimmed = path.trim();
    if (!trimmed || concepts.includes(trimmed)) return;
    setConcepts(prev => [...prev, trimmed]);
    setConceptQuery('');
    setActiveSuggest(0);
    setConceptOpen(false);
  };

  const removeConcept = (path: string) => {
    setConcepts(prev => prev.filter(item => item !== path));
  };

  const handleConceptKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setConceptOpen(true);
      if (suggestions.length) setActiveSuggest(prev => (prev + 1) % suggestions.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setConceptOpen(true);
      if (suggestions.length) setActiveSuggest(prev => (prev - 1 + suggestions.length) % suggestions.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (suggestions.length > 0) {
        addConcept(suggestions[activeSuggest] ?? suggestions[0]);
      } else if (conceptQuery.trim()) {
        const match = allConcepts.find(p => p.toLowerCase() === conceptQuery.trim().toLowerCase() || conceptLabel(p).name.toLowerCase() === conceptQuery.trim().toLowerCase());
        if (match) addConcept(match);
      }
    } else if (event.key === 'Escape' && conceptOpen) {
      event.preventDefault();
      event.stopPropagation();
      setConceptOpen(false);
    }
  };

  const handleSave = async () => {
    if (submitting.current) return;
    if (invalidTapesMode) {
      setError(NO_TAPES_WARNING);
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      const effectiveMode: PracticeMaskMode = isTape ? 'tapes' : maskMode;
      const finalCutoff = effectiveMode === 'cutoff' ? clampCutoffY(cutoffY, rectHeight) : undefined;
      await propsRef.current.onSave({
        title: title.trim() || draft.title.trim() || '未命名重练题',
        maskMode: effectiveMode,
        ...(finalCutoff !== undefined ? { cutoffY: finalCutoff } : {}),
        concepts,
        prompt: prompt.trim(),
      });
      propsRef.current.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存重练设置失败');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const handleRemove = async () => {
    if (!propsRef.current.onRemove || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError('');
    try {
      await propsRef.current.onRemove();
      propsRef.current.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '移除重练设置失败');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    event.stopPropagation();
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (conceptOpen) {
        setConceptOpen(false);
        return;
      }
      if (!busy) propsRef.current.onClose();
    } else if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void handleSave();
    }
  };

  const dialogNode = (
    <div
      className="ink-practice-backdrop"
      onPointerDown={event => {
        if (event.target === event.currentTarget && !busy) propsRef.current.onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="ink-practice-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy}
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
      >
        <header className="ink-practice-dialog-head">
          <div className="ink-practice-dialog-title">
            <InkIcon name={isTape ? 'tape' : 'scratch'}/>
            <div>
              <h2 id={titleId}>{draft.reviewId ? '编辑重练题' : isTape ? '将胶带加入重练' : '设为重练题 / 从这里重做'}</h2>
              <p>{isTape ? '重练时将自动遮挡此胶带内容，可在右侧默写板独立作答' : '拖出分割线，决定重练时保留哪些题干、藏住哪一步推导'}</p>
            </div>
          </div>
          <IconButton icon="close" label="关闭弹窗" disabled={busy} onClick={() => propsRef.current.onClose()}/>
        </header>

        <div className="ink-practice-dialog-body">
          <div className="ink-practice-dialog-preview-col">
            <div className="ink-practice-section-bar">
              <span className="ink-practice-section-label">重练遮挡预览</span>
              {!isTape ? (
                <Segmented
                  label="遮挡模式"
                  value={maskMode}
                  onChange={handleMaskModeChange}
                  options={MASK_OPTIONS}
                />
              ) : (
                <span className="ink-practice-mode-pill"><InkIcon name="tape"/>胶带遮挡</span>
              )}
            </div>

            <div className="ink-practice-preview-frame">
              <div
                ref={previewWrapRef}
                className={`ink-practice-preview-wrap${showCutoff ? ' is-cutoff-interactive' : ''}${draggingCutoff ? ' is-dragging' : ''}`}
                onPointerDown={showCutoff ? onCutoffPointerDown : undefined}
                onPointerMove={showCutoff ? onCutoffPointerMove : undefined}
                onPointerUp={showCutoff ? onCutoffPointerEnd : undefined}
                onPointerCancel={showCutoff ? onCutoffPointerEnd : undefined}
                onLostPointerCapture={showCutoff ? onCutoffPointerEnd : undefined}
              >
                <canvas ref={previewCanvasRef} className={`ink-practice-preview-canvas${previewReady ? ' is-ready' : ''}`}/>

                {previewLoading && (
                  <div className="ink-practice-preview-state" role="status">
                    <span className="ink-spinner" aria-hidden="true"/>
                    <span>正在渲染选区预览…</span>
                  </div>
                )}

                {previewError && !previewLoading && (
                  <div className="ink-practice-preview-state is-error" role="alert">
                    <InkIcon name="warning"/>
                    <span>{previewError}</span>
                  </div>
                )}

                {previewReady && showCutoff && (
                  <>
                    <div className="ink-practice-cutoff-veil" style={{ top: `${cutoffRatio * 100}%` }} aria-hidden="true">
                      <span className="ink-practice-cutoff-veil-hint">重练时遮挡区域</span>
                    </div>
                    <div
                      className={`ink-practice-cutoff-line${draggingCutoff ? ' is-dragging' : ''}`}
                      style={{ top: `${cutoffRatio * 100}%` }}
                      role="slider"
                      tabIndex={0}
                      aria-label="从这里重做分割线位置"
                      aria-orientation="vertical"
                      aria-valuemin={Math.round(MIN_CUTOFF_RATIO * 100)}
                      aria-valuemax={Math.round(MAX_CUTOFF_RATIO * 100)}
                      aria-valuenow={cutoffPercent}
                      aria-valuetext={`位于 ${cutoffPercent}% 处，以下内容将在重练时遮挡`}
                      onKeyDown={onCutoffKeyDown}
                    >
                      <span className="ink-practice-cutoff-rule" aria-hidden="true"/>
                      <span className="ink-practice-cutoff-pill">
                        <InkIcon name="grip"/>
                        <span>从这里重做 ↓ 以下步骤将在重练时遮挡</span>
                        <span className="ink-practice-cutoff-pct">{cutoffPercent}%</span>
                      </span>
                    </div>
                  </>
                )}

                {previewReady && !isTape && maskMode === 'full' && (
                  <div className="ink-practice-full-veil" aria-hidden="true">
                    <span>整块重做 · 重练时遮挡整个区域</span>
                  </div>
                )}

                {previewReady && (isTape || maskMode === 'tapes') && (
                  <div className={`ink-practice-mode-badge${invalidTapesMode ? ' is-warning' : ''}`} aria-hidden="true">
                    <InkIcon name={invalidTapesMode ? 'warning' : 'tape'}/>
                    <span>{isTape ? '重练时遮挡此胶带内容' : invalidTapesMode ? '当前选区内没有遮挡胶带' : '重练时仅遮挡区域内胶带'}</span>
                  </div>
                )}
              </div>
            </div>

            {invalidTapesMode && (
              <div className="ink-practice-tapes-warning" role="alert">
                <div className="ink-practice-tapes-warning-copy">
                  <InkIcon name="warning"/>
                  <span>{NO_TAPES_WARNING}</span>
                </div>
                <div className="ink-practice-tapes-warning-actions">
                  <button
                    type="button"
                    className="ink-practice-tapes-switch-btn"
                    disabled={busy}
                    onClick={() => handleMaskModeChange('cutoff')}
                  >
                    改用「从这里重做」
                  </button>
                  <button
                    type="button"
                    className="ink-practice-tapes-switch-btn"
                    disabled={busy}
                    onClick={() => handleMaskModeChange('full')}
                  >
                    改用「整块重做」
                  </button>
                </div>
              </div>
            )}

            {showCutoff && (
              <p className="ink-practice-helper">上下拖动分割线，或聚焦手柄后用方向键微调（Shift + 方向键可大步移动）。</p>
            )}
          </div>

          <div className="ink-practice-dialog-form-col">
            <label className="ink-practice-field" htmlFor={titleInputId}>
              <span>题目标题</span>
              <input
                id={titleInputId}
                type="text"
                data-autofocus
                value={title}
                disabled={busy}
                placeholder="例如：泰勒展开求极限例题 3"
                onChange={event => setTitle(event.target.value)}
              />
            </label>

            <div className="ink-practice-field">
              <label htmlFor={conceptInputId}>关联知识点（Markdown 笔记）</label>
              <div className="ink-practice-concept-box">
                {concepts.length > 0 && (
                  <div className="ink-practice-chips" role="list" aria-label="已关联知识点">
                    {concepts.map(path => {
                      const info = conceptLabel(path);
                      return (
                        <span key={path} className="ink-practice-chip" role="listitem">
                          {props.onOpenConcept ? (
                            <button
                              type="button"
                              className="ink-practice-chip-link"
                              title={`打开知识点笔记：${path}`}
                              disabled={busy}
                              onClick={() => void propsRef.current.onOpenConcept?.(path).catch(err => setError(err instanceof Error ? err.message : '无法打开知识点笔记'))}
                            >
                              <InkIcon name="docText"/>
                              <span>{info.name}</span>
                            </button>
                          ) : (
                            <span className="ink-practice-chip-text" title={path}>
                              <InkIcon name="docText"/>
                              <span>{info.name}</span>
                            </span>
                          )}
                          <button
                            type="button"
                            className="ink-practice-chip-remove"
                            aria-label={`移除知识点 ${info.name}`}
                            disabled={busy}
                            onClick={() => removeConcept(path)}
                          >
                            <InkIcon name="close"/>
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}

                <div className="ink-practice-concept-input-wrap">
                  <InkIcon name="search"/>
                  <input
                    id={conceptInputId}
                    type="text"
                    value={conceptQuery}
                    disabled={busy}
                    placeholder={allConcepts.length ? '输入关键词筛选库内 Markdown 知识点，回车添加…' : '当前笔记库暂无 Markdown 知识点笔记'}
                    aria-expanded={conceptOpen}
                    aria-autocomplete="list"
                    onFocus={() => {
                      window.clearTimeout(blurTimerRef.current);
                      setConceptOpen(true);
                    }}
                    onBlur={() => {
                      window.clearTimeout(blurTimerRef.current);
                      blurTimerRef.current = window.setTimeout(() => setConceptOpen(false), 140);
                    }}
                    onChange={event => {
                      setConceptQuery(event.target.value);
                      setConceptOpen(true);
                      setActiveSuggest(0);
                    }}
                    onKeyDown={handleConceptKeyDown}
                  />
                </div>

                {conceptOpen && suggestions.length > 0 && (
                  <ul className="ink-practice-suggest-list" role="listbox" aria-label="知识点候选列表">
                    {suggestions.map((path, index) => {
                      const info = conceptLabel(path);
                      return (
                        <li key={path} role="option" aria-selected={index === activeSuggest}>
                          <button
                            type="button"
                            className={`ink-practice-suggest-item${index === activeSuggest ? ' is-active' : ''}`}
                            onMouseDown={event => {
                              event.preventDefault();
                              addConcept(path);
                            }}
                          >
                            <InkIcon name="docText"/>
                            <span className="ink-practice-suggest-name">{info.name}</span>
                            {info.folder && <small className="ink-practice-suggest-folder">{info.folder}</small>}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {conceptOpen && conceptQuery.trim() !== '' && suggestions.length === 0 && (
                  <div className="ink-practice-suggest-empty">未找到匹配的 Markdown 笔记</div>
                )}
              </div>
              <small className="ink-practice-field-hint">关联知识点后，可在「按知识点」与「跨笔记盲练」中按主题交错重练。</small>
            </div>

            <label className="ink-practice-field" htmlFor={promptInputId}>
              <span>自测提示语（可选）</span>
              <textarea
                id={promptInputId}
                rows={2}
                value={prompt}
                disabled={busy}
                placeholder="例如：提示用分部积分，注意边界符号变化"
                onChange={event => setPrompt(event.target.value)}
              />
              <small className="ink-practice-field-hint">提示语在「盲练模式」未揭晓前会自动隐藏，避免剧透思路。</small>
            </label>

            {draft.reviewId && hasLoadAttempts && (
              <div className="ink-practice-attempts-box">
                <button
                  type="button"
                  className="ink-practice-attempts-toggle"
                  aria-expanded={attemptsOpen}
                  onClick={() => setAttemptsOpen(v => !v)}
                >
                  <InkIcon name="history"/>
                  <span>历次作答记录</span>
                  <span className="ink-practice-count-badge">
                    {attemptsLoading ? '加载中…' : `${attempts.length} 次`}
                  </span>
                  <InkIcon name={attemptsOpen ? 'up' : 'down'} className="ink-practice-chevron"/>
                </button>

                {attemptsOpen && (
                  <div className="ink-practice-attempts-body">
                    {attemptsError && <p className="ink-practice-inline-error" role="alert">{attemptsError}</p>}
                    {!attemptsLoading && !attemptsError && attempts.length === 0 && (
                      <p className="ink-practice-attempts-empty">还没有保存的手写默写记录。</p>
                    )}
                    {attempts.length > 0 && (
                      <div className="ink-practice-attempts-grid">
                        {attempts.map((attempt, index) => {
                          const meta = RATING_META[attempt.rating];
                          return (
                            <div key={attempt.attemptId} className="ink-practice-attempt-card">
                              <AttemptThumb attempt={attempt}/>
                              <div className="ink-practice-attempt-meta">
                                <span className={`ink-practice-rating-tag is-${meta.tone}`}>{meta.label}</span>
                                <small>第 {attempts.length - index} 次 · {formatRelativeTime(attempt.createdAt)}</small>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {error && (
          <div className="ink-practice-dialog-error" role="alert">
            <InkIcon name="warning"/>
            <span>{error}</span>
          </div>
        )}

        <footer className="ink-practice-dialog-foot">
          {props.onRemove && draft.reviewId ? (
            <button type="button" className="ink-practice-btn-danger" disabled={busy} onClick={() => void handleRemove()}>
              <InkIcon name="trash"/>
              <span>移除重练</span>
            </button>
          ) : (
            <span className="ink-practice-shortcut-hint">Ctrl / ⌘ + Enter 保存</span>
          )}
          <div className="ink-practice-dialog-actions">
            <button type="button" className="ink-practice-btn-ghost" disabled={busy} onClick={() => propsRef.current.onClose()}>取消</button>
            <button
              type="button"
              className="mod-cta ink-practice-btn-primary"
              disabled={busy || invalidTapesMode}
              title={invalidTapesMode ? NO_TAPES_WARNING : undefined}
              onClick={() => void handleSave()}
            >
              {busy ? <><span className="ink-spinner" aria-hidden="true"/>正在保存…</> : '保存重练题'}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );

  return layer ? createPortal(dialogNode, layer) : dialogNode;
}
