import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dataUrlBytes, detectImageMime, imageFile, loadImageDimensions, readDataURL } from '../src/binary';

test('local image decoding preserves base64, percent-encoded binary and UTF-8 without fetching', () => {
  const binary = new Uint8Array([0, 255, 128, 1]);
  assert.deepEqual(new Uint8Array(dataUrlBytes('data:image/png;base64,AP+AAQ==')), binary);
  assert.deepEqual(new Uint8Array(dataUrlBytes('data:image/png,%00%ff%80%01')), binary);
  const svg = '<svg>中文</svg>';
  assert.deepEqual(new Uint8Array(dataUrlBytes(`data:image/svg+xml,${encodeURIComponent(svg)}`)), new TextEncoder().encode(svg));
  assert.deepEqual(new Uint8Array(dataUrlBytes(`data:image/svg+xml,${svg}`)), new TextEncoder().encode(svg));
  assert.throws(() => dataUrlBytes('https://example.com/image.png'), /本地数据/);
});

test('image files keep their identity and timestamps while rejecting non-image MIME types', () => {
  const file = imageFile('image-id', 'data:image/png;base64,AP+AAQ==', 'image/png', 42);
  assert.equal(file.id, 'image-id'); assert.equal(file.created, 42);
  assert.equal(file.dataURL, 'data:image/png;base64,AP+AAQ==');
  assert.throws(() => imageFile('image-id', file.dataURL, 'text/plain'), /图片类型/);
});

test('base64 decoding preserves every byte across a multi-megabyte round trip', () => {
  const bytes = new Uint8Array(2 * 1024 * 1024 + 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i & 255;
  const encoded = Buffer.from(bytes.buffer).toString('base64');
  assert.deepEqual(new Uint8Array(dataUrlBytes(`data:image/jpeg;base64,${encoded}`)), bytes);
});

test('imageFile normalizes MIME types and checks the local URL without decoding its payload', () => {
  const url = 'data:image/jpeg;base64,invalid!';
  for (const type of ['image/jpg', ' IMAGE/JPG ', 'IMAGE/JPEG']) {
    const file = imageFile('photo', url, type);
    assert.equal(file.mimeType, 'image/jpeg');
    assert.equal(file.dataURL, url);
  }
  assert.throws(() => imageFile('photo', url, 'image/heic'), /不支持的图片类型/);
  for (const value of ['https://example.com/a,b', 'data:image/jpeg;base64']) {
    assert.throws(() => imageFile('photo', value, 'image/jpeg'), /图片资源不是有效的本地数据/);
  }
});

test('image MIME detection checks magic bytes for generic or blank types', async () => {
  for (const type of ['application/octet-stream', '   ']) {
    assert.equal(await detectImageMime(new Blob(['GIF89a'], { type })), 'image/gif');
  }
});

test('image MIME detection prefers declared types and recognizes untyped image headers', async () => {
  assert.equal(await detectImageMime(new Blob(['GIF89a'], { type: ' IMAGE/JPG ' })), 'image/jpeg');
  const samples: [BlobPart, string][] = [
    [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 'image/png'],
    [Uint8Array.of(255, 216, 255, 224), 'image/jpeg'],
    ['GIF87a', 'image/gif'],
    ['GIF89a', 'image/gif'],
    ['RIFF....WEBP', 'image/webp'],
    ['BM', 'image/bmp'],
    ['\uFEFF  <svg/>', 'image/svg+xml'],
    ['<?xml version="1.0"?>\n<svg/>', 'image/svg+xml'],
    ['unknown', 'image/png'],
  ];
  for (const [data, expected] of samples) assert.equal(await detectImageMime(new Blob([data])), expected);
  for (const brand of ['avif', 'avis', 'heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1']) {
    const blob = new Blob([`\0\0\0\x18ftyp${brand}`]);
    assert.equal(await detectImageMime(blob), brand.startsWith('av') ? 'image/avif' : 'image/heic', brand);
  }
});

test('readDataURL rejects when the file reader aborts', async t => {
  class AbortedReader {
    onabort?: () => void;
    readAsDataURL() { this.onabort?.(); }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'FileReader');
  Object.defineProperty(globalThis, 'FileReader', { value: AbortedReader, configurable: true });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'FileReader', previous); else Reflect.deleteProperty(globalThis, 'FileReader'); });
  await assert.rejects(readDataURL(new Blob()), /图片读取被中断，请重试。/);
});

test('loadImageDimensions handles synchronous events, dimension fallbacks and failures, then releases handlers', async t => {
  const images: TestImage[] = [];
  class TestImage {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    naturalWidth = 640;
    naturalHeight = 480;
    width = 320;
    height = 240;
    set src(value: string) {
      images.push(this);
      assert.ok(this.onload && this.onerror);
      if (value === 'broken') { this.onerror(); return; }
      if (value === 'fallback') this.naturalWidth = this.naturalHeight = 0;
      if (value === 'empty') this.naturalHeight = this.height = 0;
      this.onload();
    }
  }
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'Image');
  Object.defineProperty(globalThis, 'Image', { value: TestImage, configurable: true });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'Image', previous); else Reflect.deleteProperty(globalThis, 'Image'); });
  assert.deepEqual(await loadImageDimensions('photo'), { width: 640, height: 480 });
  assert.deepEqual(await loadImageDimensions('fallback'), { width: 320, height: 240 });
  await assert.rejects(loadImageDimensions('empty'), /无法读取图片尺寸。/);
  await assert.rejects(loadImageDimensions('broken'), /图片解码失败。/);
  for (const image of images) {
    assert.equal(image.onload, null);
    assert.equal(image.onerror, null);
  }
});
