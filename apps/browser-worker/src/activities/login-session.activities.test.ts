import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserRuntime } from '@socio/browser-runtime';
import { Context } from '@temporalio/activity';
import { LoginSessionActivities, parseCookieInput } from './login-session.activities';
import { initializePlatformSession, isPlatformAuthenticated, isPlatformChallenged, platformHomeUrl, profileFingerprintSettings, proxyLocaleEnvironment, refreshProxyLocaleEnvironment, repairHostOnlyPlatformCookies } from './platform-login';

test('proxy locale uses only a complete environment saved by a successful check', () => {
  assert.deepEqual(proxyLocaleEnvironment({
    status: 'HEALTHY', locale: 'de-DE', languages: ['de-DE', 'de'], timezoneId: 'Europe/Berlin',
  }), {
    locale: 'de-DE', languages: ['de-DE', 'de'], timezoneId: 'Europe/Berlin', source: 'proxy-ip',
  });
  assert.throws(() => proxyLocaleEnvironment({
    status: 'HEALTHY', locale: null, languages: [], timezoneId: null,
  }), /kiểm tra lại proxy/);
  assert.equal(proxyLocaleEnvironment(undefined), undefined);
});

test('legacy profile locale settings are upgraded to automatic IP mode', () => {
  assert.equal(profileFingerprintSettings({ fingerprint: {
    mode: 'auto', localeMode: 'configured', locale: 'vi-VN', languages: ['vi-VN', 'vi'], timezoneId: 'Asia/Ho_Chi_Minh',
  } })?.localeMode, 'auto');
  assert.equal(profileFingerprintSettings({ fingerprint: {
    mode: 'native', localeMode: 'native', locale: 'en-US', languages: ['en-US', 'en'], timezoneId: 'America/New_York',
  } })?.localeMode, 'auto');
});

test('profile locale selects the matching platform entry URL', () => {
  assert.equal(platformHomeUrl('TIKTOK', 'vi-VN'), 'https://www.tiktok.com/vi-VN/');
  assert.equal(platformHomeUrl('TIKTOK', 'en-US'), 'https://www.tiktok.com/en');
  assert.equal(platformHomeUrl('FACEBOOK', 'vi-VN'), 'https://www.facebook.com/?locale=vi_VN');
  assert.equal(platformHomeUrl('INSTAGRAM', 'vi-VN'), 'https://www.instagram.com/?hl=vi');
  assert.equal(platformHomeUrl('X', 'vi-VN'), 'https://x.com/home?lang=vi');
});

test('cookie header is scoped to the selected platform parent domain', () => {
  const cookies = parseCookieInput(
    'sessionid=abc123; csrftoken=def456',
    'https://www.instagram.com/',
  );
  assert.deepEqual(cookies, [
    {
      name: 'sessionid',
      value: 'abc123',
      domain: '.instagram.com',
      path: '/',
      secure: true,
    },
    {
      name: 'csrftoken',
      value: 'def456',
      domain: '.instagram.com',
      path: '/',
      secure: true,
    },
  ]);
});

test('Facebook cookie header shares auth cookies across subdomains while preserving __Host- and localhost scopes', () => {
  const fbCookies = parseCookieInput(
    'c_user=61594169541646; xs=fixture-xs; __Host-test=1',
    'https://www.facebook.com/',
  );
  assert.deepEqual(fbCookies, [
    {
      name: 'c_user',
      value: '61594169541646',
      domain: '.facebook.com',
      path: '/',
      secure: true,
      sameSite: 'None',
    },
    {
      name: 'xs',
      value: 'fixture-xs',
      domain: '.facebook.com',
      path: '/',
      secure: true,
      sameSite: 'None',
    },
    {
      name: '__Host-test',
      value: '1',
      url: 'https://www.facebook.com/',
    },
  ]);

  const localCookies = parseCookieInput(
    'sid=local123',
    'http://localhost:3000/',
  );
  assert.deepEqual(localCookies, [
    {
      name: 'sid',
      value: 'local123',
      url: 'http://localhost:3000/',
    },
  ]);
});

test('cookie JSON normalizes shared domains, sibling subdomains, expirationDate, and sameSite', () => {
  const parsed = parseCookieInput(
    JSON.stringify([
      { name: 'c_user', value: '61594169541646', sameSite: 'no_restriction', expirationDate: 1900000000 },
      { name: 'xs', value: 'fixture-xs', domain: 'facebook.com', sameSite: 'lax' },
      { name: 'ac_pref', value: 'ok', domain: 'accountscenter.facebook.com', hostOnly: true, session: true, expirationDate: 1900000000 },
    ]),
    'https://www.facebook.com/',
  );
  assert.deepEqual(parsed, [
    {
      name: 'c_user',
      value: '61594169541646',
      domain: '.facebook.com',
      path: '/',
      expires: 1900000000,
      secure: true,
      sameSite: 'None',
    },
    {
      name: 'xs',
      value: 'fixture-xs',
      domain: '.facebook.com',
      path: '/',
      secure: true,
      sameSite: 'Lax',
    },
    {
      name: 'ac_pref',
      value: 'ok',
      domain: 'accountscenter.facebook.com',
      path: '/',
      secure: true,
    },
  ]);
});

