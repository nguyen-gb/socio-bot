import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserRuntime } from '../browser-runtime';
import {
  AdsPowerProvider,
  MoreLoginProvider,
  resolveCdpEndpoint,
  type AntidetectBrowserProvider,
} from './index';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('resolveCdpEndpoint keeps loopback addresses for local runs and rewrites for Docker host', () => {
  assert.equal(resolveCdpEndpoint(40123, 'http://127.0.0.1:40000'), 'http://127.0.0.1:40123');
  assert.equal(
    resolveCdpEndpoint('ws://127.0.0.1:54321/devtools/browser/abc', 'http://127.0.0.1:50325'),
    'ws://127.0.0.1:54321/devtools/browser/abc',
  );
  assert.equal(
    resolveCdpEndpoint('ws://127.0.0.1:54321/devtools/browser/abc', 'http://host.docker.internal:50325'),
    'ws://host.docker.internal:54321/devtools/browser/abc',
  );
  assert.equal(
    resolveCdpEndpoint('http://localhost:61598', 'http://antidetect-sidecar:40000'),
    'http://antidetect-sidecar:61598/',
  );
  assert.equal(resolveCdpEndpoint('61598', 'http://host.docker.internal:40000'), 'http://host.docker.internal:61598');
});

test('MoreLoginProvider manages health, create/quick + env/update, Snowflake IDs, 19106 retry, lifecycle, and status', async () => {
  const calls: Array<{ url: string; body: unknown; headers: Headers }> = [];
  let proxyAddCount = 0;
  let updateAttempts = 0;
  const provider = new MoreLoginProvider({
    baseUrl: 'http://127.0.0.1:40000',
    apiToken: 'ml-secret-token',
    osType: 'linux',
    fetchImpl: (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const headers = new Headers(init?.headers);
      calls.push({ url, body, headers });

      if (url.endsWith('/api/env/page')) return jsonResponse({ code: 0, msg: 'ok', data: { dataList: [] } });
      if (url.endsWith('/api/proxyInfo/page')) {
        return jsonResponse({ code: 0, msg: null, data: { dataList: [] } });
      }
      if (url.endsWith('/api/proxyInfo/add')) {
        proxyAddCount += 1;
        return jsonResponse({ code: 0, data: `px-${proxyAddCount}` });
      }
      if (url.endsWith('/api/env/create/quick')) {
        // Return unquoted 19-digit Snowflake ID to verify float rounding never happens.
        return new Response('{"code":0,"data":[2128856610268319744]}', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/env/update')) {
        updateAttempts += 1;
        if (updateAttempts === 2) {
          return jsonResponse({ code: 19106, msg: 'Proxy ID is invalid' });
        }
        return jsonResponse({ code: 0, data: null });
      }
      if (url.endsWith('/api/env/start')) {
        return jsonResponse({
          code: 0,
          data: { envId: '2128856610268319744', debugPort: '61598', ws: { devtools: 'ws://127.0.0.1:61598/devtools/browser/test' } },
        });
      }
      if (url.endsWith('/api/env/status')) {
        return jsonResponse({ code: 0, data: { status: 'running' } });
      }
      if (url.endsWith('/api/env/close')) {
        return jsonResponse({ code: 0, msg: 'closed' });
      }
      return jsonResponse({ code: -1, msg: `unexpected ${url}` }, 404);
    }) as typeof fetch,
  });

  const health = await provider.healthCheck();
  assert.equal(health.ok, true);
  assert.equal(calls[0]?.headers.get('Authorization'), 'ml-secret-token');

  const createdEnvId = await provider.ensureProfile({
    profileId: 'prof-aaaa1111',
    name: 'FB Account 1',
    proxy: { server: 'socks5://user1:pass1@1.2.3.4:1080' },
    localeEnvironment: {
      locale: 'vi-VN',
      languages: ['vi-VN', 'vi', 'en'],
      timezoneId: 'Asia/Ho_Chi_Minh',
      source: 'proxy-ip',
    },
  });
  assert.equal(createdEnvId, '2128856610268319744');
  const createCall = calls.find((c) => c.url.endsWith('/api/env/create/quick'));
  assert.deepEqual(createCall?.body, {
    browserTypeId: 1,
    operatorSystemId: 1,
    quantity: 1,
    groupId: 0,
  });
  const firstUpdate = calls.find((c) => c.url.endsWith('/api/env/update'));
  assert.deepEqual(firstUpdate?.body, {
    envId: '2128856610268319744',
    envName: 'FB Account 1',
    proxyId: 'px-1',
  });

  // Updating an existing profile with a cached proxy that returns 19106 should evict cache and re-add proxy once.
  const updatedEnvId = await provider.ensureProfile({
    profileId: 'prof-aaaa1111',
    name: 'FB Account 1',
    proxy: { server: 'socks5://user1:pass1@1.2.3.4:1080' },
    externalProfileId: '2128856610268319744',
  });
  assert.equal(updatedEnvId, '2128856610268319744');
  assert.equal(proxyAddCount, 2);
  assert.equal(updateAttempts, 3);

  const started = await provider.startProfile({ externalProfileId: '2128856610268319744', headless: false });
  assert.equal(started.cdpEndpoint, 'ws://127.0.0.1:61598/devtools/browser/test');
  assert.equal(started.debugPort, 61598);
  assert.deepEqual(calls.find((c) => c.url.endsWith('/api/env/start'))?.body, {
    envId: '2128856610268319744',
    isHeadless: false,
    closeCheckIPPage: true,
  });

  assert.equal(await provider.isProfileActive('2128856610268319744'), true);
  await provider.clearProfileProxy('2128856610268319744');
  const clearCall = calls.filter((c) => c.url.endsWith('/api/env/update')).pop();
  assert.deepEqual(clearCall?.body, { envId: '2128856610268319744', proxyId: 0 });
  await provider.stopProfile('2128856610268319744');
});

