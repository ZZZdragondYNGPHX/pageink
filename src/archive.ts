import { zip, unzip, strToU8, strFromU8 } from 'fflate';
import type { Session } from './session';
import { Manifest, Element, parseManifest, safePath, uid, digest, retargetInternalSources, toArrayBuffer } from './model';
import type { TextReference } from './mixed';
import { validateCards } from './cards';
import { FileIO, ensureDir, rollbackCreatedFiles } from './storage';
import { createPracticeIdRemap, validateInkReviewAnchor, validateReviewBackup, type ReviewBackupPayload } from './review-model';

export class InvalidReviewBackup extends Error {}

function archiveResources(m: Manifest) {
  const chunks = new Set(Object.values(m.chunks));
  const markdown = new Set(Object.values(m.assets).filter(a => a.mimeType === 'text/markdown').map(a => a.path));
  const paths = new Set([...chunks, ...Object.values(m.assets).map(a => a.path), ...(m.pdf ? [m.pdf.path] : [])]);
  for (const path of paths) safePath(path);
  // A snapshot must stay byte-for-byte intact, even if an archive aliases resource paths.
  for (const path of markdown) if (chunks.has(path) || path === m.pdf?.path) throw Error(`Markdown 快照不能同时用作数据块或 PDF：${path}`);
  return { paths, chunks, markdown };
}

function readChunk(bytes: Uint8Array, path: string, m: Manifest): Element[] {
  const elements = JSON.parse(strFromU8(bytes)) as Element[];
  if (!Array.isArray(elements)) throw Error(`打包数据块损坏：${path}`);
  for (const element of elements) {
    if (!element || typeof element !== 'object' || Array.isArray(element)) throw Error(`打包数据块损坏：${path}`);
    if (element.customData && Object.hasOwn(element.customData, 'inkReview')) {
      validateInkReviewAnchor(element.customData.inkReview);
    }
    if (!element.customData || !Object.hasOwn(element.customData, 'pageinkText')) continue;
    const ref = element.customData.pageinkText;
    if (element.type !== 'text' || !ref || typeof ref !== 'object' || Array.isArray(ref) || ref.version !== 1 ||
      typeof ref.path !== 'string' || typeof ref.blockId !== 'string' || !/^[A-Za-z0-9-]+$/.test(ref.blockId) ||
      typeof ref.snapshotAsset !== 'string' || !ref.snapshotAsset || !Number.isFinite(ref.width) || ref.width <= 0) {
      throw Error(`打包文字引用损坏：${path}（${element.id}）`);
    }
    safePath(ref.path);
    const asset = Object.hasOwn(m.assets, ref.snapshotAsset) ? m.assets[ref.snapshotAsset] : undefined;
    if (!asset) throw Error(`文字引用缺少快照资源：${ref.snapshotAsset}`);
    if (asset.mimeType !== 'text/markdown') throw Error(`文字快照 MIME 必须是 text/markdown：${ref.snapshotAsset}`);
  }
  validateCards(elements, m);
  return elements;
}

function restoreChunk(chunk: Element[], previousId: string, m: Manifest, editable: ReadonlyMap<string, string>, remap: (e: Element) => Element): Uint8Array {
  const elements = retargetInternalSources(chunk, previousId, m.id);
  return strToU8(JSON.stringify(elements.map(e => {
    const element = remap(e);
    const ref: TextReference | undefined = element.customData?.pageinkText;
    if (!ref) return element;
    return { ...element, customData: { ...element.customData, pageinkText: {
      ...ref, path: editable.get(m.assets[ref.snapshotAsset].path)!,
    } } };
  })));
}