function sessionFixture(initialCookies: Array<{ name: string; value: string }> = [], initialView = 'login') {
  let cookies = [...initialCookies];
  let view = initialView;
  let url = 'https://www.facebook.com/';
  const events: string[] = [];
  const locator = (selector: string): any => ({
    first: () => locator(selector),
    isVisible: async () => selector.includes('captcha') ? view === 'challenge' : selector.includes('navigation') ? view === 'authenticated' : selector.includes('password') || selector.includes('email') || selector.includes('pass') ? view === 'login' : false,
    waitFor: async () => {},
    fill: async () => { events.push('fill-login'); },
    click: async () => { events.push('password-login'); cookies = [{ name: 'c_user', value: 'password-session' }]; view = 'authenticated'; url = 'https://www.facebook.com/'; },
  });
  const session = {
    profileId: 'profile', slot: 0,
    context: {
      cookies: async () => cookies,
      addCookies: async (incoming: any[]) => { events.push('import-cookies'); for (const cookie of incoming) { cookies = cookies.filter(c => c.name !== cookie.name); cookies.push(cookie); } },
    },
    page: {
      url: () => url,
      locator,
      goto: async (target: string) => { events.push('navigate'); url = target; if (view !== 'challenge') view = cookies.some(c => c.name === 'c_user' && c.value && c.value !== 'expired') ? 'authenticated' : 'login'; },
      waitForTimeout: async () => {},
    },
    close: async () => { events.push('close'); },
  };
  return { session: session as never, events, setView: (next: string) => { view = next; }, logout: () => { cookies = []; view = 'login'; } };
}

test('an imported c_user is not READY on a login form or unloaded page', async () => {
  const fixture = sessionFixture([{ name: 'c_user', value: 'expired' }]);
  assert.equal(await isPlatformAuthenticated(fixture.session, 'FACEBOOK'), false);
  fixture.setView('loading');
  assert.equal(await isPlatformAuthenticated(fixture.session, 'FACEBOOK'), false);
  fixture.setView('authenticated');
  assert.equal(await isPlatformAuthenticated(fixture.session, 'FACEBOOK'), true);
});

test('legacy missing session cookies are seeded before browser navigation', async () => {
  const fixture = sessionFixture();
  await initializePlatformSession(fixture.session, 'FACEBOOK', { cookies: 'c_user=valid; xs=valid' });
  assert.equal(await isPlatformAuthenticated(fixture.session, 'FACEBOOK'), true);
  assert.deepEqual(fixture.events, ['import-cookies', 'navigate']);
});

test('a valid restored browser session is not overwritten by stale saved cookies', async () => {
  const fixture = sessionFixture([{ name: 'c_user', value: 'fresh-session' }]);
  await initializePlatformSession(fixture.session, 'FACEBOOK', { cookies: 'c_user=expired' });
  assert.equal(await isPlatformAuthenticated(fixture.session, 'FACEBOOK'), true);
  assert.deepEqual(fixture.events, ['navigate']);
});

test('an expired restored session can fall back to newly supplied cookies', async () => {
  const fixture = sessionFixture([{ name: 'c_user', value: 'expired' }]);
  await initializePlatformSession(fixture.session, 'FACEBOOK', { cookies: 'c_user=valid' });
  assert.equal(await isPlatformAuthenticated(fixture.session, 'FACEBOOK'), true);
  assert.deepEqual(fixture.events, ['navigate', 'import-cookies', 'navigate']);
});

test('invalid cookie input falls back to password, or remains open for manual login', async () => {
  const password = sessionFixture();
  await initializePlatformSession(password.session, 'FACEBOOK', { cookies: 'not-a-cookie', login: 'fixture', password: 'fixture-only' });
  assert.equal(await isPlatformAuthenticated(password.session, 'FACEBOOK'), true);
  assert.equal(password.events.includes('password-login'), true);
  const manual = sessionFixture();
  await initializePlatformSession(manual.session, 'FACEBOOK', { cookies: 'not-a-cookie' });
  assert.equal(await isPlatformAuthenticated(manual.session, 'FACEBOOK'), false);
  assert.equal(manual.events.includes('password-login'), false);
  assert.equal(manual.events.includes('close'), false);
});