test('MoreLoginProvider reuses existing proxy from /api/proxyInfo/page before adding duplicates', async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const provider = new MoreLoginProvider({
    baseUrl: 'http://127.0.0.1:40000',
    fetchImpl: (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, body });
      if (url.endsWith('/api/proxyInfo/page')) {
        return jsonResponse({
          code: 0,
          data: {
            dataList: [{ id: 'existing-px-77', proxyIp: '9.9.9.9', proxyPort: 8080, proxyType: 0, username: 'u9', password: 'p9' }],
          },
        });
      }
      if (url.endsWith('/api/env/update')) return jsonResponse({ code: 0, data: null });
      return jsonResponse({ code: -1, msg: `unexpected ${url}` }, 404);
    }) as typeof fetch,
  });

  await provider.ensureProfile({
    profileId: 'prof-reuse',
    name: 'Reuse Proxy',
    externalProfileId: 'env-reuse-1',
    proxy: { server: 'http://u9:p9@9.9.9.9:8080' },
  });
  assert.equal(calls.some((c) => c.url.endsWith('/api/proxyInfo/add')), false);
  assert.deepEqual(calls.find((c) => c.url.endsWith('/api/env/update'))?.body, {
    envId: 'env-reuse-1',
    proxyId: 'existing-px-77',
  });
});

