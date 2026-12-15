import React, { useEffect, useReducer, useRef, useState } from 'react';
import type { Page, Region } from './model';
import { pageRect } from './model';
import type { Session } from './session';
import type { PdfOutlineItem, PdfService } from './pdf';
import { renderArea } from './preview';
import { IconButton, InkIcon } from './InkIcon';
import { searchDocument, SearchHit } from './search';
import type { SidebarTab } from './preferences';
import type { BacklinkEntry } from './host';
import { isImeComposing } from './ui';

export type DragLinkTarget = { page?: string; pageNumber?: number; region?: string; title?: string; embed?: boolean };

function startDragLink(event: React.DragEvent, build: ((target: DragLinkTarget) => string) | undefined, target: DragLinkTarget) {
  if (!build) return;
  const link = build(target);
  if (!link) return;
  event.dataTransfer.effectAllowed = 'copyLink';
  event.dataTransfer.setData('text/plain', link);
  event.dataTransfer.setData('application/x-pageink-link', link);
}

/** Renders at most two previews at once so scrolling the list never floods the main thread. */
class PreviewQueue {
  private running = 0; private waiting: (() => void)[] = [];
  async run<T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        const index = this.waiting.indexOf(start);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(new DOMException('缩略图渲染已取消', 'AbortError'));
      };
      const start = () => { signal.removeEventListener('abort', abort); this.running++; resolve(); };
      if (this.running < 2) start();
      else { this.waiting.push(start); signal.addEventListener('abort', abort, { once: true }); }
    });
    try { signal.throwIfAborted(); return await task(); } finally { this.running--; this.waiting.shift()?.(); }
  }
}
const queue = new PreviewQueue();

function Thumbnail({ session, page, pdf, version, root }: { session: Session; page: Page; pdf?: PdfService; version: string; root: HTMLElement | null }) {
  const canvas = useRef<HTMLCanvasElement>(null), [visible, setVisible] = useState(false), drawn = useRef('');
  useEffect(() => {
    const target = canvas.current!; const observer = new IntersectionObserver(entries => setVisible(entries.some(e => e.isIntersecting)), { root, rootMargin: '300px 0px' });
    observer.observe(target); return () => observer.disconnect();
  }, [root]);
  useEffect(() => {
    if (!visible || drawn.current === version) return;
    const abort = new AbortController();
    const timer = window.setTimeout(() => void queue.run(abort.signal, async () => {
      abort.signal.throwIfAborted();
      const rect = pageRect(page), scale = Math.min(1, 132 * devicePixelRatio / rect.width);
      const rendered = await renderArea(session, page, rect, scale, pdf, abort.signal);
      const target = canvas.current; if (!target || abort.signal.aborted) return;
      target.width = rendered.width; target.height = rendered.height; target.getContext('2d')!.drawImage(rendered, 0, 0);
      rendered.width = rendered.height = 0; drawn.current = version;
    }).catch(() => {}), drawn.current ? 5000 : 30);
    return () => { window.clearTimeout(timer); abort.abort(); };
  }, [visible, version, pdf]);
  useEffect(() => () => { if (canvas.current) canvas.current.width = canvas.current.height = 0; }, []);
  const rect = pageRect(page);
  return <canvas ref={canvas} className="ink-thumb-canvas" style={{ aspectRatio: `${rect.width} / ${rect.height}` }}/>;
}