test('TikTok login falls back to the Vietnamese entry when the English entry fails', async () => {
  const targets: string[] = [];
  const reloads: string[] = [];
  let currentUrl = 'about:blank';
  const locator = () => ({
    first: () => locator(),
    isVisible: async () => false,
  });
  const session = {
    profileId: 'profile',
    slot: 0,
    context: {
      cookies: async () => [],
      addCookies: async () => {},
    },
    page: {
      url: () => currentUrl,
      locator,
      goto: async (target: string) => {
        targets.push(target);
        if (target === 'https://www.tiktok.com/en') {
          throw new Error('page.goto: Timeout 45000ms exceeded. Call log: navigating to "https://www.tiktok.com/en", waiting until "commit"');
        }
        currentUrl = target;
      },
      waitForNavigation: async () => {},
      keyboard: { press: async () => { reloads.push(currentUrl); } },
      waitForTimeout: async () => {},
    },
  };

  await initializePlatformSession(session as never, 'TIKTOK');

  assert.deepEqual(targets, ['https://www.tiktok.com/en', 'https://www.tiktok.com/vi-VN/']);
  assert.deepEqual(reloads, ['https://www.tiktok.com/vi-VN/']);
  assert.equal(currentUrl, 'https://www.tiktok.com/vi-VN/');
});

test('TikTok login keeps the completed English page when goto times out after it rendered', async () => {
  const targets: string[] = [];
  const reloads: string[] = [];
  let currentUrl = 'about:blank';
  let timeOrigin = 100;
  const locator = () => ({
    first: () => locator(),
    isVisible: async () => false,
    count: async () => 0,
  });
  const session = {
    profileId: 'profile',
    slot: 0,
    context: {
      cookies: async () => [{ name: 'sessionid', value: 'fresh-session' }],
      addCookies: async () => {},
    },
    page: {
      url: () => currentUrl,
      locator,
      goto: async (target: string) => {
        targets.push(target);
        currentUrl = target;
        throw new Error('page.goto: Timeout 45000ms exceeded while waiting until commit');
      },
      waitForLoadState: async () => new Promise<void>(() => undefined),
      waitForNavigation: async () => {},
      keyboard: { press: async () => { reloads.push(currentUrl); timeOrigin += 1; } },
      evaluate: async (pageFunction: () => unknown) => {
        const source = pageFunction.toString();
        if (source.includes('readyState') && source.includes('href')) {
          return { readyState: 'complete', href: currentUrl, timeOrigin };
        }
        if (source.includes('readyState')) return { readyState: 'complete', timeOrigin };
        if (source.includes('performance')) return timeOrigin;
        return false;
      },
      waitForTimeout: async () => {},
    },
  };

  await initializePlatformSession(session as never, 'TIKTOK');

  assert.deepEqual(targets, ['https://www.tiktok.com/en']);
  assert.deepEqual(reloads, ['https://www.tiktok.com/en']);
  assert.equal(currentUrl, 'https://www.tiktok.com/en');
});

test('TikTok login retries an English HTTP response failure once with Ctrl+R before fallback', async () => {
  const targets: string[] = [];
  const reloads: string[] = [];
  let currentUrl = 'about:blank';
  const locator = () => ({
    first: () => locator(),
    isVisible: async () => false,
    count: async () => 0,
  });
  const session = {
    profileId: 'profile',
    slot: 0,
    context: {
      cookies: async () => [{ name: 'sessionid', value: 'fresh-session' }],
      addCookies: async () => {},
    },
    page: {
      url: () => currentUrl,
      locator,
      goto: async (target: string) => {
        targets.push(target);
        currentUrl = target;
        throw new Error('page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE');
      },
      keyboard: { press: async () => { reloads.push(currentUrl); } },
      waitForTimeout: async () => {},
    },
  };

  await initializePlatformSession(session as never, 'TIKTOK');

  assert.deepEqual(targets, ['https://www.tiktok.com/en']);
  assert.deepEqual(reloads, ['https://www.tiktok.com/en']);
  assert.equal(currentUrl, 'https://www.tiktok.com/en');
});

test('TikTok direct-entry options still start at the English entry before the action opens a profile', async () => {
  const targets: string[] = [];
  const reloads: string[] = [];
  let currentUrl = 'about:blank';
  const locator = () => ({
    first: () => locator(),
    isVisible: async () => false,
  });
  const session = {
    profileId: 'profile',
    slot: 0,
    context: {
      cookies: async () => [{ name: 'sessionid', value: 'fresh-session' }],
      addCookies: async () => {},
    },
    page: {
      url: () => currentUrl,
      locator,
      goto: async (target: string, options?: { waitUntil?: string }) => {
        targets.push(target);
        currentUrl = target;
      },
      waitForNavigation: async () => {},
      keyboard: { press: async () => { reloads.push(currentUrl); } },
      waitForTimeout: async () => {},
    },
  };

  await initializePlatformSession(session as never, 'TIKTOK', undefined, {
    entryUrl: 'https://www.tiktok.com/@army2.space',
    allowLoginFallback: false,
    allowPasswordLogin: false,
  });

  assert.deepEqual(targets, ['https://www.tiktok.com/en']);
  assert.deepEqual(reloads, ['https://www.tiktok.com/en']);
  assert.equal(currentUrl, 'https://www.tiktok.com/en');
});