test('AdsPowerProvider handles health, create/update profile, start, stop, and active status', async () => {
  const requests: Array<{ url: string; method: string; body?: unknown; auth?: string | null }> = [];
  const provider = new AdsPowerProvider({
    baseUrl: 'http://host.docker.internal:50325',
    apiKey: 'ap-key',
    groupId: '42',
    fetchImpl: (async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url, method, body, auth: new Headers(init?.headers).get('Authorization') });

      if (url.endsWith('/status')) return jsonResponse({ code: 0, msg: 'success' });
      if (url.endsWith('/api/v1/user/create')) return jsonResponse({ code: 0, data: { id: 'ads-user-9' } });
      if (url.endsWith('/api/v1/user/update')) return jsonResponse({ code: 0, msg: 'success' });
      if (url.includes('/api/v1/browser/start')) {
        return jsonResponse({
          code: 0,
          data: { debug_port: '54321', ws: { puppeteer: 'ws://127.0.0.1:54321/devtools/browser/xyz' } },
        });
      }
      if (url.includes('/api/v1/browser/active')) return jsonResponse({ code: 0, data: { status: 'Active' } });
      if (url.includes('/api/v1/browser/stop')) return jsonResponse({ code: 0, msg: 'success' });
      return jsonResponse({ code: -1, msg: 'not found' }, 404);
    }) as typeof fetch,
  });

  assert.equal((await provider.healthCheck()).ok, true);
  assert.equal(requests[0]?.auth, 'Bearer ap-key');

  const id = await provider.ensureProfile({
    profileId: 'prof-2',
    name: 'TikTok 2',
    proxy: { server: 'http://u:p@9.8.7.6:8080' },
  });
  assert.equal(id, 'ads-user-9');
  assert.deepEqual(requests[1]?.body, {
    name: 'TikTok 2',
    group_id: '42',
    user_proxy_config: {
      proxy_soft: 'other',
      proxy_type: 'http',
      proxy_host: '9.8.7.6',
      proxy_port: '8080',
      proxy_user: 'u',
      proxy_password: 'p',
    },
    fingerprint_config: {
      automatic_timezone: '1',
      language_switch: '1',
      webrtc: 'proxy',
    },
  });

  await provider.ensureProfile({
    profileId: 'prof-2',
    name: 'TikTok 2',
    externalProfileId: 'ads-user-9',
    proxy: { server: 'https://5.5.5.5:443' },
  });
  assert.equal(requests[2]?.url.endsWith('/api/v1/user/update'), true);

  const started = await provider.startProfile({ externalProfileId: 'ads-user-9', headless: true });
  assert.equal(started.cdpEndpoint, 'ws://host.docker.internal:54321/devtools/browser/xyz');
  assert.equal(await provider.isProfileActive('ads-user-9'), true);
  await provider.stopProfile('ads-user-9');
});

