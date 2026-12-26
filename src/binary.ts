import type { BinaryFileData } from '@excalidraw/excalidraw/types';

/** Decode only local data URLs; image acceptance never makes a network request. */
export function dataUrlBytes(value: string): ArrayBuffer {
  const comma = value.indexOf(',');
  if (!value.startsWith('data:') || comma < 0) throw Error('图片资源不是有效的本地数据。');
  const payload = value.slice(comma + 1);
  if (value.slice(0, comma).endsWith(';base64')) {
    const raw = atob(payload);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    return bytes.buffer;
  }
  const encoded = new TextEncoder().encode(payload), bytes: number[] = [];
  for (let i = 0; i < encoded.length; i++) {
    const hex = String.fromCharCode(encoded[i + 1], encoded[i + 2]);
    if (encoded[i] === 37 && /^[\da-f]{2}$/i.test(hex)) { bytes.push(parseInt(hex, 16)); i += 2; }
    else bytes.push(encoded[i]);
  }
  return Uint8Array.from(bytes).buffer;
}

export function normalizeImageMime(mimeType: string): string {
  const type = mimeType.trim().toLowerCase();
  return type === 'image/jpg' ? 'image/jpeg' : type;
}

export async function detectImageMime(blob: Blob): Promise<string> {
  const declared = normalizeImageMime(blob.type);
  if (declared && declared !== 'application/octet-stream') return declared;
  const bytes = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const header = String.fromCharCode(...bytes);
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a')) return 'image/gif';
  if (header.startsWith('RIFF') && header.slice(8, 12) === 'WEBP') return 'image/webp';
  if (header.startsWith('BM')) return 'image/bmp';
  if (header.slice(4, 8) === 'ftyp') {
    const brand = header.slice(8, 12);
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
  }
  const text = new TextDecoder().decode(bytes).trimStart();
  if (text.startsWith('<svg') || (text.startsWith('<?xml') && text.includes('<svg'))) return 'image/svg+xml';
  return 'image/png';
}

export function imageFile(id: string, dataURL: string, mimeType: string, created = Date.now()): BinaryFileData {
  mimeType = normalizeImageMime(mimeType);
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml', 'image/bmp', 'image/avif'].includes(mimeType)) throw Error('不支持的图片类型。');
  if (!dataURL.startsWith('data:') || dataURL.indexOf(',') < 0) throw Error('图片资源不是有效的本地数据。');
  return { id: id as BinaryFileData['id'], dataURL: dataURL as BinaryFileData['dataURL'], mimeType: mimeType as BinaryFileData['mimeType'], created };
}

export function readDataURL(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(Error('图片读取失败。'));
    reader.onerror = () => reject(reader.error ?? Error('图片读取失败。'));
    reader.onabort = () => reject(Error('图片读取被中断，请重试。'));
    reader.readAsDataURL(blob);
  });
}

export function loadImageDimensions(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const cleanup = () => { image.onload = null; image.onerror = null; };
    image.onload = () => {
      cleanup();
      const width = image.naturalWidth || image.width;
      const height = image.naturalHeight || image.height;
      if (width > 0 && height > 0) resolve({ width, height });
      else reject(Error('无法读取图片尺寸。'));
    };
    image.onerror = () => { cleanup(); reject(Error('图片解码失败。')); };
    image.src = src;
  });
}