test('TikTok reload continues from the completed replacement document even when navigation events are missed', async () => {
  const targets: string[] = [];
  let currentUrl = 'about:blank';
  let timeOrigin = 100;
  let reloadPressed = false;
  const locator = () => ({
    first: () => locator(),
    isVisible: async () => false,
    count: async () => 0,
  });
  const session = {
    profileId: 'profile',
    slot: 0,
    context: {
      cookies: async () => [{ name: 'sessionid', value: 'fresh-session' }],
      addCookies: async () => {},
    },
    page: {
      url: () => currentUrl,
      locator,
      goto: async (target: string) => {
        targets.push(target);
        currentUrl = target;
      },
      waitForLoadState: async () => new Promise<void>(() => undefined),
      waitForNavigation: async () => { throw new Error('page.waitForNavigation: Timeout 45000ms exceeded'); },
      keyboard: {
        press: async () => {
          reloadPressed = true;
          timeOrigin += 1;
        },
      },
      evaluate: async (pageFunction: () => unknown) => {
        const source = pageFunction.toString();
        if (source.includes('readyState') && source.includes('href')) {
          return { readyState: 'complete', href: currentUrl, timeOrigin };
        }
        if (source.includes('readyState')) return { readyState: 'complete', timeOrigin };
        if (source.includes('performance')) return timeOrigin;
        return false;
      },
      waitForTimeout: async () => {},
    },
  };

  await initializePlatformSession(session as never, 'TIKTOK');

  assert.equal(reloadPressed, true);
  assert.deepEqual(targets, ['https://www.tiktok.com/en']);
  assert.equal(currentUrl, 'https://www.tiktok.com/en');
});

test('TikTok cookie refresh keeps the successful Vietnamese fallback instead of returning to English', async () => {
  const targets: string[] = [];
  const reloads: string[] = [];
  let currentUrl = 'about:blank';
  let passwordVisible = true;
  const locator = (selector = ''): any => ({
    first: () => locator(selector),
    isVisible: async () => selector.includes('password') && passwordVisible,
  });
  const session = {
    profileId: 'profile',
    slot: 0,
    context: {
      cookies: async () => [{ name: 'sessionid', value: 'old-session' }],
      addCookies: async () => { passwordVisible = false; },
    },
    page: {
      url: () => currentUrl,
      locator,
      goto: async (target: string) => {
        targets.push(target);
        if (target === 'https://www.tiktok.com/en') throw new Error('page.goto: Timeout 45000ms exceeded');
        currentUrl = target;
      },
      waitForNavigation: async () => {},
      keyboard: { press: async () => { reloads.push(currentUrl); } },
      waitForTimeout: async () => {},
    },
  };

  await initializePlatformSession(session as never, 'TIKTOK', { cookies: 'sessionid=new-session' });

  assert.deepEqual(targets, ['https://www.tiktok.com/en', 'https://www.tiktok.com/vi-VN/']);
  assert.deepEqual(reloads, ['https://www.tiktok.com/vi-VN/', 'https://www.tiktok.com/vi-VN/']);
  assert.equal(currentUrl, 'https://www.tiktok.com/vi-VN/');
});

test('CAPTCHA does not trigger password submission or claim READY', async () => {
  const fixture = sessionFixture([{ name: 'c_user', value: 'valid' }], 'challenge');
  await initializePlatformSession(fixture.session, 'FACEBOOK', { login: 'fixture', password: 'fixture-only' });
  assert.equal(await isPlatformAuthenticated(fixture.session, 'FACEBOOK'), false);
  assert.equal(fixture.events.includes('password-login'), false);
});

