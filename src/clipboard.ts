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

export type ParsedClipboardContent =
  | { kind: 'ink'; payload: ClipboardPayload }
  | { kind: 'image'; blob: Blob }
  | { kind: 'text'; text: string }
  | { kind: 'empty' };

export type SystemClipboardResult = ParsedClipboardContent
  | { kind: 'unavailable'; hasStoredInk: boolean; reason: 'unsupported' | 'denied' | 'error' };

const normalizeText = (text: string) => text.replace(/\r\n?/g, '\n').trim();

export function resolveClipboardTransfer(
  data: Pick<DataTransfer, 'getData' | 'items' | 'types'> | null | undefined,
  stored: ClipboardPayload | null = readInkClipboard(),
): ParsedClipboardContent {
  const plainText = data?.getData('text/plain') ?? '';
  if (stored && plainText === stored.token) return { kind: 'ink', payload: stored };
  const items = data?.items ?? [];
  for (const item of items) {
    if (!item.type.startsWith('image/')) continue;
    const blob = item.getAsFile();
    if (blob) return { kind: 'image', blob };
  }
  const text = normalizeText(plainText);
  if (text) return { kind: 'text', text };
  if (!plainText && !items.length && !data?.types?.length && stored?.elements.length) return { kind: 'ink', payload: stored };
  return { kind: 'empty' };
}

const imageTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
function isDenied(error: unknown) {
  return !!error && typeof error === 'object' && 'name' in error && (error.name === 'NotAllowedError' || error.name === 'SecurityError');
}

export async function readSystemClipboard(
  clipboard: Partial<Clipboard> | undefined = typeof navigator === 'undefined' ? undefined : navigator.clipboard,
  stored: ClipboardPayload | null = readInkClipboard(),
): Promise<SystemClipboardResult> {
  const ink = stored?.elements.length ? stored : null;
  const unavailable = (reason: 'unsupported' | 'denied' | 'error'): SystemClipboardResult => ({ kind: 'unavailable', hasStoredInk: !!ink, reason });
  if (typeof clipboard?.read === 'function') {
    try {
      const items = await clipboard.read();
      if (!items.length) return ink ? { kind: 'ink', payload: ink } : { kind: 'empty' };
      let text = '';
      // A later item can carry the exact ink token. Check before loading any image.
      for (const item of items) {
        if (!item.types.includes('text/plain')) continue;
        const plainText = await (await item.getType('text/plain')).text();
        if (ink && plainText === ink.token) return { kind: 'ink', payload: ink };
        text ||= normalizeText(plainText);
      }
      for (const item of items) {
        const type = imageTypes.find(type => item.types.includes(type)) ?? item.types.find(type => type.startsWith('image/'));
        if (type) return { kind: 'image', blob: await item.getType(type) };
      }
      return text ? { kind: 'text', text } : { kind: 'empty' };
    } catch (error) {
      // Retrying a denial with readText can cause a second iOS paste prompt.
      if (isDenied(error)) return unavailable('denied');
      if (typeof clipboard.readText !== 'function') return unavailable('error');
    }
  }
  if (typeof clipboard?.readText !== 'function') return unavailable('unsupported');
  try {
    const plainText = await clipboard.readText();
    if (ink && plainText === ink.token) return { kind: 'ink', payload: ink };
    // An empty readText result can hide an image. Allow native paste instead.
    const text = normalizeText(plainText);
    return text ? { kind: 'text', text } : unavailable('unsupported');
  } catch (error) {
    return unavailable(isDenied(error) ? 'denied' : 'error');
  }
}
