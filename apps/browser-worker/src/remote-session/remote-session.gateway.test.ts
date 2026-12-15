import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { signRemoteSessionToken } from '@socio/remote-session-auth';
import { RemoteSessionGateway } from './remote-session.gateway';
import { LatestFrame } from './latest-frame';
import { RemoteBrowser } from './remote-browser';

test('a slow receiver gets the newest pending frame and still gets the final static frame', async () => {
  const delivered: string[] = [];
  let finish!: () => void;
  const writer = new LatestFrame(frame => {
    delivered.push(frame);
    return new Promise<void>(resolve => { finish = resolve; });
  });
  writer.offer('first');
  for (let index = 0; index < 100; index++) writer.offer(`frame-${index}`);
  assert.deepEqual(delivered, ['first']);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(delivered, ['first', 'frame-99']);
  writer.offer('old-tab-pending');
  writer.clear();
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(delivered.length, 2);
  writer.close();
  writer.offer('closed');
  assert.equal(delivered.length, 2);
});

test('slow title polling does not block remote input; interactive navigation uses no campaign waits', async () => {
  let finishTitle!: (title: string) => void;
  const title = new Promise<string>(resolve => { finishTitle = resolve; });
  const calls: string[] = [];
  const page = { context: () => ({}), isClosed: () => false, url: () => 'https://fixture.test/', title: () => title };
  const browser = new RemoteBrowser(page as never, () => {}, async () => {});
  browser.pages.set('tab', page as never);
  browser.activeId = 'tab';
  browser.cdp = { send: async (method: string) => {
    calls.push(method);
    return method === 'Page.getNavigationHistory' ? { currentIndex: 1, entries: [{ id: 10 }, { id: 11 }] } : {};
  } } as never;
  const status = browser.state();
  try {
    await browser.run(() => browser.command({ type: 'browserState' }));
    await browser.run(() => browser.command({ type: 'navigate', url: 'https://fixture.test/next' }));
    await browser.run(() => browser.command({ type: 'navigation', action: 'reload' }));
    await browser.run(() => browser.command({ type: 'navigation', action: 'back' }));
    assert.deepEqual(calls, ['Page.navigate', 'Page.reload', 'Page.getNavigationHistory', 'Page.navigateToHistoryEntry']);
  } finally { finishTitle('fixture'); await status; }
});

test('consecutive queued moves collapse without crossing a mouse-up or tab boundary', async () => {
  const gateway = new RemoteSessionGateway(relayConfig(39128) as never);
  const events: any[] = [];
  let unblock!: () => void;
  let tail = new Promise<void>(resolve => { unblock = resolve; });
  const registered = { clients: new Set(), browser: {
    activeId: 'tab', cdp: { send: async (_: string, params: unknown) => { events.push(params); } },
    command: async () => false,
    run: (work: () => Promise<void>) => { tail = tail.then(work); return tail; },
  } };
  const send = (action: string, x: number, targetTabId = 'tab') => (gateway as any).dispatchSession(registered, JSON.stringify({ type: 'mouse', action, x, y: 0.5, targetTabId }));
  const jobs = [send('down', 0), send('move', 0.1), send('move', 0.2), send('move', 0.3), send('up', 0.4), send('move', 0.5), send('move', 0.6, 'stale-tab')];
  unblock();
  await Promise.all(jobs);
  assert.deepEqual(events.map(event => [event.type, event.x]), [
    ['mousePressed', 0], ['mouseMoved', 384], ['mouseReleased', 512], ['mouseMoved', 640],
  ]);
});

test('remote input preserves drag order, bounds edge coordinates and safely releases a held button', async () => {
  const gateway = new RemoteSessionGateway(relayConfig(39128) as never);
  const calls: Array<{ method: string; params: any }> = [];
  const cdp = { send: async (method: string, params: any) => { await new Promise(resolve => setTimeout(resolve, 2)); calls.push({ method, params }); } };
  const queue = (command: object) => (gateway as any).queueCommand(cdp, JSON.stringify(command));
  await Promise.all([
    queue({ type: 'mouse', action: 'down', x: 1, y: 1, button: 'right', clickCount: 2, ctrl: true }),
    queue({ type: 'mouse', action: 'move', x: 0.5, y: 0.5, button: 'right', clickCount: 2, ctrl: true }),
    queue({ type: 'release' }),
    queue({ type: 'release' }),
    queue({ type: 'wheel', x: 0.25, y: 0.5, deltaX: 20, deltaY: -120 }),
    queue({ type: 'text', text: 'nội dung clipboard' }),
    queue({ type: 'key', key: 'PageDown' }),
    queue({ type: 'key', key: 'z', ctrl: true, shift: true }),
    queue({ type: 'mouse', action: 'move', x: -1, y: 0 }),
  ]);
  assert.deepEqual(calls.map(call => call.params.type), ['mousePressed', 'mouseMoved', 'mouseReleased', 'mouseWheel', undefined, 'rawKeyDown', 'keyUp', 'rawKeyDown', 'keyUp']);
  assert.deepEqual(calls.slice(0, 3).map(call => call.params.buttons), [2, 2, 0]);
  assert.deepEqual(calls.slice(0, 3).map(call => call.params.button), ['right', 'right', 'right']);
  assert.equal(calls[0]!.params.clickCount, 2);
  assert.equal(calls[0]!.params.modifiers, 2);
  assert.equal(calls[0]!.params.x, 1279); assert.equal(calls[0]!.params.y, 719);
  assert.equal(calls[3]!.params.x, 320); assert.equal(calls[3]!.params.deltaY, -120);
  assert.equal(calls[4]!.method, 'Input.insertText'); assert.equal(calls[4]!.params.text, 'nội dung clipboard');
  assert.equal(calls[5]!.params.windowsVirtualKeyCode, 34);
  assert.equal(calls[7]!.params.code, 'KeyZ');
  assert.equal(calls[7]!.params.windowsVirtualKeyCode, 90);
  assert.equal(calls[7]!.params.modifiers, 10);
});