test('interactive login revalidates READY and preserves it when platform tabs are closed', async () => {
  const original = Context.current;
  Context.current = () => ({ heartbeat: () => {}, cancelled: new Promise(() => {}) }) as unknown as Context;
  try {
    for (const loggedIn of [false, true, 'closed-platform-tab']) {
      const fixture = sessionFixture(loggedIn ? [{ name: 'c_user', value: 'valid' }] : []);
      const statuses: string[] = [];
      let openedOptions: Record<string, unknown> | undefined;
      let reads = 0;
      let captured = false;
      const prisma = {
        browserSession: {
          findUnique: async () => {
            reads++;
            if (reads > 1) return { status: reads >= 5 ? 'CLOSING' : reads === 2 ? 'STARTING' : 'RUNNING', expiresAt: new Date(Date.now() + 60000) };
            return { id: 'session', mode: 'LOGIN', profileId: 'profile', profile: { id: 'profile', accountId: 'account', metadata: {}, account: { status: 'READY', platform: 'FACEBOOK' } } };
          },
          update: async () => ({}),
          updateMany: async () => ({ count: 1 }),
        },
        platformAccount: { update: async (input: any) => { statuses.push(input.data.status); } },
        browserProfile: { update: async () => ({}) },
        workerSlot: { findUnique: async () => ({ id: 'slot' }), update: async () => ({}) },
        $transaction: async (operations: any[]) => Promise.all(operations),
      };
      const service = new LoginSessionActivities(
        prisma as never,
        { withLease: async (_: string, run: any) => run() } as never,
        { workerId: 'worker' } as never,
        { register: async () => {}, unregister: async () => {}, getPlatformPage: () => loggedIn === 'closed-platform-tab' ? undefined : (fixture.session as any).page } as never,
        { restore: async () => {}, capture: async () => { captured = true; } } as never,
        {} as never,
        { get: (name: string) => name === 'remoteSessionPublicUrl' ? 'ws://localhost:3010' : true } as never,
        { openProfile: async (options: Record<string, unknown>) => { openedOptions = options; return fixture.session; } } as never,
      );
      const result = await service.runInteractiveLoginSession({ sessionId: 'session' });
      assert.equal(result.status, 'CLOSED');
      assert.equal(openedOptions?.headless, true, 'Production interactive sessions use headless Chromium and stream frames to the web view');
      assert.deepEqual(statuses, loggedIn ? [] : ['LOGIN_REQUIRED']);
      assert.equal(captured, true);
      assert.equal(fixture.events.includes('close'), true);
    }
  } finally { Context.current = original; }
});

test('cookie JSON rejects domains outside the selected platform', () => {
  assert.throws(() =>
    parseCookieInput(
      JSON.stringify([{ name: 'sessionid', value: 'abc', domain: '.example.com' }]),
      'https://www.instagram.com/',
    ),
  );
});

test('challenge recognition does not treat ordinary feed text about CAPTCHA as a challenge', async () => {
  const { classifyChallengePage } = await import('./challenge-signals.js');
  assert.equal(classifyChallengePage({ url: 'https://www.facebook.com/groups/123', title: 'My group', bodyText: 'A long article about CAPTCHA and robot verification, with multiple links and news'.repeat(15) }), null);
  assert.equal(classifyChallengePage({ url: 'https://x.com/home', title: 'Home / X', foregroundText: 'Latest comments about AI robots' }), null);
  assert.equal(classifyChallengePage({ url: 'https://www.tiktok.com/challenge/123' }), 'url');
  assert.equal(classifyChallengePage({ url: 'https://www.instagram.com/', visibleWidget: true }), 'visible_widget');
  assert.equal(classifyChallengePage({ url: 'https://www.facebook.com/', title: 'Security verification' }), 'page_title');
  assert.equal(classifyChallengePage({ url: 'https://www.facebook.com/', foregroundText: 'Verify you are human to continue' }), 'foreground_message');
  assert.equal(classifyChallengePage({ url: 'https://www.facebook.com/', bodyText: 'Security verification is required to continue' }), 'short_interstitial');
});

test('TikTok challenge nodes expose their visible verification text to the shared detector', async () => {
  let selector = '';
  let evaluateSource = '';
  const session = {
    page: {
      url: () => 'https://www.tiktok.com/',
      locator: (value: string) => {
        selector = value;
        return { first: () => ({ isVisible: async () => false }) };
      },
      evaluate: async (pageFunction: unknown) => {
        evaluateSource = String(pageFunction);
        return {
          title: 'TikTok',
          foregroundText: '',
          visibleChallengeText: 'Verify to continue',
          bodyText: '',
        };
      },
    },
  };

  assert.equal(await isPlatformChallenged(session as never, 'TIKTOK'), true);
  assert.match(selector, /data-e2e\*="captcha"/i);
  assert.match(evaluateSource, /data-e2e\*="verify"/i);
});

