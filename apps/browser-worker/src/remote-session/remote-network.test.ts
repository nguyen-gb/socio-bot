import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { RemoteNetwork } from './remote-network';
import { RemoteBrowser } from './remote-browser';

function fixture() {
  const calls: Array<[string, any]> = [], messages: any[] = [];
  const cdp = Object.assign(new EventEmitter(), {
    send: async (method: string, args?: any) => { calls.push([method, args]); return { body: '{"ok":true}', base64Encoded: false }; },
    detach: async () => { calls.push(['detach', {}]); },
  });
  const network = new RemoteNetwork(cdp as never, 'tab', message => messages.push(message));
  const request = (id = 'r', extra: any = {}) => cdp.emit('Network.requestWillBeSent', { requestId: id, timestamp: 1, type: 'Fetch', request: { url: 'https://example.test/api', method: 'POST', headers: { 'Content-Type': 'application/json' }, hasPostData: true, postData: '{"hello":1}' }, ...extra });
  const response = (id = 'r', extra: any = {}) => cdp.emit('Network.responseReceived', { requestId: id, response: { status: 200, mimeType: 'application/json', headers: { 'Content-Type': 'application/json' }, ...extra } });
  const finish = (id = 'r') => cdp.emit('Network.loadingFinished', { requestId: id, timestamp: 1.2, encodedDataLength: 42 });
  const rows = () => { network.state(); return messages.at(-1).entries; };
  return { cdp, calls, messages, network, request, response, finish, rows };
}

test('network observes only, batches summaries and retrieves bounded details on demand', async () => {
  const f = fixture();
  try {
    await f.network.start(); f.request(); f.response(); f.finish();
    assert.deepEqual(f.calls.map(call => call[0]), ['Network.enable']);
    const [row] = f.rows();
    assert.equal(row.status, 200); assert.equal(Math.round(row.duration), 200);
    assert.equal(row.requestHeaders, undefined); assert.equal(row.postData, undefined);
    await f.network.detail(row.id);
    assert.equal(f.messages.at(-1).body, '{"ok":true}');
    assert.equal(f.messages.at(-1).postData, '{"hello":1}');
    assert.equal(f.messages.at(-1).tabId, 'tab');
  } finally { await f.network.dispose(); }
});

test('redirect hops, failed requests and record eviction do not mix response bodies', async () => {
  const f = fixture();
  try {
    await f.network.start(); f.request();
    f.request('r', { timestamp: 1.1, redirectResponse: { status: 302, mimeType: 'text/html', headers: { location: '/next' } } });
    const [redirect, next] = f.rows();
    assert.notEqual(redirect.id, next.id); assert.equal(redirect.status, 302);
    await f.network.detail(redirect.id); assert.match(f.messages.at(-1).bodyNotice, /chuyển hướng/);
    f.cdp.emit('Network.loadingFailed', { requestId: 'r', timestamp: 2, errorText: 'net::ERR_FAILED' });
    assert.equal(f.rows()[1].error, 'net::ERR_FAILED');
    for (let i = 0; i < 200; i++) f.request(String(i));
    assert.equal(f.rows().length, 150);
    await f.network.detail(next.id); assert.match(f.messages.at(-1).error, /không thuộc/);
    assert.equal(f.calls.filter(call => call[0] === 'Network.getResponseBody').length, 0);
  } finally { await f.network.dispose(); }
});