test('remote session gateway exposes health and rejects unsigned sockets', async () => {
  const port = 39123;
  const config = {
    get(key: string) {
      if (key === 'remoteSessionPort') return port;
      if (key === 'remoteSessionSecret') return 'remote-session-test-secret-at-least-32-characters';
      if (key === 'redisUrl') return 'redis://127.0.0.1:1';
      if (key === 'remoteSessionRedisRelay') return false;
      throw new Error(`Unexpected config key ${key}`);
    },
  };
  const gateway = new RemoteSessionGateway(config as never);
  await gateway.start();
  try {
    const health = await fetch(`http://127.0.0.1:${port.toString()}/health`);
    assert.equal(health.status, 200);

    const closeCode = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(
        `ws://127.0.0.1:${port.toString()}/sessions/00000000-0000-4000-8000-000000000001`,
      );
      socket.once('close', resolve);
      socket.once('error', reject);
    });
    assert.equal(closeCode, 1008);
  } finally {
    await gateway.onModuleDestroy();
  }
});

test('remote session relay moves commands and frames across worker gateways', async () => {
  const sessionId = '00000000-0000-4000-8000-000000000099';
  const owner = new RemoteSessionGateway(relayConfig(39124) as never);
  const edge = new RemoteSessionGateway(relayConfig(39125) as never);
  const handlers = new Map<string, (event: never) => void>();
  let commandResolve!: () => void;
  const commandReceived = new Promise<void>((resolve) => {
    commandResolve = resolve;
  });
  let reverseTabResolve!: () => void;
  const reverseTabReceived = new Promise<void>((resolve) => {
    reverseTabResolve = resolve;
  });
  const cdp = {
    on(event: string, handler: (event: never) => void) {
      handlers.set(event, handler);
    },
    async send(method: string, params?: { text?: string; key?: string; modifiers?: number }) {
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [] };
      if (method === 'Input.insertText' && params?.text === 'relay-test') {
        commandResolve();
      }
      if (
        method === 'Input.dispatchKeyEvent' &&
        params?.key === 'Tab' &&
        params.modifiers === 8
      ) {
        reverseTabResolve();
      }
      return {};
    },
    async detach() {},
  };
  const page = { context: () => ({ newCDPSession: async () => cdp, pages: () => [page], on: () => {}, off: () => {} }), on: () => {}, off: () => {}, url: () => 'about:blank', title: async () => 'Fixture', isClosed: () => false, setViewportSize: async () => {}, bringToFront: async () => {}, evaluate: async () => ({ width: 1280, height: 720 }) };
  await owner.start();
  await edge.start();
  await owner.register(sessionId, page as never);
  const signed = signRemoteSessionToken(
    sessionId,
    'remote-session-test-secret-at-least-32-characters',
    60,
  );
  const socket = new WebSocket(
    `ws://127.0.0.1:39125/sessions/${sessionId}`,
    `socio-remote.${signed.token}`,
  );
  try {
    const frameReceived = new Promise<void>((resolve) => {
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString()) as { type?: string };
        if (message.type === 'ready') {
          socket.send(JSON.stringify({ type: 'text', text: 'relay-test' }));
          socket.send(JSON.stringify({ type: 'key', key: 'Tab', shift: true }));
          setTimeout(() => {
            handlers.get('Page.screencastFrame')?.({
              sessionId: 1,
              data: 'frame-data',
            } as never);
          }, 25);
        }
        if (message.type === 'frame') resolve();
      });
    });
    await Promise.all([commandReceived, reverseTabReceived, frameReceived]);
  } finally {
    socket.close();
    await owner.unregister(sessionId);
    await Promise.all([owner.onModuleDestroy(), edge.onModuleDestroy()]);
  }
});