export function PageList({ session, pdf, current, onSelect, onMenu, onAdd, onOpenSettings, onDragLink }: {
  session: Session; pdf?: PdfService; current?: string; onSelect: (id: string) => void; onMenu: (id: string, anchor: HTMLElement) => void; onAdd: () => void;
  onOpenSettings?: (anchor: HTMLElement) => void;
  onDragLink?: (target: DragLinkTarget) => string;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    let lastRevs = session.manifest.pages.map(p => session.revision(p.id)).join(',');
    const onSession = () => {
      const next = session.manifest.pages.map(p => session.revision(p.id)).join(',');
      if (next !== lastRevs) { lastRevs = next; bump(); }
    };
    session.listeners.add(onSession);
    return () => { session.listeners.delete(onSession); };
  }, [session]);
  useEffect(() => {
    const item = list.current?.querySelector<HTMLElement>(`[data-page="${current}"]`);
    if (item && list.current) { const a = item.getBoundingClientRect(), b = list.current.getBoundingClientRect(); if (a.top < b.top || a.bottom > b.bottom) item.scrollIntoView({ block: 'nearest' }); }
  }, [current]);
  return <><div className="ink-page-list" ref={list}>
    {session.manifest.pages.map((page, index) => {
      const version = `${session.revision(page.id)}|${page.template}|${page.width}x${page.height}|${Object.values(page.margins).join(',')}|${pdf ? 1 : 0}`;
      return <div key={page.id} className="ink-thumb" data-page={page.id} aria-current={page.id === current ? 'page' : undefined}>
        <button type="button" className="ink-thumb-button" aria-label={`第 ${index + 1} 页`} draggable={!!onDragLink}
          onDragStart={onDragLink ? event => startDragLink(event, onDragLink, { page: page.id, pageNumber: index + 1, title: `第 ${index + 1} 页`, embed: event.shiftKey }) : undefined}
          onClick={() => onSelect(page.id)} onContextMenu={event => { event.preventDefault(); onMenu(page.id, event.currentTarget); }}>
          <Thumbnail session={session} page={page} pdf={pdf} version={version} root={list.current}/>
        </button>
        <div className="ink-thumb-footer"><span>第 {index + 1} 页</span><IconButton icon="more" label={`第 ${index + 1} 页操作`} className="ink-thumb-more" onClick={event => onMenu(page.id, event.currentTarget)}/></div>
      </div>;
    })}
  </div><div className="ink-sidebar-footer">
    <button type="button" className="ink-thumb-add" onClick={onAdd}><InkIcon name="plus"/><span>添加页面</span></button>
    {onOpenSettings && <button type="button" className="ink-thumb-settings" onClick={event => onOpenSettings(event.currentTarget)}><InkIcon name="sliders"/><span>纸张设置</span></button>}
  </div></>;
}

const maskLabels = { cutoff: '从这里重做', tapes: '胶带遮挡', full: '整区重做' };

export function BookmarkList({ regions, pageNumber, onOpen, onMenu, onAdd, onSaveView, renaming, onRename, onDragLink, practice, onPractice, onEditPractice }: {
  practice?: { total: number; due: number };
  onPractice?: () => void;
  onEditPractice?: (region: Region) => void;
  regions: readonly Region[]; pageNumber: (pageId: string) => number; onOpen: (region: Region) => void; onMenu: (region: Region, anchor: HTMLElement) => void; onAdd: () => void;
  onSaveView?: () => void;
  renaming: string | null; onRename: (region: Region, title: string | null) => void;
  onDragLink?: (target: DragLinkTarget) => string;
}) {
  const composing = useRef(false);
  return <div className="ink-bookmarks">
    {!!practice?.total && onPractice && <button type="button" className="ink-sidebar-action ink-bookmark-summary" onClick={onPractice}>
      <InkIcon name="rotate"/>重练本笔记（{practice.total} 题）<small>{practice.due ? `${practice.due} 题到期` : '今日已完成'}</small>
    </button>}
    {onSaveView && <button type="button" className="ink-sidebar-action" onClick={onSaveView}><InkIcon name="plus"/>保存当前视野</button>}
    <button type="button" className="ink-sidebar-action" onClick={onAdd}><InkIcon name="capture"/>框选区域加书签</button>
    {regions.length === 0 && <div className="ink-empty"><InkIcon name="bookmark"/><strong>{onSaveView ? '让想法有迹可循' : '把重点留在手边'}</strong><p>{onSaveView ? '保存画布上的一处视野，下次一点就能回到这里。' : '框住题目、笔记或图表，添加书签后随时跳回。'}</p></div>}
    {regions.map(region => <div key={region.id} className="ink-bookmark">
      {renaming === region.id ? <form className="ink-rename" onSubmit={event => { event.preventDefault(); if (composing.current) return; onRename(region, new FormData(event.currentTarget).get('title') as string); }}>
        <input name="title" defaultValue={region.title} aria-label="书签名称" data-autofocus autoFocus onFocus={event => event.currentTarget.select()}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
          onBlur={event => { composing.current = false; onRename(region, event.currentTarget.value); }}
          onKeyDown={event => {
            if (isImeComposing(event) || composing.current) { if (event.key === 'Enter') event.preventDefault(); return; }
            if (event.key === 'Escape') { event.preventDefault(); onRename(region, null); }
          }}/>
      </form> : <button type="button" className="ink-bookmark-open" draggable={!!onDragLink}
        onDragStart={onDragLink ? event => startDragLink(event, onDragLink, { page: region.pageId, region: region.id, title: region.title, embed: !event.altKey }) : undefined}
        onClick={() => onOpen(region)}>
        <InkIcon name="bookmark"/><span className="ink-bookmark-title">{region.title || '未命名书签'}</span>{pageNumber(region.pageId) > 0 && <small>第 {pageNumber(region.pageId)} 页</small>}
      </button>}
      <IconButton icon="more" label={`${region.title} 的操作`} className="ink-row-more" onClick={event => onMenu(region, event.currentTarget)}/>
      {onEditPractice && renaming !== region.id && <div className="ink-bookmark-practice">
        {region.practice && <span className="ink-backlink-badge">{maskLabels[region.practice.maskMode]} · {region.practice.concepts?.length ?? 0} 个知识点</span>}
        <button type="button" onClick={() => onEditPractice(region)}>{region.practice ? '调整重练' : '设为重练'}</button>
      </div>}
    </div>)}
  </div>;
}

