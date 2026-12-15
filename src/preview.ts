import { exportToSvg, getCommonBounds } from '@excalidraw/excalidraw';
import { Session } from './session';
import { Element, Page, Rect, pageRect } from './model';
import { isHighlighterElement } from './geometry';
import { isTapeElement, tapeIntersectsRect } from './tape';
import type { PracticeAttempt, PracticeMaskMode } from './review-model';
import { PdfService } from './pdf';
import { templateSpec, templateLines, templateDots } from './templates';

export interface PracticeRenderOptions {
  maskMode: PracticeMaskMode;
  cutoffY?: number;
  targetElementId?: string;
  revealed: boolean;
  nightPaper?: boolean;
  overlayElements?: readonly Element[];
  overlayBounds?: { width: number; height: number };
  overlayOpacity?: number;
}

export async function renderArea(session: Session, page: Page, area: Rect, scale: number, pdf?: PdfService, signal?: AbortSignal) {
  return renderBase(session, page, area, scale, pdf, signal);
}

async function renderBase(session: Session, page: Page, area: Rect, scale: number, pdf?: PdfService, signal?: AbortSignal, tapes?: Element[]) {
  signal?.throwIfAborted();
  const canvas = createEl('canvas'); canvas.width = Math.ceil(area.width * scale); canvas.height = Math.ceil(area.height * scale);
  const ctx = canvas.getContext('2d')!; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (page.pdfPage && !pdf) throw Error('PDF 原件不可用，不能生成缺少底稿的预览。');
  if (pdf && page.pdfPage) await pdf.render(page, canvas, scale, area, signal);
  if (!page.pdfPage) {
    ctx.strokeStyle = templateSpec(page.template).color; ctx.lineWidth = scale;
    for (const [x1,y1,x2,y2] of templateLines(page.template,pageRect(page),area)) { ctx.beginPath();ctx.moveTo((x1-area.x)*scale,(y1-area.y)*scale);ctx.lineTo((x2-area.x)*scale,(y2-area.y)*scale);ctx.stroke(); }
    ctx.fillStyle = templateSpec(page.template).color;
    for (const [x, y] of templateDots(page.template, pageRect(page), area)) { ctx.beginPath(); ctx.arc((x - area.x) * scale, (y - area.y) * scale, Math.max(.6, 1.15 * scale), 0, Math.PI * 2); ctx.fill(); }
  }
  const elements = (await session.read(page.id)).filter(e => {
    if (e.isDeleted) return false;
    if (tapes && isTapeElement(e)) {
      if (tapeIntersectsRect(e, area)) tapes.push(e);
      return false;
    }
    const [x, y, right, bottom] = getCommonBounds([e]);
    if (!(right > area.x && bottom > area.y && x < area.x + area.width && y < area.y + area.height)) return false;
    return true;
  });
  await session.loadFiles(elements); signal?.throwIfAborted();
  if (elements.length) {
    // Composite each highlighter stroke individually via `multiply` (matching live 2D canvas
    // per-stroke blending so crossing multi-color highlighters blend accurately) while batching
    // contiguous non-highlighter elements in exact z-order.
    const runs: { highlighter: boolean; items: Element[] }[] = [];
    for (const e of elements) {
      const highlighter = isHighlighterElement(e);
      const prev = runs[runs.length - 1];
      if (!highlighter && prev && !prev.highlighter) prev.items.push(e);
      else runs.push({ highlighter, items: [e] });
    }
    for (const run of runs) {
      await drawVectors(ctx, run.items, session.files, area, { x: 0, y: 0, width: canvas.width, height: canvas.height }, run.highlighter, signal);
    }
  }
  return canvas;
}

async function drawVectors(ctx: CanvasRenderingContext2D, elements: Element[], files: Session['files'], area: Rect,
  target: Rect, highlighter: boolean, signal?: AbortSignal) {
  const [x, y] = getCommonBounds(elements);
  const svg = await exportToSvg({ elements, files: { ...files }, appState: { exportBackground: false, exportWithDarkMode: false }, exportPadding: 0 });
  svg.setAttribute('viewBox', `${area.x - x} ${area.y - y} ${area.width} ${area.height}`);
  svg.setAttribute('width', String(target.width)); svg.setAttribute('height', String(target.height));
  const url = URL.createObjectURL(new Blob([svg.outerHTML], { type: 'image/svg+xml' }));
  try {
    const image = new Image(); image.src = url; await image.decode(); signal?.throwIfAborted();
    ctx.save();
    if (highlighter) ctx.globalCompositeOperation = 'multiply';
    ctx.drawImage(image, target.x, target.y, target.width, target.height);
    ctx.restore();
  } finally { URL.revokeObjectURL(url); }
}