test('RemoteBrowser preserves the configured viewport and reads layout metrics via CDP', async () => {
  const emitted: Array<{ type: string; [key: string]: unknown }> = [];
  const handlers = new Map<string, (event: never) => void>();
  let setViewportCalled = false;
  let evaluateCalled = false;
  const cdp = {
    on(event: string, handler: (event: never) => void) { handlers.set(event, handler); },
    async send(method: string) {
      if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 1536, clientHeight: 864 } };
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [] };
      return {};
    },
    async detach() {},
  };
  const page = {
    context: () => ({ newCDPSession: async () => cdp, pages: () => [page], on: () => {}, off: () => {} }),
    on: () => {},
    off: () => {},
    url: () => 'https://example.test/',
    title: async () => 'Example',
    isClosed: () => false,
    viewportSize: () => ({ width: 1536, height: 864 }),
    setViewportSize: async () => { setViewportCalled = true; },
    bringToFront: async () => {},
    evaluate: async () => { evaluateCalled = true; return { width: 1280, height: 720 }; },
  };
  const browser = new RemoteBrowser(page as never, (msg) => emitted.push(msg), async () => {});
  await browser.start(page as never);
  try {
    handlers.get('Page.screencastFrame')?.({ sessionId: 1, data: 'abc' } as never);
    const frame = emitted.find((msg) => msg.type === 'frame');
    assert.equal(setViewportCalled, false);
    assert.equal(evaluateCalled, false);
    assert.equal(frame?.inputWidth, 1536);
    assert.equal(frame?.inputHeight, 864);
  } finally {
    await browser.dispose();
  }
});

test('consecutive queued wheel events collapse and clamp without crossing a mouse-down or tab boundary', async () => {
  const gateway = new RemoteSessionGateway(relayConfig(39129) as never);
  const events: any[] = [];
  let unblock!: () => void;
  let tail = new Promise<void>(resolve => { unblock = resolve; });
  const registered = {
    clients: new Set(),
    browser: {
      activeId: 'tab',
      cdp: { send: async (_: string, params: unknown) => { events.push(params); } },
      command: async () => false,
      run: (work: () => Promise<void>) => { tail = tail.then(work); return tail; },
    },
  };
  const sendWheel = (x: number, deltaY: number, targetTabId = 'tab') =>
    (gateway as any).dispatchSession(registered, JSON.stringify({ type: 'wheel', x, y: 0.5, deltaX: 0, deltaY, targetTabId }));
  const sendDown = (x: number, targetTabId = 'tab') =>
    (gateway as any).dispatchSession(registered, JSON.stringify({ type: 'mouse', action: 'down', x, y: 0.5, targetTabId }));
  const jobs = [
    sendDown(0),
    sendWheel(0.1, 250),
    sendWheel(0.2, 300),
    sendWheel(0.3, 3900),
    sendDown(0.4),
    sendWheel(0.5, -150),
    sendWheel(0.6, -200, 'stale-tab'),
  ];
  unblock();
  await Promise.all(jobs);
  assert.deepEqual(events.map(event => [event.type, event.x, event.deltaY ?? null]), [
    ['mousePressed', 0, null],
    ['mouseWheel', 384, 4000],
    ['mousePressed', 512, null],
    ['mouseWheel', 640, -150],
  ]);
});

test('RemoteBrowser starts throttled screencast and waits for async frame delivery before sending ack', async () => {
  const handlers = new Map<string, (event: never) => void>();
  let screencastParams: Record<string, unknown> | undefined;
  let ackCount = 0;
  let finishDelivery!: () => void;
  const cdp = {
    on(event: string, handler: (event: never) => void) { handlers.set(event, handler); },
    async send(method: string, params?: Record<string, unknown>) {
      if (method === 'Page.startScreencast') screencastParams = params;
      if (method === 'Page.screencastFrameAck') ackCount += 1;
      if (method === 'Page.getLayoutMetrics') return { cssLayoutViewport: { clientWidth: 1280, clientHeight: 720 } };
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [] };
      return {};
    },
    async detach() {},
  };
  const page = {
    context: () => ({ newCDPSession: async () => cdp, pages: () => [page], on: () => {}, off: () => {} }),
    on: () => {},
    off: () => {},
    url: () => 'https://example.test/',
    title: async () => 'Example',
    isClosed: () => false,
    viewportSize: () => ({ width: 1280, height: 720 }),
    bringToFront: async () => {},
  };
  const browser = new RemoteBrowser(
    page as never,
    (msg) => msg.type === 'frame' ? new Promise<void>(resolve => { finishDelivery = resolve; }) : undefined,
    async () => {},
  );
  await browser.start(page as never);
  try {
    assert.equal(screencastParams?.quality, 60);
    assert.equal(screencastParams?.everyNthFrame, 2);
    handlers.get('Page.screencastFrame')?.({ sessionId: 7, data: 'abc' } as never);
    await new Promise(resolve => setTimeout(resolve, 75));
    assert.equal(ackCount, 0);
    finishDelivery();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(ackCount, 1);
  } finally {
    await browser.dispose();
  }
});

function relayConfig(port: number) {
  return {
    get(key: string) {
      if (key === 'remoteSessionPort') return port;
      if (key === 'remoteSessionSecret') {
        return 'remote-session-test-secret-at-least-32-characters';
      }
      if (key === 'redisUrl') return 'redis://127.0.0.1:6379';
      if (key === 'remoteSessionRedisRelay') return true;
      throw new Error(`Unexpected config key ${key}`);
    },
  };
}