export function BacklinkList({ entries, paged, onOpen, onNavigateTarget, onHover }: {
  entries: readonly BacklinkEntry[];
  paged: boolean;
  onOpen: (entry: BacklinkEntry, newTab: boolean) => void;
  onNavigateTarget?: (entry: BacklinkEntry) => void;
  onHover?: (event: React.MouseEvent<HTMLElement>, targetEl: HTMLElement, path: string) => void;
}) {
  if (!entries.length) {
    return <div className="ink-backlinks">
      <div className="ink-empty">
        <InkIcon name="link"/>
        <strong>还没有笔记引用这里</strong>
        <p>在 Markdown 笔记中输入 ![[笔记名]]，或把页面与书签拖过去即可建立双向关联。</p>
      </div>
    </div>;
  }
  return <div className="ink-backlinks" role="list" aria-label="反向链接">
    {entries.map((entry, index) => {
      const badge = entry.regionTitle ? `书签 · ${entry.regionTitle}` : entry.pageNumber && paged ? `第 ${entry.pageNumber} 页` : '';
      const hasTarget = !!(entry.page || entry.pageNumber || entry.regionId);
      return <div key={`${entry.sourcePath}:${entry.line ?? index}:${entry.regionId ?? entry.page ?? ''}`} className="ink-backlink-row" role="listitem">
        <button type="button" className="ink-backlink-open" title={entry.sourcePath}
          onClick={event => onOpen(entry, event.ctrlKey || event.metaKey)}
          onMouseEnter={onHover ? event => onHover(event, event.currentTarget, entry.sourcePath) : undefined}>
          <span className="ink-backlink-head">
            <strong className="ink-backlink-name">{entry.sourceName}</strong>
            {badge && <span className="ink-backlink-badge">{badge}</span>}
          </span>
          {entry.snippet && <small className="ink-backlink-snippet">{entry.snippet}</small>}
        </button>
        {hasTarget && onNavigateTarget && <IconButton icon="locate" label="定位到被引用处" className="ink-backlink-locate" onClick={() => onNavigateTarget(entry)}/>}
      </div>;
    })}
  </div>;
}

export function SearchPanel({ session, pdf, paged, onOpen, initial }: { session: Session; pdf?: PdfService; paged: boolean; onOpen: (hit: SearchHit) => void; initial?: string }) {
  const [query, setQuery] = useState(initial ?? ''), [hits, setHits] = useState<SearchHit[] | null>(null), [progress, setProgress] = useState(''), [active, setActive] = useState(-1);
  const task = useRef<AbortController>();
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    task.current?.abort();
    if (composing) return;
    if (!query.trim()) { setHits(null); setProgress(''); return; }
    setProgress('正在搜索…');
    const controller = new AbortController(); task.current = controller;
    const timer = window.setTimeout(() => void (async () => {
      await session.flush().catch(() => {});
      const found = await searchDocument(session, pdf, query, controller.signal, (done, total) => { if (!controller.signal.aborted) setProgress(total > 1 && done < total ? `正在查找 ${done + 1}/${total}` : '正在搜索…'); });
      if (!controller.signal.aborted) { setHits(found); setActive(-1); setProgress(''); }
    })().catch(error => { if (!controller.signal.aborted) setProgress((error as Error).message); }), 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query, composing]);
  const term = query.trim();
  return <div className="ink-search">
    <div className="ink-search-field"><InkIcon name="search"/><input type="search" value={query} placeholder={pdf ? '搜索 PDF 文字、文本框、书签' : '搜索文本框和书签'} aria-label="搜索" data-autofocus autoFocus
      onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
      onChange={event => { setQuery(event.target.value); setHits(null); }} onKeyDown={event => {
        if (isImeComposing(event) || composing) return;
        if (!hits?.length) return;
        if (event.key === 'Enter' || event.key === 'ArrowDown') { event.preventDefault(); const next = (active + 1) % hits.length; setActive(next); onOpen(hits[next]); }
        if (event.key === 'ArrowUp') { event.preventDefault(); const next = (active - 1 + hits.length) % hits.length; setActive(next); onOpen(hits[next]); }
      }}/></div>
    <div className="ink-search-status" role="status">{progress || (hits ? hits.length ? `${hits.length} 个结果` : '没有找到' : '')}</div>
    <div className="ink-search-results">{hits?.map((hit, i) => <button key={i} type="button" className="ink-search-hit" aria-current={i === active ? 'true' : undefined} onClick={() => { setActive(i); onOpen(hit); }}>
      <small>{paged ? `第 ${hit.pageIndex + 1} 页` : ''}{hit.kind === 'bookmark' ? ' · 书签' : hit.kind === 'text' ? ' · 文本框' : ''}</small>
      <span>{hit.snippet.slice(0, hit.at)}<mark>{hit.snippet.slice(hit.at, hit.at + term.length)}</mark>{hit.snippet.slice(hit.at + term.length)}</span>
    </button>)}</div>
    {!pdf && !hits && <p className="ink-empty-tip">手写内容暂不支持搜索。</p>}
  </div>;
}

