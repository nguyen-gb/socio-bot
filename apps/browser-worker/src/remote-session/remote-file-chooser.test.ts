import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { RemoteFileChooser } from './remote-file-chooser';
import { RemoteBrowser } from './remote-browser';

const file = { name: 'test.png', mimeType: 'image/png', buffer: Buffer.from('png') };
function fixture(multiple = true) {
  const page = Object.assign(new EventEmitter(), { isClosed: () => false });
  let active = 'tab';
  const events: any[] = [], calls: any[] = [];
  let valid = true;
  const element = { evaluate: async () => valid, dispose: async () => {} };
  const chooser = { page: () => page, element: () => element, isMultiple: () => multiple,
    setFiles: async (...args: unknown[]) => { calls.push(args); } };
  const files = new RemoteFileChooser(message => events.push(message), () => active);
  const cleanup = files.attach(page as never, 'tab');
  const open = () => { page.emit('filechooser', chooser); return events.at(-1).chooserId as string; };
  return { page, files, events, calls, open, cleanup, setActive: (tab: string) => { active = tab; }, detach: () => { valid = false; } };
}

test('files reach exactly the user-opened chooser once, without submitting', async () => {
  const f = fixture();
  try {
    const id = f.open();
    await f.files.apply(id, 'tab', [file]);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0], [[file], { timeout: 15_000 }]);
    await assert.rejects(f.files.apply(id, 'tab', [file]), /hết hiệu lực/);
  } finally { f.cleanup(); }
});

test('cancel, navigation, closed page, replacement and tab switch invalidate a chooser', async () => {
  for (const action of ['cancel', 'navigation', 'close', 'replacement', 'tab']) {
    const f = fixture();
    try {
      const id = f.open();
      if (action === 'cancel') f.files.clear(id);
      if (action === 'navigation') f.page.emit('framenavigated');
      if (action === 'close') f.page.emit('close');
      if (action === 'replacement') f.open();
      if (action === 'tab') f.setActive('other');
      await assert.rejects(f.files.apply(id, 'tab', [file]), /hết hiệu lực/);
      assert.equal(f.calls.length, 0);
    } finally { f.cleanup(); }
  }
});

test('reject multiple files in single chooser, detached elements and expired chooser', async () => {
  const f = fixture(false);
  try {
    const id = f.open();
    await assert.rejects(f.files.apply(id, 'tab', [file, file]), /Số ảnh/);
    f.detach();
    await assert.rejects(f.files.apply(id, 'tab', [file]), /không còn khả dụng/);
    (f.files as any).pending.expiresAt = Date.now() - 1;
    await assert.rejects(f.files.apply(id, 'tab', [file]), /hết hiệu lực/);
    assert.equal(f.calls.length, 0);
  } finally { f.cleanup(); }
});

test('background chooser ignored and listeners cleaned on dispose', () => {
  const f = fixture();
  f.setActive('other'); f.page.emit('filechooser', {});
  assert.equal(f.events.length, 0);
  f.cleanup();
  assert.equal(f.page.listenerCount('filechooser'), 0);
  assert.equal(f.page.listenerCount('framenavigated'), 0);
});

test('actual Patchright Chrome: remote startup, local file chooser and image input without submit', {
  skip: process.env.REMOTE_UPLOAD_BROWSER_TEST !== '1', timeout: 30_000,
}, async () => {
  const runtimeRequire = createRequire(require.resolve('@socio/browser-runtime'));
  const { chromium } = runtimeRequire('patchright');
  const chrome = await chromium.launch({ channel: 'chrome', headless: true });
  let remote: RemoteBrowser | undefined;
  try {
    const page = await chrome.newPage();
    await page.setContent('<form><input type="file" accept="image/*" multiple><button type="submit">Post</button></form>');
    await page.evaluate(() => { (window as any).submitted = false; document.querySelector('form')!.onsubmit = event => { event.preventDefault(); (window as any).submitted = true; }; });
    const messages: any[] = [];
    remote = new RemoteBrowser(page, message => messages.push(message), async () => {});
    await remote.start(page);
    const event = page.waitForEvent('filechooser');
    await page.locator('input').click();
    await event;
    const pending = messages.find(message => message.type === 'fileChooser');
    assert.ok(pending);
    await remote.files.apply(pending.chooserId, pending.tabId, [file]);
    assert.deepEqual(await page.locator('input').evaluate((input: HTMLInputElement) => Array.from(input.files ?? []).map(f => ({ name: f.name, size: f.size }))), [{ name: file.name, size: file.buffer.length }]);
    assert.equal(await page.evaluate(() => (window as any).submitted), false);
    await remote.dispose(); remote = undefined;
    assert.equal(page.listenerCount('filechooser'), 0);
  } finally { await remote?.dispose(); await chrome.close(); }
});