export async function pack(session: Session, onProgress: (current: number, total: number) => void = () => {}, signal?: AbortSignal,
  options?: { reviewBackup?: ReviewBackupPayload }): Promise<Uint8Array> {
  signal?.throwIfAborted();
  await session.flush();
  const m = structuredClone(session.manifest), files: Record<string, Uint8Array> = {};
  const { paths, chunks } = archiveResources(m);
  const mapping = new Map<string, string>(); let i = 0;
  for (const path of paths) {
    signal?.throwIfAborted();
    const target = `resources/${String(i++).padStart(6, '0')}`;
    mapping.set(path, target); files[target] = new Uint8Array(await session.store.io.readBinary(path));
    if (chunks.has(path)) readChunk(files[target], path, m);
    if (path === m.pdf?.path && await digest(toArrayBuffer(files[target])) !== m.pdf.sha256) throw Error('源 PDF 内容已变化，未生成身份不一致的完整打包。请先重新关联同一原件。');
    onProgress(i, paths.size);
  }
  m.chunks = Object.fromEntries(Object.entries(m.chunks).map(([key, path]) => [key, mapping.get(path)!]));
  for (const asset of Object.values(m.assets)) asset.path = mapping.get(asset.path)!;
  if (m.pdf) m.pdf.path = mapping.get(m.pdf.path)!;
  files['document.json'] = strToU8(JSON.stringify(m));
  if (options?.reviewBackup) {
    const backup = validateReviewBackup(options.reviewBackup);
    if (backup.events.length || backup.attempts.length) files['review.json'] = strToU8(JSON.stringify(backup));
  }
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const terminate = zip(files, { level: 6 }, (err, data) => { signal?.removeEventListener('abort', abort); err ? reject(err) : resolve(data); });
    const abort = () => { terminate(); reject(new DOMException('打包已取消', 'AbortError')); };
    signal?.addEventListener('abort', abort, { once: true });
  });
}
export async function unpack(io: FileIO, bytes: Uint8Array, entryPath: string, onProgress: (current: number, total: number) => void = () => {}, signal?: AbortSignal,
  options?: {
    skipReviewBackup?: boolean;
    onReviewBackup?: (backup: ReviewBackupPayload, idRemap: ReadonlyMap<string, string>, writtenPaths: string[]) => Promise<void | number>;
  }): Promise<Manifest> {
  signal?.throwIfAborted();
  safePath(entryPath);
  if (await io.exists(entryPath)) throw Error('恢复目标已存在；请使用新文件名。');
  const onReviewBackup = options?.skipReviewBackup ? undefined : options?.onReviewBackup;
  let hasReview = false;
  const extract = (skipReview: boolean) => new Promise<Record<string, Uint8Array>>((resolve, reject) => {
    signal?.throwIfAborted();
    let expanded = 0;
    const terminate = unzip(bytes, { filter: file => {
      safePath(file.name);
      if (file.name === 'review.json' && skipReview) return false;
      expanded += file.originalSize;
      if (expanded > 2_000_000_000) throw Error('打包解压超过 2 GB 内存保护预算；未恢复或省略任何资源。');
      if (file.name === 'review.json') hasReview = true;
      return true;
    } }, (err, data) => { signal?.removeEventListener('abort', abort); err ? reject(err) : resolve(data); });
    const abort = () => { terminate(); reject(new DOMException('恢复已取消', 'AbortError')); };
    signal?.addEventListener('abort', abort, { once: true });
  });
  let files: Record<string, Uint8Array>;
  try { files = await extract(!!options?.skipReviewBackup); }
  catch (error) {
    signal?.throwIfAborted();
    if (!hasReview || options?.skipReviewBackup) throw error;
    // Offer recovery only if every other stream inflates with the same safeguards.
    try { await extract(true); }
    catch { signal?.throwIfAborted(); throw error; }
    signal?.throwIfAborted();
    throw new InvalidReviewBackup('备份中的重练历史压缩数据损坏，可仅恢复正文。');
  }
  signal?.throwIfAborted();
  for (const path of Object.keys(files)) safePath(path);
  if (!files['document.json']) throw Error('打包缺少 document.json。');
  const m = parseManifest(strFromU8(files['document.json']));
  const previousId = m.id;
  const { paths, chunks, markdown } = archiveResources(m);
  m.id = uid(); m.revision = uid(); m.parent = null; m.resourceDir = `Drawing Resources/${m.id}`;
  for (const path of paths) if (!Object.hasOwn(files,path) || !(files[path] instanceof Uint8Array)) throw Error(`打包缺少资源：${path}`);
  const remap = createPracticeIdRemap();
  m.regions = m.regions.map(remap.region);
  if (m.pdf && await digest(toArrayBuffer(files[m.pdf.path])) !== m.pdf.sha256) throw Error('打包中的 PDF 与记录的原件身份不一致。');
  if (await io.exists(m.resourceDir)) throw Error('恢复资源目录已存在；请重试以使用新目录。');
  signal?.throwIfAborted();
  const mapping = new Map<string, string>(), editable = new Map<string, string>(), written: string[] = []; let index = 0;
  // Chunks precede assets in the archive, so resolve every destination before rewriting references.
  for (const path of paths) {
    const base = `${m.resourceDir}/restored/${mapping.size}`;
    mapping.set(path, `${base}${path === m.pdf?.path ? '.pdf' : '.bin'}`);
    // Native Markdown editing must never mutate the snapshot used by the saved projection.
    if (markdown.has(path)) editable.set(path, `${base}.md`);
  }
  for (const path of chunks) {
    files[path] = restoreChunk(readChunk(files[path], path, m), previousId, m, editable, remap.element);
  }
  let backup: ReviewBackupPayload | undefined;
  if (files['review.json'] && onReviewBackup) {
    try {
      backup = validateReviewBackup(JSON.parse(strFromU8(files['review.json'])));
      if (backup.events.some(event => !remap.ids.has(event.reviewId))) throw Error('重练记录与笔记中的题目不匹配。');
    } catch (error) {
      const reason = error instanceof SyntaxError ? '文件内容不是有效的 JSON。' : (error as Error).message;
      throw new InvalidReviewBackup(`重练备份 review.json 损坏或不一致，可仅恢复正文。${reason}`);
    }
  }
  await ensureDir(io, `${m.resourceDir}/restored`);
  try { for (const path of paths) {
    const data = files[path];
    const targets = [mapping.get(path)!];
    if (editable.has(path)) targets.push(editable.get(path)!);
    for (const target of targets) {
      signal?.throwIfAborted();
      if (await io.exists(target)) throw Error(`恢复资源已存在：${target}`);
      written.push(target); // Include either partially written copy if the adapter throws.
      await io.writeBinary(target, toArrayBuffer(data));
    }
    onProgress(++index, paths.size);
  }
  signal?.throwIfAborted();
  m.chunks = Object.fromEntries(Object.entries(m.chunks).map(([key, path]) => [key, mapping.get(path)!]));
  for (const asset of Object.values(m.assets)) asset.path = mapping.get(asset.path)!;
  if (m.pdf) m.pdf.path = mapping.get(m.pdf.path)!;
  if (await io.exists(entryPath)) throw Error('恢复期间目标文件已出现；请使用新文件名。');
  signal?.throwIfAborted();
  written.push(entryPath);
  await io.write(entryPath, JSON.stringify(m, null, 2));
  signal?.throwIfAborted();
  if (backup && onReviewBackup) await onReviewBackup(backup, remap.ids, written);
  signal?.throwIfAborted();
  return m;
  } catch (error) {
    return rollbackCreatedFiles(io, written, error);
  }
}