const outlineCache = new WeakMap<PdfService, PdfOutlineItem[]>();

function countOutlineNodes(items: readonly PdfOutlineItem[]): number {
  let n = 0;
  for (const item of items) n += 1 + countOutlineNodes(item.items);
  return n;
}

function findActiveOutlineKey(items: readonly PdfOutlineItem[], currentPdfPage: number | undefined, prefix = '0'): string | null {
  if (!currentPdfPage) return null;
  let best: { key: string; page: number } | null = null;
  const walk = (nodes: readonly PdfOutlineItem[], path: string) => {
    nodes.forEach((node, idx) => {
      const key = `${path}.${idx}`;
      if (node.pdfPage !== null && node.pdfPage <= currentPdfPage) {
        if (!best || node.pdfPage >= best.page) best = { key, page: node.pdfPage };
      }
      if (node.items.length) walk(node.items, key);
    });
  };
  walk(items, prefix);
  return (best as { key: string; page: number } | null)?.key ?? null;
}

export function OutlineList({ pdf, pages, currentPdfPage, onSelect, onDragLink }: {
  pdf: PdfService; pages: readonly Page[]; currentPdfPage?: number; onSelect: (pageId: string, pdfPage?: number, pdfTop?: number | null, pdfLeft?: number | null) => void;
  onDragLink?: (target: DragLinkTarget) => string;
}) {
  const [items, setItems] = useState<PdfOutlineItem[] | null>(() => outlineCache.get(pdf) ?? null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  useEffect(() => {
    const cached = outlineCache.get(pdf);
    if (cached) { setItems(cached); return; }
    let active = true;
    setItems(null);
    void pdf.outline().then(list => {
      outlineCache.set(pdf, list);
      if (!active) return;
      setItems(list);
      if (countOutlineNodes(list) > 40) {
        const init: Record<string, boolean> = {};
        const collapseDeep = (nodes: readonly PdfOutlineItem[], path: string, depth: number) => {
          nodes.forEach((n, idx) => {
            const key = `${path}.${idx}`;
            if (depth >= 1 && n.items.length) init[key] = true;
            if (n.items.length) collapseDeep(n.items, key, depth + 1);
          });
        };
        collapseDeep(list, '0', 0);
        setCollapsed(init);
      }
    }).catch(() => { if (active) setItems([]); });
    return () => { active = false; };
  }, [pdf]);

  const pageByPdf = new Map<number, { page: Page; index: number }>();
  pages.forEach((p, index) => { if (p.pdfPage) pageByPdf.set(p.pdfPage, { page: p, index }); });
  const activeKey = items ? findActiveOutlineKey(items, currentPdfPage) : null;

  const renderNodes = (nodes: readonly PdfOutlineItem[], path: string, depth: number): React.ReactNode => nodes.map((node, idx) => {
    const key = `${path}.${idx}`;
    const hasChildren = node.items.length > 0;
    const isCollapsed = !!collapsed[key];
    const target = node.pdfPage !== null ? pageByPdf.get(node.pdfPage) : undefined;
    return <li key={key} className="ink-outline-node" role="treeitem" aria-expanded={hasChildren ? !isCollapsed : undefined} data-outline-key={key}>
      <div className={`ink-outline-row${key === activeKey ? ' is-active' : ''}`} style={{ paddingLeft: 4 + Math.min(depth, 5) * 14 }}>
        {hasChildren ? <button type="button" className="ink-outline-toggle" aria-expanded={!isCollapsed} aria-label={isCollapsed ? `展开 ${node.title}` : `收起 ${node.title}`}
          onClick={() => setCollapsed(prev => ({ ...prev, [key]: !prev[key] }))}><InkIcon name={isCollapsed ? 'right' : 'down'}/></button>
          : <span className="ink-outline-spacer" aria-hidden="true"/>}
        <button type="button" className="ink-outline-jump" disabled={!target} aria-current={key === activeKey ? 'location' : undefined}
          draggable={!!(onDragLink && target)}
          onDragStart={onDragLink && target ? event => startDragLink(event, onDragLink, { page: target.page.id, pageNumber: target.index + 1, title: node.title, embed: event.shiftKey }) : undefined}
          title={node.title} onClick={() => target && onSelect(target.page.id, node.pdfPage ?? undefined, node.pdfTop, node.pdfLeft)}>
          <span className="ink-outline-title">{node.title}</span>
          {target && <small>{target.index + 1}</small>}
        </button>
      </div>
      {hasChildren && !isCollapsed && <ul className="ink-outline-children" role="group">{renderNodes(node.items, key, depth + 1)}</ul>}
    </li>;
  });

  const onTreeKeyDown = (event: React.KeyboardEvent<HTMLUListElement>) => {
    if (isImeComposing(event)) return;
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const doc = event.currentTarget.ownerDocument;
    const jumps = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('.ink-outline-jump:not(:disabled)')];
    if (!jumps.length) return;
    const current = (doc.activeElement as HTMLElement | null)?.closest('.ink-outline-row')?.querySelector<HTMLButtonElement>('.ink-outline-jump');
    const index = current ? jumps.indexOf(current) : -1;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      const node = (doc.activeElement as HTMLElement | null)?.closest<HTMLLIElement>('[data-outline-key]');
      const key = node?.dataset.outlineKey;
      if (!key) return;
      const expanded = node.getAttribute('aria-expanded');
      if (event.key === 'ArrowRight' && expanded === 'false') { event.preventDefault(); setCollapsed(prev => ({ ...prev, [key]: false })); return; }
      if (event.key === 'ArrowLeft' && expanded === 'true') { event.preventDefault(); setCollapsed(prev => ({ ...prev, [key]: true })); return; }
      if (event.key === 'ArrowLeft') {
        const parentJump = node.parentElement?.closest<HTMLLIElement>('[data-outline-key]')?.querySelector<HTMLButtonElement>(':scope > .ink-outline-row > .ink-outline-jump:not(:disabled)');
        if (parentJump) { event.preventDefault(); parentJump.focus(); }
      }
      return;
    }
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? jumps.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + jumps.length) % jumps.length;
    jumps[next]?.focus();
  };

  if (items === null) return <div className="ink-empty"><span className="ink-spinner" aria-label="正在读取目录"/><p>正在读取 PDF 目录…</p></div>;
  if (!items.length) return <div className="ink-empty"><InkIcon name="outline"/><strong>没有内置目录</strong><p>这份 PDF 未包含大纲目录，可使用「书签」自行标记重点章节。</p></div>;
  return <ul className="ink-outline-list" role="tree" aria-label="PDF 目录" onKeyDown={onTreeKeyDown}>{renderNodes(items, '0', 0)}</ul>;
}

export function SidebarTabs({ tab, onTab, paged, hasOutline, backlinkCount, id }: { tab: SidebarTab; onTab: (tab: SidebarTab) => void; paged: boolean; hasOutline?: boolean; backlinkCount?: number; id: string }) {
  const tabs: [SidebarTab, string][] = [
    ...(paged ? [['pages', '页面'] as [SidebarTab, string]] : []),
    ...(hasOutline ? [['outline', '目录'] as [SidebarTab, string]] : []),
    ['bookmarks', '书签'],
    ['backlinks', backlinkCount ? `引用 ${backlinkCount}` : '引用'],
    ['search', '搜索'],
  ];
  return <div className="ink-tabs" role="tablist" aria-label="侧栏" onKeyDown={event => {
    if (isImeComposing(event)) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = tabs.findIndex(([id]) => id === tab);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    onTab(tabs[next][0]); event.currentTarget.querySelectorAll<HTMLButtonElement>('button')[next]?.focus();
  }}>{tabs.map(([value, label]) =>
    <button key={value} id={`${id}-${value}`} type="button" role="tab" tabIndex={tab === value ? 0 : -1} aria-selected={tab === value} aria-controls={`${id}-panel`} onClick={() => onTab(value)}>{label}</button>)}</div>;
}