async function drawAttempt(ctx: CanvasRenderingContext2D, elements: readonly Element[], size: { width: number; height: number },
  target: Rect & { angle?: number }, opacity: number, signal?: AbortSignal) {
  const live = elements.filter(e => !e.isDeleted && !isTapeElement(e));
  if (!live.length || !(size.width > 0 && size.height > 0 && target.width > 0 && target.height > 0)) return;
  const scale = Math.min(target.width / size.width, target.height / size.height);
  const width = size.width * scale, height = size.height * scale;
  const frame = { x: 0, y: 0, width: size.width, height: size.height };
  ctx.save();
  try {
    ctx.translate(target.x + target.width / 2, target.y + target.height / 2);
    if (target.angle) ctx.rotate(target.angle);
    ctx.globalAlpha = Math.min(1, Math.max(0, opacity));
    await drawVectors(ctx, live, {}, frame, { x: -width / 2, y: -height / 2, width, height }, false, signal);
  } finally { ctx.restore(); }
}

export async function renderPracticeArea(session: Session, page: Page, area: Rect, scale: number, options: PracticeRenderOptions,
  pdf?: PdfService, signal?: AbortSignal): Promise<HTMLCanvasElement> {
  const tapes: Element[] = [];
  const canvas = await renderBase(session, page, area, scale, pdf, signal, tapes);
  signal?.throwIfAborted();
  const ctx = canvas.getContext('2d')!;
  const { revealed, maskMode, targetElementId, overlayElements, overlayBounds } = options;
  let answer: Rect & { angle?: number } = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  ctx.fillStyle = '#e5ebf4';
  if (maskMode === 'cutoff') {
    const y = Math.max(0, Math.min(canvas.height, (options.cutoffY ?? 0) * scale));
    answer = { ...answer, y, height: canvas.height - y };
    if (!revealed) ctx.fillRect(0, y, canvas.width, answer.height);
    ctx.save();
    ctx.strokeStyle = revealed ? '#667da48c' : '#516a93';
    ctx.lineWidth = Math.max(1, scale * (revealed ? 1 : 1.5));
    if (revealed) ctx.setLineDash([5 * scale, 4 * scale]);
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
    ctx.restore();
  } else if (maskMode === 'full') {
    if (!revealed) ctx.fillRect(0, 0, canvas.width, canvas.height);
  } else {
    const target = targetElementId && tapes.find(e => e.id === targetElementId);
    if (target) {
      answer = { x: (target.x - area.x) * scale, y: (target.y - area.y) * scale,
        width: target.width * scale, height: target.height * scale, angle: target.angle };
    }
    if (!revealed) {
      // Missing targets must never expose a previously masked answer.
      if (!tapes.length || (targetElementId && !target)) ctx.fillRect(0, 0, canvas.width, canvas.height);
      for (const tape of tapes) {
        ctx.save();
        ctx.translate((tape.x - area.x + tape.width / 2) * scale, (tape.y - area.y + tape.height / 2) * scale);
        ctx.rotate(tape.angle);
        ctx.fillStyle = target && tape !== target ? '#dce3ed' : '#b7c8ea';
        ctx.fillRect(-tape.width * scale / 2, -tape.height * scale / 2, tape.width * scale, tape.height * scale);
        ctx.restore();
      }
    }
  }
  if (revealed && overlayElements?.length && overlayBounds) {
    await drawAttempt(ctx, overlayElements, overlayBounds, answer, options.overlayOpacity ?? .65, signal);
  }
  if (options.nightPaper) {
    ctx.save();
    ctx.filter = 'invert(0.9) hue-rotate(180deg)';
    ctx.drawImage(canvas, 0, 0);
    ctx.restore();
  }
  return canvas;
}

export async function renderAttemptPreview(attempt: PracticeAttempt, targetWidth: number, targetHeight: number): Promise<HTMLCanvasElement> {
  const canvas = createEl('canvas');
  canvas.width = Math.ceil(targetWidth); canvas.height = Math.ceil(targetHeight);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  await drawAttempt(ctx, attempt.elements, attempt, { x: 0, y: 0, width: canvas.width, height: canvas.height }, 1);
  return canvas;
}