test('repairHostOnlyPlatformCookies promotes legacy www.facebook.com auth cookies to .facebook.com and clears host-only copies', async () => {
  type StoredCookie = {
    name: string;
    value: string;
    domain: string;
    path: string;
    expires?: number;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'Strict' | 'Lax' | 'None';
  };
  let stored: StoredCookie[] = [
    { name: 'c_user', value: '61594169541646', domain: 'www.facebook.com', path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'None' },
    { name: 'xs', value: 'fixture-xs', domain: 'www.facebook.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'None' },
    { name: 'datr', value: 'fixture-datr', domain: 'www.facebook.com', path: '/', expires: 1900000000, httpOnly: true, secure: true },
    { name: 'fr', value: 'logged-out-fr', domain: '.facebook.com', path: '/', expires: 1900000000, httpOnly: true, secure: true },
    { name: 'fr', value: 'auth-host-fr', domain: 'www.facebook.com', path: '/', expires: 1900000000, httpOnly: true, secure: true },
    { name: '__Host-bm', value: 'keep-host', domain: 'www.facebook.com', path: '/', expires: -1, secure: true },
  ];
  const cleared: Array<{ domain?: string; name?: string; path?: string }> = [];
  const session = {
    context: {
      cookies: async () => stored,
      addCookies: async (incoming: StoredCookie[]) => {
        for (const cookie of incoming) {
          stored = stored.filter(item => !(item.name === cookie.name && item.domain === cookie.domain && item.path === cookie.path));
          stored.push(cookie);
        }
      },
      clearCookies: async (filter: { domain?: string; name?: string; path?: string }) => {
        cleared.push(filter);
        stored = stored.filter(item => !(item.domain === filter.domain && item.name === filter.name && item.path === filter.path));
      },
    },
  };

  // Case A: no auth cookie on .facebook.com yet -> promotes all host-only cookies with sameSite: 'None'
  const repaired = await repairHostOnlyPlatformCookies(session as never, 'FACEBOOK');
  assert.equal(repaired, true);
  assert.deepEqual(
    cleared.map(item => `${item.domain}:${item.name}:${item.path}`).sort(),
    [
      'www.facebook.com:c_user:/',
      'www.facebook.com:datr:/',
      'www.facebook.com:fr:/',
      'www.facebook.com:xs:/',
    ],
  );
  assert.equal(stored.find(c => c.name === 'c_user')?.domain, '.facebook.com');
  assert.equal(stored.find(c => c.name === 'c_user')?.sameSite, 'None');
  assert.equal(stored.find(c => c.name === 'xs')?.domain, '.facebook.com');
  assert.equal(stored.find(c => c.name === 'datr')?.domain, '.facebook.com');
  assert.equal(stored.find(c => c.name === 'datr')?.sameSite, 'None');
  assert.equal(stored.find(c => c.name === 'fr')?.value, 'auth-host-fr');
  assert.equal(stored.find(c => c.name === '__Host-bm')?.domain, 'www.facebook.com');

  const secondPass = await repairHostOnlyPlatformCookies(session as never, 'FACEBOOK');
  assert.equal(secondPass, false);

  // Case B: .facebook.com already has auth cookie -> preserves newer .facebook.com fr while clearing host-only duplicate
  cleared.length = 0;
  stored = [
    { name: 'c_user', value: '61594169541646', domain: '.facebook.com', path: '/', expires: -1, secure: true, sameSite: 'None' },
    { name: 'c_user', value: '61594169541646', domain: 'www.facebook.com', path: '/', expires: -1, secure: true, sameSite: 'None' },
    { name: 'fr', value: 'newer-shared-fr', domain: '.facebook.com', path: '/', expires: 1900000000, secure: true, sameSite: 'None' },
    { name: 'fr', value: 'stale-host-fr', domain: 'www.facebook.com', path: '/', expires: 1900000000, secure: true },
  ];
  const repairedWithSharedAuth = await repairHostOnlyPlatformCookies(session as never, 'FACEBOOK');
  assert.equal(repairedWithSharedAuth, true);
  assert.equal(stored.find(c => c.name === 'fr')?.value, 'newer-shared-fr');
  assert.equal(stored.some(c => c.domain === 'www.facebook.com'), false);
});

test('isPlatformAuthenticated recovers from transient Patchright isVisible errors during navigation', async () => {
  let passwordChecks = 0;
  const makeSession = (failForever: boolean) => ({
    context: {
      cookies: async () => [{ name: 'c_user', value: '61594169541646', domain: '.facebook.com', path: '/' }],
    },
    page: {
      url: () => 'https://www.facebook.com/',
      waitForTimeout: async () => {},
      locator: (selector: string): any => ({
        first: () => ({
          isVisible: async () => {
            if (failForever) {
              throw new Error('locator.isVisible: value: expected boolean, got object');
            }
            if (selector.includes('password')) {
              passwordChecks += 1;
              if (passwordChecks === 1) {
                throw new Error('locator.isVisible: value: expected boolean, got object');
              }
              return false;
            }
            if (selector.includes('email')) return false;
            return selector.includes('navigation');
          },
        }),
      }),
    },
  });

  assert.equal(await isPlatformAuthenticated(makeSession(false) as never, 'FACEBOOK'), true);
  assert.equal(passwordChecks, 2);

  await assert.doesNotReject(async () => {
    assert.equal(await isPlatformAuthenticated(makeSession(true) as never, 'FACEBOOK'), false);
  });
});

test('runInteractiveLoginSession skips transient visibility check errors without crashing session or marking account ERROR', async () => {
  const original = Context.current;
  Context.current = () => ({ heartbeat: () => {}, cancelled: new Promise(() => {}) }) as unknown as Context;
  try {
    const accountStatuses: string[] = [];
    const sessionUpdates: Array<Record<string, unknown>> = [];
    let reads = 0;
    let navChecks = 0;
    const page = {
      url: () => 'https://www.facebook.com/',
      isClosed: () => false,
      goto: async () => {},
      waitForTimeout: async () => {},
      locator: (selector: string): any => ({
        first: () => ({
          waitFor: async () => {},
          isVisible: async () => {
            if (selector.includes('navigation')) {
              navChecks += 1;
              if (navChecks >= 2) {
                throw new Error('locator.isVisible: value: expected boolean, got object');
              }
              return true;
            }
            return false;
          },
        }),
      }),
    };
    const managedSession = {
      profileId: 'profile',
      slot: 0,
      context: {
        cookies: async () => [{ name: 'c_user', value: '61594169541646', domain: '.facebook.com', path: '/' }],
        addCookies: async () => {},
      },
      page,
      close: async () => {},
    };
    const prisma = {
      browserSession: {
        findUnique: async () => {
          reads += 1;
          if (reads > 1) {
            return {
              status: reads >= 5 ? 'CLOSING' : reads === 2 ? 'STARTING' : 'RUNNING',
              expiresAt: new Date(Date.now() + 60_000),
            };
          }
          return {
            id: 'session',
            mode: 'LOGIN',
            profileId: 'profile',
            profile: {
              id: 'profile',
              accountId: 'account',
              metadata: {},
              account: { status: 'READY', platform: 'FACEBOOK' },
            },
          };
        },
        update: async (input: { data: Record<string, unknown> }) => {
          sessionUpdates.push(input.data);
          return {};
        },
        updateMany: async () => ({ count: 1 }),
      },
      platformAccount: {
        update: async (input: { data: { status: string } }) => {
          accountStatuses.push(input.data.status);
        },
      },
      browserProfile: { update: async () => ({}) },
      workerSlot: { findUnique: async () => ({ id: 'slot' }), update: async () => ({}) },
      $transaction: async (operations: any[]) => Promise.all(operations),
    };
    const service = new LoginSessionActivities(
      prisma as never,
      { withLease: async (_: string, run: any) => run() } as never,
      { workerId: 'worker' } as never,
      { register: async () => {}, unregister: async () => {}, getPlatformPage: () => page } as never,
      { restore: async () => {}, capture: async () => {} } as never,
      {} as never,
      { get: (name: string) => name === 'remoteSessionPublicUrl' ? 'ws://localhost:3010' : true } as never,
      { openProfile: async () => managedSession } as never,
    );

    const result = await service.runInteractiveLoginSession({ sessionId: 'session' });
    assert.equal(result.status, 'CLOSED');
    assert.equal(accountStatuses.includes('ERROR'), false);
    assert.equal(sessionUpdates.some(update => update.status === 'CRASHED'), false);
  } finally {
    Context.current = original;
  }
});

test('real Chromium shares parsed Facebook cookies and repaired legacy host-only cookies with accountscenter.facebook.com', async () => {
  const root = await mkdtemp(join(tmpdir(), 'socio-fb-cookie-scope-'));
  const runtime = new BrowserRuntime(root, 1, Buffer.alloc(32, 7));
  try {
    const first = await runtime.openProfile({ profileId: 'parsed-scope', headless: true });
    const parsed = parseCookieInput('c_user=61594169541646; xs=fixture-xs', 'https://www.facebook.com/');
    await first.context.addCookies(parsed);
    const wwwCookies = await first.context.cookies('https://www.facebook.com/');
    const acCookies = await first.context.cookies('https://accountscenter.facebook.com/?entry_point=app_settings');
    assert.equal(wwwCookies.find(c => c.name === 'c_user')?.value, '61594169541646');
    assert.equal(acCookies.find(c => c.name === 'c_user')?.value, '61594169541646');
    assert.equal(acCookies.find(c => c.name === 'xs')?.value, 'fixture-xs');
    await first.close();

    const legacy = await runtime.openProfile({ profileId: 'legacy-host-only', headless: true });
    await legacy.context.addCookies([
      { name: 'c_user', value: '61594169541646', url: 'https://www.facebook.com/' },
      { name: 'xs', value: 'fixture-xs', url: 'https://www.facebook.com/' },
    ]);
    assert.equal(
      (await legacy.context.cookies('https://accountscenter.facebook.com/?entry_point=app_settings')).length,
      0,
    );

    const repaired = await repairHostOnlyPlatformCookies(legacy, 'FACEBOOK');
    assert.equal(repaired, true);

    const repairedWww = await legacy.context.cookies('https://www.facebook.com/');
    const repairedAc = await legacy.context.cookies('https://accountscenter.facebook.com/?entry_point=app_settings');
    assert.equal(repairedAc.find(c => c.name === 'c_user')?.value, '61594169541646');
    assert.equal(repairedAc.find(c => c.name === 'c_user')?.domain, '.facebook.com');
    assert.equal(repairedAc.find(c => c.name === 'xs')?.value, 'fixture-xs');
    assert.equal(repairedAc.find(c => c.name === 'xs')?.domain, '.facebook.com');
    assert.equal(repairedWww.some(c => c.domain === 'www.facebook.com'), false);
    await legacy.close();
  } finally {
    await runtime.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});

test('proxyLocaleEnvironment preserves coordinates and refreshProxyLocaleEnvironment falls back cleanly', async () => {
  assert.deepEqual(proxyLocaleEnvironment({
    status: 'HEALTHY',
    locale: 'en-US',
    languages: ['en-US', 'en'],
    timezoneId: 'America/Los_Angeles',
    latitude: 34.0522,
    longitude: -118.2437,
  }), {
    locale: 'en-US',
    languages: ['en-US', 'en'],
    timezoneId: 'America/Los_Angeles',
    source: 'proxy-ip',
    latitude: 34.0522,
    longitude: -118.2437,
  });

  const saved = {
    locale: 'en-US',
    languages: ['en-US', 'en'],
    timezoneId: 'America/New_York',
    source: 'proxy-ip' as const,
  };
  const refreshed = await refreshProxyLocaleEnvironment(
    { server: 'http://proxy.example:8080' },
    saved,
    async () => ({
      ip: '1.2.3.4',
      countryCode: 'US',
      timezoneId: 'America/Los_Angeles',
      latitude: 34.0522,
      longitude: -118.2437,
      ipType: 'RESIDENTIAL',
      locale: 'en-US',
      languages: ['en-US', 'en'],
    }),
  );
  assert.equal(refreshed.environment?.timezoneId, 'America/Los_Angeles');
  assert.equal(refreshed.environment?.latitude, 34.0522);
  assert.equal(refreshed.intelligence?.ipType, 'RESIDENTIAL');

  const fallback = await refreshProxyLocaleEnvironment(
    { server: 'http://proxy.example:8080' },
    saved,
    async () => { throw new Error('lookup down'); },
  );
  assert.deepEqual(fallback, { environment: saved });
});

test('isPlatformChallenged skips body.innerText on large DOMs while still detecting dialogs and short interstitials', async () => {
  let innerTextReads = 0;
  let mockBodyText = 'x'.repeat(8_001);
  let mockDialogs: Array<{ innerText: string; getClientRects: () => number[] }> = [];

  const session = {
    profileId: 'profile',
    slot: 0,
    page: {
      url: () => 'https://www.facebook.com/',
      locator: () => ({ first: () => ({ isVisible: async () => false }) }),
      evaluate: async (fn: (platformName?: string) => unknown, platformName?: string) => {
        const previousDocument = (globalThis as { document?: unknown }).document;
        const previousWindow = (globalThis as { window?: unknown }).window;
        (globalThis as { window?: unknown }).window = {
          getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
        };
        (globalThis as { document?: unknown }).document = {
          title: 'Facebook',
          querySelectorAll: () => mockDialogs,
          body: {
            get textContent() { return mockBodyText; },
            get innerText() { innerTextReads += 1; return mockBodyText; },
          },
        };
        try {
          return fn(platformName);
        } finally {
          (globalThis as { document?: unknown }).document = previousDocument;
          (globalThis as { window?: unknown }).window = previousWindow;
        }
      },
    },
  };

  assert.equal(await isPlatformChallenged(session as never, 'FACEBOOK'), false);
  assert.equal(innerTextReads, 0);

  mockDialogs = [{ innerText: 'Security check required', getClientRects: () => [1] }];
  assert.equal(await isPlatformChallenged(session as never, 'FACEBOOK'), true);
  assert.equal(innerTextReads, 0);

  mockDialogs = [];
  mockBodyText = 'Verify to continue';
  assert.equal(await isPlatformChallenged(session as never, 'FACEBOOK'), true);
  assert.equal(innerTextReads, 1);
});