test('binary/large responses are not downloaded; stale and foreign IDs cannot read bodies', async () => {
  const f = fixture();
  try {
    await f.network.start();
    f.request('image'); f.response('image', { mimeType: 'image/png' }); f.finish('image');
    await f.network.detail(f.rows()[0].id); assert.match(f.messages.at(-1).bodyNotice, /nhị phân/);
    f.request('large'); f.response('large'); f.cdp.emit('Network.dataReceived', { requestId: 'large', dataLength: 600_000 }); f.finish('large');
    await f.network.detail(f.rows()[1].id); assert.match(f.messages.at(-1).bodyNotice, /512 KB/);
    await f.network.detail('not-owned'); assert.match(f.messages.at(-1).error, /không thuộc/);
    const stale = f.rows()[0].id; f.network.clear(); await f.network.detail(stale);
    assert.equal(f.calls.filter(call => call[0] === 'Network.getResponseBody').length, 0);
    assert.equal(f.rows().length, 0);
  } finally { await f.network.dispose(); }
  assert.equal(f.cdp.eventNames().length, 0);
  const count = f.messages.length; f.request(); assert.equal(f.messages.length, count);
});

test('body reads cannot block disposal or leak after close; parallel reads are bounded', async () => {
  const f = fixture();
  let resolve!: (value: any) => void;
  try {
    await f.network.start(); f.request(); f.response(); f.finish();
    const id = f.rows()[0].id;
    f.cdp.send = () => new Promise(done => { resolve = done; });
    const pending = f.network.detail(id);
    await f.network.detail(id); assert.match(f.messages.at(-1).error, /Đang đọc/);
    await f.network.dispose(); const count = f.messages.length;
    resolve({ body: 'secret', base64Encoded: false }); await pending;
    assert.equal(f.messages.length, count);
  } finally { await f.network.dispose(); }
});

test('Chrome fixture captures actual fetch, payload, 404 and redirect; tab switch stops recording', {
  skip: process.env.REMOTE_NETWORK_BROWSER_TEST !== '1', timeout: 30_000,
}, async () => {
  const server = createServer((request, response) => {
    if (request.url === '/redirect') { response.writeHead(302, { location: '/api' }); response.end(); return; }
    if (request.url === '/') { response.setHeader('content-type', 'text/html'); response.end('<html><body>Network fixture</body></html>'); return; }
    response.writeHead(request.url === '/missing' ? 404 : 200, { 'content-type': 'application/json', 'x-network-fixture': 'yes' });
    request.resume(); response.end('{"fixture":true}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const runtimeRequire = createRequire(require.resolve('@socio/browser-runtime'));
  const chrome = await runtimeRequire('patchright').chromium.launch({ channel: 'chrome', headless: true });
  let remote: RemoteBrowser | undefined;
  try {
    const context = await chrome.newContext();
    const page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    const messages: any[] = [];
    remote = new RemoteBrowser(page, message => messages.push(message), async () => {});
    await remote.start(page);
    await remote.command({ type: 'network', action: 'start' });
    await page.evaluate(async () => {
      await fetch('/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"test":1}' });
      await fetch('/missing'); await fetch('/redirect');
    });
    let rows: any[] = [];
    for (let i = 0; i < 80; i++) {
      await remote.command({ type: 'network', action: 'state' });
      rows = messages.filter(message => message.type === 'networkState').at(-1)?.entries ?? [];
      if (rows.filter(row => row.ended).length >= 4) break;
      await delay(25);
    }
    assert.ok(rows.some(row => row.status === 404)); assert.ok(rows.some(row => row.status === 302));
    const post = rows.find(row => row.method === 'POST'); assert.ok(post);
    await remote.command({ type: 'networkDetail', requestId: post.id });
    for (let i = 0; i < 80 && !messages.some(message => message.type === 'networkDetail'); i++) await delay(25);
    const detail = messages.find(message => message.type === 'networkDetail');
    assert.equal(detail.body, '{"fixture":true}'); assert.equal(detail.postData, '{"test":1}');
    assert.equal(detail.responseHeaders['x-network-fixture'], 'yes');
    await remote.command({ type: 'newTab' });
    assert.equal(messages.filter(message => message.type === 'networkState').at(-1).recording, false);
    const count = messages.filter(message => message.type === 'networkState').length;
    await page.evaluate(async () => { await fetch('/api'); });
    await delay(600);
    assert.equal(messages.filter(message => message.type === 'networkState').length, count);
  } finally {
    await remote?.dispose(); await chrome.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
