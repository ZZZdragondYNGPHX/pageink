import type { BinaryFiles } from '@excalidraw/excalidraw/types';
import type { Element, MutableElement } from './model';
import { uid } from './model';
import { snapshotElement } from './element-snapshot';
import { stripReviewFromElements } from './review-model';

export interface ClipboardPayload {
  token: string;
  sourceSessionId: string;
  elements: Element[];
  files: BinaryFiles;
}

let stored: ClipboardPayload | null = null;

/** Copy selected elements (and any referenced binary image files) into PageInk's cross-document clipboard. */
export function copyInkClipboard(elements: readonly Element[], allFiles: BinaryFiles, sourceSessionId = ''): ClipboardPayload | null {
  const live = elements.filter(e => !e.isDeleted);
  if (!live.length) return null;
  const files: BinaryFiles = {};
  for (const e of live) {
    if (e.type === 'image' && e.fileId && allFiles[e.fileId]) {
      files[e.fileId] = { ...allFiles[e.fileId] };
    }
  }
  stored = {
    token: `pageink:clipboard:${uid()}`,
    sourceSessionId,
    elements: live.map(e => snapshotElement(e)),
    files,
  };
  return stored;
}

/**
 * Return elements safe to insert into `targetSessionId`.
 * All pastes detach review identity. Only cross-session paste strips document-private asset references
 * (paragraph snapshots, ink-card archives, paragraph anchors) so the target document stays self-contained and valid.
 */
export function prepareClipboardForSession(payload: ClipboardPayload, targetSessionId: string): Element[] {
  const elements = stripReviewFromElements(payload.elements);
  if (payload.sourceSessionId && payload.sourceSessionId === targetSessionId) return elements;
  return elements.map(e => {
    if (!e.customData || (!e.customData.pageinkText && !e.customData.pageinkCard && !e.customData.pageinkAnchor)) return e;
    const copy = structuredClone(e) as MutableElement;
    if (copy.customData) {
      const nextData = { ...copy.customData };
      delete nextData.pageinkText;
      delete nextData.pageinkCard;
      delete nextData.pageinkAnchor;
      copy.customData = Object.keys(nextData).length ? nextData : undefined;
    }
    return copy;
  });
}

export function readInkClipboard(): ClipboardPayload | null {
  return stored;
}

export function clearInkClipboard(): void {
  stored = null;
}