test('BrowserRuntime manages external CDP session lifecycle and worker-restart recovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'socio-external-runtime-'));
  try {
    const events: string[] = [];
    const stoppedIds: string[] = [];
    let boundArgs: [string, string] | undefined;

    const fakePage = { isClosed: () => false };
    const fakeContext = {
      pages: () => [fakePage],
      newPage: async () => fakePage,
      setDefaultTimeout: () => undefined,
      setDefaultNavigationTimeout: () => undefined,
      once: () => undefined,
      close: async () => undefined,
    };
    const fakeBrowser = {
      contexts: () => [fakeContext],
      newContext: async () => fakeContext,
      once: () => undefined,
      close: async () => { events.push('browser.close'); },
    };

    const provider: AntidetectBrowserProvider = {
      name: 'morelogin',
      healthCheck: async () => ({ ok: true }),
      ensureProfile: async (spec) => {
        events.push(`ensure:${spec.externalProfileId ?? 'new'}`);
        return spec.externalProfileId ?? 'ml-created-123';
      },
      startProfile: async ({ externalProfileId }) => {
        events.push(`start:${externalProfileId}`);
        return { externalProfileId, cdpEndpoint: 'ws://127.0.0.1:41234/devtools/browser/1' };
      },
      stopProfile: async (externalProfileId) => {
        stoppedIds.push(externalProfileId);
        events.push(`stop:${externalProfileId}`);
      },
    };

    const runtime = new BrowserRuntime(
      root,
      2,
      randomBytes(32),
      5_000,
      {
        externalProviders: { morelogin: provider },
        cdpConnector: async (endpoint) => {
          events.push(`connect:${endpoint}`);
          return fakeBrowser as never;
        },
      },
    );

    const session = await runtime.openProfile({
      profileId: 'prof_ext_1',
      ownerId: 'owner-1',
      engine: 'morelogin',
      profileName: 'FB Demo',
      onExternalProfileBound: (prov, extId) => {
        boundArgs = [prov, extId];
      },
    });
    assert.deepEqual(boundArgs, ['morelogin', 'ml-created-123']);
    assert.equal(session.externalProvider, 'morelogin');
    assert.equal(session.externalProfileId, 'ml-created-123');
    assert.equal(runtime.activeSessionCount, 1);

    const markerPath = join(root, '.processes', 'prof_ext_1.external.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { externalProfileId: string };
    assert.equal(marker.externalProfileId, 'ml-created-123');

    await session.close();
    assert.equal(runtime.activeSessionCount, 0);
    assert.deepEqual(stoppedIds, ['ml-created-123']);
    assert.deepEqual(events, [
      'ensure:new',
      'start:ml-created-123',
      'connect:ws://127.0.0.1:41234/devtools/browser/1',
      'browser.close',
      'stop:ml-created-123',
    ]);

    // Simulate crashed worker leaving a persisted .external.json marker, recovered on restart.
    const runtimeRestarted = new BrowserRuntime(
      root,
      2,
      randomBytes(32),
      5_000,
      {
        externalProviders: { morelogin: provider },
        cdpConnector: async () => fakeBrowser as never,
      },
    );
    await runtimeRestarted.openProfile({
      profileId: 'prof_ext_2',
      ownerId: 'owner-2',
      engine: 'morelogin',
      externalProfileId: 'ml-existing-456',
    });
    // Force-close via a separate runtime sharing profileRoot simulates worker restart recovery.
    await runtimeRestarted.forceCloseProfile('prof_ext_2');
    assert.equal(stoppedIds.includes('ml-existing-456'), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('BrowserRuntime starts external sessions with one clean tab and closes MoreLogin startup/restored tabs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'socio-clean-tab-'));
  try {
    const order: string[] = [];
    let bringToFrontCalls = 0;
    const makeTab = (name: string, initialUrl: string) => {
      let closed = false;
      return {
        url: () => initialUrl,
        isClosed: () => closed,
        close: async () => {
          closed = true;
          order.push(`close:${name}`);
        },
        bringToFront: async () => {
          bringToFrontCalls += 1;
          order.push(`front:${name}`);
        },
        once: () => undefined,
        get closed() { return closed; },
      };
    };

    const moreLoginTab = makeTab('morelogin-checkip', 'https://start.morelogin.com/checkip');
    const restoredTab = makeTab('old-tiktok', 'https://www.tiktok.com/explore');
    const controlledTab = makeTab('controlled', 'about:blank');
    const lateStartupTab = makeTab('late-morelogin', 'https://start.morelogin.com/welcome');
    const userTab = makeTab('user-tiktok', 'https://www.tiktok.com/@nguyentran');

    const contextListeners = new Map<string, Set<(arg: unknown) => void>>();
    const pagesList: unknown[] = [moreLoginTab, restoredTab];
    const fakeContext = {
      pages: () => pagesList,
      newPage: async () => {
        order.push('newPage:controlled');
        pagesList.push(controlledTab);
        return controlledTab;
      },
      on: (event: string, listener: (arg: unknown) => void) => {
        if (!contextListeners.has(event)) contextListeners.set(event, new Set());
        contextListeners.get(event)!.add(listener);
      },
      off: (event: string, listener: (arg: unknown) => void) => {
        contextListeners.get(event)?.delete(listener);
      },
      setDefaultTimeout: () => undefined,
      setDefaultNavigationTimeout: () => undefined,
      once: () => undefined,
      close: async () => undefined,
    };
    const fakeBrowser = {
      contexts: () => [fakeContext],
      newContext: async () => fakeContext,
      once: () => undefined,
      close: async () => undefined,
    };
    const provider: AntidetectBrowserProvider = {
      name: 'morelogin',
      healthCheck: async () => ({ ok: true }),
      ensureProfile: async () => 'ml-env-1',
      startProfile: async ({ externalProfileId }) => ({
        externalProfileId,
        cdpEndpoint: 'ws://127.0.0.1:41235/devtools/browser/2',
      }),
      stopProfile: async () => undefined,
    };

    const runtime = new BrowserRuntime(
      root,
      2,
      randomBytes(32),
      5_000,
      {
        externalProviders: { morelogin: provider },
        cdpConnector: async () => fakeBrowser as never,
      },
    );

    const session = await runtime.openProfile({
      profileId: 'prof_clean_1',
      ownerId: 'owner-1',
      engine: 'morelogin',
      externalProfileId: 'ml-env-1',
    });

    assert.equal(session.page, controlledTab as never);
    assert.equal(moreLoginTab.closed, true);
    assert.equal(restoredTab.closed, true);
    assert.equal(controlledTab.closed, false);
    assert.ok(bringToFrontCalls >= 1);
    assert.ok(order.indexOf('newPage:controlled') < order.indexOf('close:morelogin-checkip'));
    assert.ok(order.indexOf('newPage:controlled') < order.indexOf('close:old-tiktok'));

    for (const listener of contextListeners.get('page') ?? []) {
      listener(lateStartupTab);
      listener(userTab);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));

    assert.equal(lateStartupTab.closed, true);
    assert.equal(userTab.closed, false);
    await session.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('BrowserRuntime expands narrow external browser windows via CDP and leaves desktop-sized windows untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'socio-ext-window-size-'));
  try {
    const runWithBounds = async (windowResponse: {
      windowId: number;
      bounds: { width: number; height: number; windowState: string };
    }) => {
      const setBoundsCalls: Array<{ windowId: number; bounds: Record<string, unknown> }> = [];
      let detached = 0;

      const fakePage = {
        isClosed: () => false,
        bringToFront: async () => undefined,
      };
      const fakeCdp = {
        send: async (method: string, params?: unknown) => {
          if (method === 'Browser.getWindowForTarget') {
            return windowResponse;
          }
          if (method === 'Browser.setWindowBounds') {
            setBoundsCalls.push(params as { windowId: number; bounds: Record<string, unknown> });
            return {};
          }
          return {};
        },
        detach: async () => {
          detached += 1;
        },
      };
      const fakeContext = {
        pages: () => [fakePage],
        newPage: async () => fakePage,
        newCDPSession: async () => fakeCdp,
        setDefaultTimeout: () => undefined,
        setDefaultNavigationTimeout: () => undefined,
        once: () => undefined,
        close: async () => undefined,
      };
      const fakeBrowser = {
        contexts: () => [fakeContext],
        newContext: async () => fakeContext,
        once: () => undefined,
        close: async () => undefined,
      };
      const provider: AntidetectBrowserProvider = {
        name: 'morelogin',
        healthCheck: async () => ({ ok: true }),
        ensureProfile: async () => `ml-env-${windowResponse.windowId}`,
        startProfile: async ({ externalProfileId }) => ({
          externalProfileId,
          cdpEndpoint: `ws://127.0.0.1:4123${windowResponse.windowId}/devtools/browser/1`,
        }),
        stopProfile: async () => undefined,
      };
      const runtime = new BrowserRuntime(
        root,
        2,
        randomBytes(32),
        5_000,
        {
          externalProviders: { morelogin: provider },
          cdpConnector: async () => fakeBrowser as never,
        },
      );
      const session = await runtime.openProfile({
        profileId: `prof_win_${windowResponse.windowId}`,
        ownerId: 'owner-1',
        engine: 'morelogin',
        externalProfileId: `ml-env-${windowResponse.windowId}`,
      });
      await session.close();
      return { setBoundsCalls, detached };
    };

    const narrow = await runWithBounds({
      windowId: 7,
      bounds: { width: 640, height: 700, windowState: 'normal' },
    });
    assert.deepEqual(narrow.setBoundsCalls, [
      {
        windowId: 7,
        bounds: { left: 0, top: 0, width: 1366, height: 840, windowState: 'normal' },
      },
    ]);
    assert.equal(narrow.detached, 1);

    const largeMaximized = await runWithBounds({
      windowId: 8,
      bounds: { width: 1920, height: 1080, windowState: 'maximized' },
    });
    assert.deepEqual(largeMaximized.setBoundsCalls, []);
    assert.equal(largeMaximized.detached, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
