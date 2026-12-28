import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearInkClipboard, copyInkClipboard, readSystemClipboard, resolveClipboardTransfer, type ClipboardPayload } from '../src/clipboard';
import type { Element } from '../src/model';

const ink: ClipboardPayload = {
  token: 'pageink:clipboard:test', sourceSessionId: 'a', files: {},
  elements: [{ id: 'a', type: 'rectangle' } as Element],
};
const image = new File(['image'], 'photo.png', { type: 'image/png' });
const multiline = '  a\r\nb\rc  ';
const normalized = { kind: 'text', text: 'a\nb\nc' };

function transfer(text = '', files: (File | null)[] = [], types: string[] = []) {
  return {
    getData: (type: string) => type === 'text/plain' ? text : '',
    items: files.map(file => ({ type: file?.type ?? 'image/png', getAsFile: () => file })) as unknown as DataTransferItemList,
    types,
  };
}

function item(data: Record<string, Blob | string>): ClipboardItem {
  return {
    types: Object.keys(data), presentationStyle: 'unspecified',
    async getType(type) {
      const value = data[type];
      return typeof value === 'string' ? new Blob([value], { type }) : value;
    },
  };
}

test('paste event prefers exact ink token, then first usable image, then normalized text', () => {
  assert.deepEqual(resolveClipboardTransfer(transfer(ink.token, [image]), ink), { kind: 'ink', payload: ink });
  const result = resolveClipboardTransfer(transfer(' ' + ink.token, [null, image, new File([], 'b.jpg', { type: 'image/jpeg' })]), ink);
  assert.ok(result.kind === 'image');
  assert.equal(result.blob, image);
  assert.deepEqual(resolveClipboardTransfer(transfer(multiline, [null]), ink), normalized);
  assert.deepEqual(resolveClipboardTransfer(transfer(ink.token), null), { kind: 'text', text: ink.token });
});

test('paste event only reuses stored ink when there is no evidence of external content', () => {
  for (const data of [null, undefined, transfer()]) {
    assert.deepEqual(resolveClipboardTransfer(data, ink), { kind: 'ink', payload: ink });
    assert.deepEqual(resolveClipboardTransfer(data, null), { kind: 'empty' });
  }
  for (const data of [transfer(' '), transfer('', [null]), transfer('', [], ['text/html'])]) {
    assert.deepEqual(resolveClipboardTransfer(data, ink), { kind: 'empty' });
  }
});

test('both routes default to the current ink clipboard and respect clearing it', async () => {
  const payload = copyInkClipboard(ink.elements, {});
  assert.ok(payload);
  try {
    assert.deepEqual(resolveClipboardTransfer(transfer(payload.token)), { kind: 'ink', payload });
    assert.deepEqual(await readSystemClipboard({ readText: async () => payload.token }), { kind: 'ink', payload });
  } finally {
    clearInkClipboard();
  }
  assert.deepEqual(resolveClipboardTransfer(null), { kind: 'empty' });
  assert.deepEqual(await readSystemClipboard({ read: async () => [] }), { kind: 'empty' });
});

test('system read scans all items for the ink token before choosing an image or text', async () => {
  const items = [item({ 'text/plain': multiline }), item({ 'image/png': image })];
  const read = async () => items;
  const result = await readSystemClipboard({ read }, ink);
  assert.ok(result.kind === 'image');
  assert.equal(result.blob, image);
  items.push(item({ 'text/plain': ink.token }));
  assert.deepEqual(await readSystemClipboard({ read }, ink), { kind: 'ink', payload: ink });
});

test('system images prefer PNG, JPEG, WebP, GIF, then other image formats within an item', async () => {
  const types = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp'];
  for (let i = 0; i < types.length; i++) {
    const formats = Object.fromEntries(types.slice(i).reverse().map(type => [type, new Blob([], { type })]));
    const result = await readSystemClipboard({ read: async () => [item(formats)] }, null);
    assert.ok(result.kind === 'image');
    assert.equal(result.blob, formats[types[i]]);
  }
});

test('system read and readText agree on token matching and normalization', async () => {
  for (const source of [
    (text: string) => ({ read: async () => [item({ 'text/plain': text })] }),
    (text: string) => ({ readText: async () => text }),
  ]) {
    assert.deepEqual(await readSystemClipboard(source(ink.token), ink), { kind: 'ink', payload: ink });
    assert.deepEqual(await readSystemClipboard(source(' ' + ink.token), ink), { kind: 'text', text: ink.token });
    assert.deepEqual(await readSystemClipboard(source(ink.token), { ...ink, elements: [] }), { kind: 'text', text: ink.token });
    assert.deepEqual(await readSystemClipboard(source(multiline), ink), normalized);
  }
});

test('system read only reuses unmatched ink when the item list is empty', async () => {
  assert.deepEqual(await readSystemClipboard({ read: async () => [] }, ink), { kind: 'ink', payload: ink });
  for (const external of [item({ 'text/html': '<b>a</b>' }), item({ 'text/plain': ' \r\n' })]) {
    assert.deepEqual(await readSystemClipboard({ read: async () => [external] }, ink), { kind: 'empty' });
  }
});

test('blank readText results leave native image paste available with or without stored ink', async () => {
  for (const stored of [ink, null]) {
    for (const text of ['', ' \r\n']) {
      const readText = async () => text;
      const expected = { kind: 'unavailable', reason: 'unsupported', hasStoredInk: !!stored };
      assert.deepEqual(await readSystemClipboard({ readText }, stored), expected);
      const read = async () => { throw new Error('read failed'); };
      assert.deepEqual(await readSystemClipboard({ read, readText }, stored), expected);
    }
  }
});

test('denied system access never retries or silently pastes stored ink', async () => {
  for (const name of ['NotAllowedError', 'SecurityError']) {
    const denied = async () => { throw new DOMException('Blocked', name); };
    let retries = 0;
    const result = await readSystemClipboard({ read: denied, readText: async () => { retries++; return ''; } }, ink);
    assert.deepEqual(result, { kind: 'unavailable', reason: 'denied', hasStoredInk: true });
    assert.equal(retries, 0);
    assert.deepEqual(await readSystemClipboard({ readText: denied }, null), { kind: 'unavailable', reason: 'denied', hasStoredInk: false });
  }
});

test('unsupported and failed reads report availability, retrying text only on ordinary failures', async () => {
  const failed = async () => { throw new Error('read failed'); };
  assert.deepEqual(await readSystemClipboard({}, ink), { kind: 'unavailable', reason: 'unsupported', hasStoredInk: true });
  assert.deepEqual(await readSystemClipboard({ read: failed, readText: async () => multiline }, ink), normalized);
  assert.deepEqual(await readSystemClipboard({ read: failed }, null), { kind: 'unavailable', reason: 'error', hasStoredInk: false });
  assert.deepEqual(await readSystemClipboard({ readText: failed }, ink), { kind: 'unavailable', reason: 'error', hasStoredInk: true });
});
