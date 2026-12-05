import assert from 'node:assert/strict';
import test from 'node:test';
import type { PlatformAction } from '@socio/contracts';
import type { BrowserPage, PlatformSession } from '@socio/platform-core';
import { advanceTikTokForYouFeed, attachTikTokMessageMedia, commentTikTokVideos, createTikTokFixtureSearchProvider, enterTikTokRoot, likeTikTokComments, openTikTokFollowerMessageComposer, openTikTokHomeFeed, replyTikTokComments, solveVisibleTikTokRotateCaptcha } from './tiktok-automation';
import { InstagramAdapter, isTikTokCampaignComplete, TikTokAdapter, XAdapter } from './web-platform-adapters';

const accountId = '00000000-0000-4000-8000-000000000002';

test('TikTok Home flow uses Ctrl+R instead of clicking For You', async () => {
  const keys: string[] = [];
  let forYouClicks = 0;
  const page = {
    url: () => 'https://www.tiktok.com/en',
    title: async () => 'TikTok',
    goto: async () => undefined,
    waitForTimeout: async () => undefined,
    keyboard: { press: async (key: string) => { keys.push(key); } },
    locator: (selector: string) => selector.includes('For You')
      ? { count: async () => 1, isVisible: async () => true, click: async () => { forYouClicks += 1; } }
      : { count: async () => 0 },
    evaluate: async (pageFunction: () => unknown) => {
      const source = pageFunction.toString();
      if (source.includes('readyState') && source.includes('timeOrigin')) {
        return { readyState: 'complete', href: 'https://www.tiktok.com/en', timeOrigin: keys.length + 1 };
      }
      return false;
    },
  };

  await openTikTokHomeFeed(page as never, { scrollAfterClick: false });

  assert.deepEqual(keys, ['Control+R']);
  assert.equal(forYouClicks, 0);
});

test('TikTok random comment advances only after the visible feed video changes', async () => {
  const keys: string[] = [];
  let signature = 'video-1';
  const page = {
    url: () => 'https://www.tiktok.com/en',
    title: async () => 'TikTok',
    goto: async () => undefined,
    waitForTimeout: async () => undefined,
    keyboard: {
      press: async (key: string) => {
        keys.push(key);
        if (key === 'ArrowDown') signature = 'video-2';
      },
    },
    locator: () => ({ count: async () => 0 }),
    evaluate: async (pageFunction: () => unknown) => {
      const source = pageFunction.toString();
      if (source.includes('intersectionArea')) return signature;
      return { moved: false, top: 0, height: 0 };
    },
  };

  assert.equal(await advanceTikTokForYouFeed(page as never), true);
  assert.deepEqual(keys, ['Escape', 'ArrowDown']);
});

test('TikTok campaign completion requires every requested action', () => {
  assert.equal(isTikTokCampaignComplete({ sent: 1, requested: 2 }, 'sent'), false);
  assert.equal(isTikTokCampaignComplete({ totalSent: 1, totalRequested: 2, sent: 1 }, 'sent'), false);
  assert.equal(isTikTokCampaignComplete({ totalSent: 2, totalRequested: 2, sent: 1 }, 'sent'), true);
  assert.equal(isTikTokCampaignComplete({ liked: 1, requested: 2 }, 'liked'), false);
  assert.equal(isTikTokCampaignComplete({ liked: 2, requested: 2 }, 'liked'), true);
});

test('TikTok message media activates the current DM media button and handles its file chooser', async () => {
  let mediaButtonClicks = 0;
  let sendMediaClicks = 0;
  let beforeUploadCalls = 0;
  let uploadedFileName: string | undefined;
  let mediaSelected = false;
  const emptyLocator = { count: async () => 0 };
  const mediaButton = {
    count: async () => 1,
    click: async () => { mediaButtonClicks += 1; },
  };
  const sendMediaButton = {
    count: async () => mediaSelected ? 1 : 0,
    isVisible: async () => mediaSelected,
    click: async () => { sendMediaClicks += 1; mediaSelected = false; },
  };
  const page = {
    locator: (selector: string) => selector.includes('dm-new-send-media-btn')
      ? sendMediaButton
      : selector.includes('dm-new-media-btn') ? mediaButton : emptyLocator,
    waitForEvent: async (event: string) => {
      assert.equal(event, 'filechooser');
      return {
        setFiles: async (files: Array<{ name: string }>) => { uploadedFileName = files[0]?.name; mediaSelected = true; },
      };
    },
    waitForTimeout: async () => undefined,
  };

  await attachTikTokMessageMedia(page as never, [
    { name: 'campaign-image.png', mimeType: 'image/png', buffer: Buffer.from('image') },
  ], async () => { beforeUploadCalls += 1; });

  assert.equal(mediaButtonClicks, 1);
  assert.equal(sendMediaClicks, 1);
  assert.equal(beforeUploadCalls, 1);
  assert.equal(uploadedFileName, 'campaign-image.png');
});

test('TikTok follower inbox opens the collected profile URL directly and clicks its Message button', async () => {
  const targetProfileUrl = 'https://www.tiktok.com/@target.user';
  const navigations: string[] = [];
  let currentUrl = 'about:blank';
  let messageClicks = 0;
  const emptyLocator = { count: async () => 0 };
  const profileSignal = { count: async () => 1 };
  const messageButton = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { messageClicks += 1; },
  };
  const page = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url: string) => { navigations.push(url); currentUrl = url; },
    waitForTimeout: async () => undefined,
    locator: (selector: string) => selector === 'a[href*="/followers"]'
      ? profileSignal
      : selector === '[data-e2e="message-button"]' ? messageButton : emptyLocator,
  };

  await openTikTokFollowerMessageComposer(page as never, targetProfileUrl);

  assert.deepEqual(navigations, [targetProfileUrl]);
  assert.equal(messageClicks, 1);
  assert.equal(navigations.some((url) => url.includes('/search')), false);
});

test('TikTok profile navigation retries an HTTP response failure once with Ctrl+R', async () => {
  const targetProfileUrl = 'https://www.tiktok.com/@lethanhhh811';
  const navigations: string[] = [];
  const keyboardPresses: string[] = [];
  let currentUrl = 'about:blank';
  let messageClicks = 0;
  const emptyLocator = { count: async () => 0 };
  const profileSignal = { count: async () => 1 };
  const messageButton = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { messageClicks += 1; },
  };
  const page = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url: string) => {
      navigations.push(url);
      currentUrl = url;
      throw new Error('page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE');
    },
    waitForTimeout: async () => undefined,
    waitForLoadState: async () => undefined,
    keyboard: { press: async (key: string) => { keyboardPresses.push(key); } },
    evaluate: async (pageFunction: () => unknown) => {
      const source = pageFunction.toString();
      if (source.includes('readyState') && source.includes('href')) {
        return { readyState: 'complete', href: currentUrl, timeOrigin: 123 };
      }
      return false;
    },
    locator: (selector: string) => selector === 'a[href*="/followers"]'
      ? profileSignal
      : selector === '[data-e2e="message-button"]' ? messageButton : emptyLocator,
  };

  await openTikTokFollowerMessageComposer(page as never, targetProfileUrl);

  assert.deepEqual(navigations, [targetProfileUrl]);
  assert.deepEqual(keyboardPresses, ['Control+R']);
  assert.equal(messageClicks, 1);
});

test('TikTok fixture search is deterministic and does not require a browser page', async () => {
  const provider = createTikTokFixtureSearchProvider('success');
  const videos = await provider.search('du lịch', 2);

  assert.equal(videos.length, 2);
  assert.equal(videos[0]?.username, '@socio_fixture');
  assert.match(videos[0]?.videoUrl ?? '', /\/video\/1000000000000000001$/);
  assert.equal(videos[0]?.description, '[fixture] du lịch');
});

test('TikTok fixture challenge is surfaced as a verification result', async () => {
  const adapter = new TikTokAdapter({
    searchProvider: createTikTokFixtureSearchProvider('challenge'),
  });
  const action: PlatformAction = {
    platform: 'TIKTOK',
    accountId,
    action: 'SEARCH_TIKTOK_VIDEOS',
    payload: { name: 'Fixture challenge', query: 'test', maxVideos: 1 },
  };

  const result = await adapter.execute(action, session(fakePage('about:blank')));

  assert.equal(result.ok, false);
  assert.equal(result.data?.requiresAction, true);
  assert.equal(result.data?.accountChallenged, true);
});

test('TikTok rotate solver sends the two rendered images and drags the native slider', async () => {
  let solved = false;
  const mouseEvents: string[] = [];
  const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
  const locatorFor = (selector: string) => {
    const isOutside = selector.includes('#captcha-verify-image')
      || selector.includes('captcha_verify_img:not')
      || selector.includes('img')
      || selector.includes('canvas');
    const isInside = selector.includes('captcha_verify_img_slide') || (selector.includes('captcha') && !isOutside);
    const isTrack = selector.includes('slidebar');
    const isHandle = selector.includes('drag-icon');
    const active = isInside || isOutside || isTrack || isHandle;
    const candidate = {
      count: async () => active ? 1 : 0,
      nth: () => candidate,
      isVisible: async () => active && !solved,
      screenshot: async () => Buffer.from(isInside ? 'inside' : 'outside'),
      boundingBox: async () => isTrack ? box(100, 300, 300, 40) : isHandle ? box(100, 300, 40, 40) : box(100, 100, isInside ? 160 : 240, isInside ? 160 : 240),
    };
    return candidate;
  };
  const page = {
    url: () => 'https://www.tiktok.com/login',
    title: async () => 'TikTok',
    goto: async () => undefined,
    locator: locatorFor,
    evaluate: async () => solved ? { bodyText: '', challengeNode: false } : { bodyText: 'captcha', challengeNode: true },
    waitForTimeout: async () => undefined,
    mouse: {
      move: async () => { mouseEvents.push('move'); },
      down: async () => { mouseEvents.push('down'); },
      up: async () => { mouseEvents.push('up'); solved = true; },
    },
  } as unknown as BrowserPage & { evaluate: (pageFunction: (() => unknown) | string) => Promise<unknown> };

  let receivedImages: readonly [string, string] | undefined;
  const result = await solveVisibleTikTokRotateCaptcha(page as never, {
    solveRotate: async (images) => { receivedImages = images; return 0.5; },
  });

  assert.equal(result.solved, true);
  assert.deepEqual(receivedImages, [Buffer.from('inside').toString('base64'), Buffer.from('outside').toString('base64')]);
  assert.equal(mouseEvents[0], 'move');
  assert.equal(mouseEvents.includes('down'), true);
  assert.equal(mouseEvents.at(-1), 'up');
});

for (const [adapter, loginUrl] of [
  [new InstagramAdapter(), 'https://www.instagram.com/accounts/login/'],
  [new XAdapter(), 'https://x.com/i/flow/login'],
  [new TikTokAdapter(), 'https://www.tiktok.com/login'],
] as const) {
  test(`${adapter.platform} health check recognizes login state`, async () => {
    const action: PlatformAction = {
      platform: adapter.platform,
      accountId,
      action: 'HEALTH_CHECK',
      payload: {},
    };
    const result = await adapter.execute(action, session(fakePage(loginUrl)));
    assert.equal(result.ok, false);
    assert.equal(result.data?.loginRequired, true);
  });
}

test('TikTok health check starts at the English entry and does not force a login route', async () => {
  const targets: string[] = [];
  let currentUrl = 'about:blank';
  const page: BrowserPage = {
    url: () => currentUrl,
    title: async () => 'Login',
    goto: async (url) => {
      targets.push(url);
      currentUrl = url;
    },
    locator: (selector) => ({ count: async () => selector.includes('/login') ? 1 : 0 }),
  };
  const action: PlatformAction = {
    platform: 'TIKTOK',
    accountId,
    action: 'HEALTH_CHECK',
    payload: {},
  };

  const result = await new TikTokAdapter().execute(action, session(page));

  assert.equal(result.ok, false);
  assert.equal(result.data?.loginRequired, true);
  assert.deepEqual(targets, ['https://www.tiktok.com/en']);
});

test('TikTok campaign entry keeps a completed English page when goto reports a late timeout', async () => {
  const targets: string[] = [];
  let currentUrl = 'about:blank';
  const page = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url: string) => {
      targets.push(url);
      currentUrl = url;
      throw new Error('page.goto: Timeout 60000ms exceeded while waiting until commit');
    },
    waitForLoadState: async () => new Promise<void>(() => undefined),
    waitForTimeout: async () => {},
    locator: () => ({ count: async () => 0 }),
    evaluate: async (pageFunction: () => unknown) => {
      const source = pageFunction.toString();
      if (source.includes('readyState') && source.includes('href')) {
        return { readyState: 'complete', href: currentUrl, timeOrigin: 123 };
      }
      return false;
    },
  };

  await enterTikTokRoot(page as never);

  assert.deepEqual(targets, ['https://www.tiktok.com/en']);
  assert.equal(currentUrl, 'https://www.tiktok.com/en');
});

test('TikTok search returns bounded metadata without requiring an external-action approval', async () => {
  let currentUrl = 'about:blank';
  let searchInputVisible = false;
  let gotItVisible = true;
  const events: string[] = [];
  const gotItButton = {
    count: async () => 1,
    textContent: async () => gotItVisible ? 'Got it' : null,
    isVisible: async () => gotItVisible,
    click: async () => { gotItVisible = false; events.push('dismiss-got-it'); },
  };
  const forYouLabel = {
    count: async () => 1,
    textContent: async () => 'For You',
    isVisible: async () => false,
  };
  const forYouButton = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { events.push('click-for-you'); },
  };
  const navSearch = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { events.push('click-search'); searchInputVisible = true; },
  };
  const searchInput = {
    count: async () => 1,
    isVisible: async () => searchInputVisible,
    click: async () => { events.push('focus-search'); },
    fill: async (value: string) => { events.push(`fill:${value}`); },
    press: async (key: string) => { events.push(`press:${key}`); currentUrl = 'https://www.tiktok.com/search/video?q=du%20l%E1%BB%8Bch'; },
  };
  let searchNavigationAttempts = 0;
  const page: BrowserPage = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url: string) => {
      events.push(`goto:${url}`);
      currentUrl = url;
      if (url.includes('/search/video') && searchNavigationAttempts++ === 0) {
        throw new Error(`page.goto: net::ERR_ABORTED at ${url}`);
      }
    },
    locator: (selector: string) => selector === 'button' ? gotItButton : selector.includes('TUXButton-label') ? forYouLabel : selector.includes('aria-label="For You"') ? forYouButton : selector.includes('nav-search') ? navSearch : selector.includes('search-user-input') ? searchInput : { count: async () => 0 },
    evaluate: async () => [{
      videoUrl: 'https://www.tiktok.com/@creator/video/1234567890123456789',
      videoId: '1234567890123456789',
      username: '@creator',
      description: 'du lịch',
      likes: 120,
      views: 2_000,
      comments: 8,
    }],
  } as unknown as BrowserPage & { evaluate: (pageFunction: (() => unknown) | string) => Promise<unknown> };
  const action: PlatformAction = {
    platform: 'TIKTOK', accountId, action: 'SEARCH_TIKTOK_VIDEOS',
    payload: { name: 'Search test', query: 'du lịch', maxVideos: 1 },
  };

  const result = await new TikTokAdapter().execute(action, session(page));

  assert.equal(result.ok, true);
  assert.equal(result.data?.count, 1);
  assert.equal((result.data?.videos as Array<{ videoId: string }>)[0]?.videoId, '1234567890123456789');
  assert.equal(events[0], 'goto:https://www.tiktok.com/en');
  assert.equal(events.some((event) => event.includes('/foryou')), false);
  assert.equal(events.some((event) => event.includes('click-for-you')), false);
});

test('TikTok search fails closed when TikTok returns no data without an explicit empty state', async () => {
  let currentUrl = 'about:blank';
  const forYouLabel = {
    count: async () => 1,
    textContent: async () => 'For You',
    click: async () => undefined,
  };
  const searchInput = {
    count: async () => 1,
    click: async () => undefined,
    fill: async () => undefined,
    press: async () => { currentUrl = 'https://www.tiktok.com/search/video?q=%C3%A1o%20kho%C3%A1c%20nam'; },
  };
  const page: BrowserPage = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url: string) => { currentUrl = url; },
    locator: (selector: string) => selector.includes('TUXButton-label') ? forYouLabel : selector.includes('search-user-input') ? searchInput : { count: async () => 0 },
    evaluate: async (pageFunction: (() => unknown) | string) => {
      if (typeof pageFunction === 'function' && pageFunction.toString().includes('bodyText')) {
        return { bodyText: '', htmlText: '', challengeNode: false };
      }
      return [];
    },
  } as unknown as BrowserPage & { evaluate: (pageFunction: (() => unknown) | string) => Promise<unknown> };
  const action: PlatformAction = {
    platform: 'TIKTOK', accountId, action: 'SEARCH_TIKTOK_VIDEOS',
    payload: { name: 'Search challenge', query: 'áo khoác nam', maxVideos: 5 },
  };

  const result = await new TikTokAdapter().execute(action, session(page));

  assert.equal(result.ok, false);
  assert.equal(result.data?.requiresAction, true);
  assert.equal(result.data?.accountChallenged, true);
  assert.match(String(result.data?.reason), /BDTuring|xác minh/i);
});

test('TikTok view filters do not treat an unavailable view metric as a match', async () => {
  let currentUrl = 'about:blank';
  const forYouLabel = {
    count: async () => 1,
    textContent: async () => 'For You',
    click: async () => undefined,
  };
  const searchInput = {
    count: async () => 1,
    click: async () => undefined,
    fill: async () => undefined,
    press: async () => { currentUrl = 'https://www.tiktok.com/search/video?q=du%20l%E1%BB%8Bch'; },
  };
  const page: BrowserPage = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url: string) => { currentUrl = url; },
    locator: (selector: string) => selector.includes('TUXButton-label') ? forYouLabel : selector.includes('search-user-input') ? searchInput : { count: async () => 0 },
    evaluate: async () => [{ videoUrl: 'https://www.tiktok.com/@creator/video/1234567890123456789', likes: 120 }],
  } as unknown as BrowserPage & { evaluate: (pageFunction: (() => unknown) | string) => Promise<unknown> };
  const action: PlatformAction = {
    platform: 'TIKTOK', accountId, action: 'SEARCH_TIKTOK_VIDEOS',
    payload: { name: 'Search filter', query: 'du lịch', maxVideos: 1, minViews: 1 },
  };

  const result = await new TikTokAdapter().execute(action, session(page));

  assert.equal(result.ok, true);
  assert.equal(result.data?.count, 0);
});

test('TikTok live comment refuses to run without the worker approval hook', async () => {
  let currentUrl = 'about:blank';
  let editorValue = '';
  const fakeLocator = {
    count: async () => 1,
    first: () => fakeLocator,
    fill: async (value: string) => { editorValue = value; },
    textContent: async () => editorValue,
    click: async () => undefined,
  };
  const page: BrowserPage = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url) => { currentUrl = url; },
    locator: (selector) => selector.includes('contenteditable')
      || selector.includes('comment-input')
      || selector.includes('comment-post')
      ? fakeLocator
      : { count: async () => 0 },
  };
  const action: PlatformAction = {
    platform: 'TIKTOK', accountId, action: 'COMMENT_TIKTOK_VIDEOS',
    payload: { name: 'Comment test', videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'], text: 'Xin chào', intervalSeconds: 120, maxVideos: 1 },
  };

  const result = await new TikTokAdapter().execute(action, session(page));

  assert.equal(result.ok, false);
  assert.equal(result.data?.sent, 0);
  assert.match(String((result.data?.failures as Array<{ reason: string }>)[0]?.reason), /approved task execution context/i);
  assert.equal((result.data?.report as { entries?: Array<{ status?: string; videoUrl?: string }> })?.entries?.[0]?.status, 'FAILED');
  assert.equal((result.data?.report as { entries?: Array<{ status?: string; videoUrl?: string }> })?.entries?.[0]?.videoUrl, action.payload.videoUrls[0]);
});

test('TikTok comment skips a video reserved by an earlier campaign without counting it as complete', async () => {
  const videoUrl = 'https://www.tiktok.com/@creator/video/1234567890123456789';
  let navigations = 0;
  const page: BrowserPage = {
    url: () => 'https://www.tiktok.com/en',
    title: async () => 'TikTok',
    goto: async () => { navigations += 1; },
    locator: () => ({ count: async () => 0 }),
  };
  const progress: Array<Record<string, unknown>> = [];
  const result = await commentTikTokVideos({
    ...session(page),
    reserveTikTokTarget: async () => false,
    recordActionProgress: async entry => { progress.push(entry); },
  }, { videoUrls: [videoUrl], text: 'Xin chào', maxVideos: 1 });

  assert.equal(result.requested, 1);
  assert.equal(result.sent, 0);
  assert.match(String(result.reason), /campaign trước comment/i);
  assert.equal(navigations, 0);
  assert.equal(progress[0]?.status, 'SKIPPED');
});

test('TikTok reply keeps the configured target and reports why no comment was replied to', async () => {
  let currentUrl = 'about:blank';
  const page: BrowserPage = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url) => { currentUrl = url; },
    locator: () => ({ count: async () => 0 }),
  };

  const result = await replyTikTokComments(
    session(page),
    {
      videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'],
      text: 'Xin chào',
      maxReplies: 2,
    },
  );

  assert.equal(result.requested, 2);
  assert.equal(result.sent, 0);
  assert.equal(result.reason, 'Không mở được danh sách comment TikTok');
  assert.match(String((result.failures as string[])[0]), /Không mở được danh sách comment TikTok/);
  const entry = (result.report as { entries?: Array<{ status?: string; reason?: string; videoUrl?: string }> }).entries?.[0];
  assert.equal(entry?.status, 'FAILED');
  assert.equal(entry?.reason, 'Không mở được danh sách comment TikTok');
  assert.equal(entry?.videoUrl, 'https://www.tiktok.com/@creator/video/1234567890123456789');
});

test('TikTok reply with zero sends is a failed action, not a successful task', async () => {
  const page: BrowserPage = {
    url: () => 'https://www.tiktok.com/@creator/video/1234567890123456789',
    title: async () => 'TikTok',
    goto: async () => undefined,
    locator: () => ({ count: async () => 0 }),
  };
  const action: PlatformAction = {
    platform: 'TIKTOK',
    accountId,
    action: 'REPLY_TIKTOK_COMMENTS',
    payload: {
      name: 'Reply test',
      videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'],
      text: 'Xin chào',
      intervalSeconds: 120,
      maxReplies: 2,
    },
  };

  const result = await new TikTokAdapter().execute(action, session(page));

  assert.equal(result.ok, false);
  assert.equal(result.data?.sent, 0);
  assert.equal(result.data?.requested, 2);
  assert.equal(result.data?.reason, 'Không mở được danh sách comment TikTok');
});

test('TikTok reply reports a single reload-aware error when a video still returns HTTP 403', async () => {
  let reloadAttempts = 0;
  const videoUrl = 'https://www.tiktok.com/@usaclips32/video/7671995025307225375';
  const reloadButton = {
    count: async () => 1,
    nth: () => ({
      isVisible: async () => true,
      isEnabled: async () => true,
      click: async () => { reloadAttempts += 1; throw new Error('reload click failed'); },
    }),
  };
  const page: BrowserPage = {
    url: () => 'chrome-error://chromewebdata/',
    title: async () => 'HTTP ERROR 403',
    goto: async () => { throw new Error(`page.goto: net::ERR_HTTP_RESPONSE_CODE_FAILURE at ${videoUrl}`); },
    locator: (selector) => selector === '#reload-button' ? reloadButton : { count: async () => 0 },
  };

  const result = await replyTikTokComments(
    session(page),
    { videoUrls: [videoUrl], text: 'Xin chào', maxReplies: 3 },
  );

  assert.equal(reloadAttempts, 1);
  assert.equal(result.requested, 3);
  assert.equal(result.sent, 0);
  assert.match(String(result.reason), /đã thử Reload.*HTTP 403.*7671995025307225375/i);
  assert.equal((result.failures as string[]).length, 1);
  assert.equal((result.report as { entries: Array<{ reason?: string }> }).entries.length, 1);
});

test('TikTok reply opens the comment drawer before looking for reply controls', async () => {
  let commentsOpen = false;
  let openerClicks = 0;
  const replyButton = {
    count: async () => commentsOpen ? 1 : 0,
    nth: () => replyButton,
    isVisible: async () => commentsOpen,
    click: async () => undefined,
  };
  const opener = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { commentsOpen = true; openerClicks += 1; },
  };
  const drawer = {
    count: async () => commentsOpen ? 1 : 0,
    isVisible: async () => commentsOpen,
  };
  const page: BrowserPage = {
    url: () => 'https://www.tiktok.com/@creator/video/1234567890123456789',
    title: async () => 'TikTok',
    goto: async () => undefined,
    locator: (selector: string) => {
      if (selector.includes('comment-reply') || selector.includes('aria-label*="Reply"') || selector.includes('has-text("Reply")')) return replyButton;
      if (selector.includes('comment-icon')) return opener;
      if (selector.includes('comment-list') || selector.includes('comment-container') || selector.includes('comment-panel') || selector.includes('comment-input')) return drawer;
      return { count: async () => 0 };
    },
  };

  const result = await replyTikTokComments(
    session(page),
    {
      videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'],
      text: 'Xin chào',
      maxReplies: 1,
    },
  );

  assert.equal(openerClicks, 1);
  assert.equal(result.requested, 1);
  assert.equal(result.sent, 0);
  assert.notEqual(result.reason, 'Không tìm thấy comment TikTok có thể reply.');
});

test('TikTok reply fills the reply editor and presses Enter instead of falling back to the main comment box', async () => {
  let commentsOpen = false;
  let replyOpened = false;
  let replyText = '';
  let posted = false;
  let openerClicks = 0;
  const replyButton = {
    count: async () => commentsOpen ? 1 : 0,
    nth: () => replyButton,
    isVisible: async () => commentsOpen,
    click: async () => { replyOpened = true; },
  };
  const opener = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { commentsOpen = true; openerClicks += 1; },
  };
  const drawer = {
    count: async () => commentsOpen ? 1 : 0,
    isVisible: async () => commentsOpen,
  };
  const replyEditor = {
    count: async () => replyOpened ? 1 : 0,
    nth: () => replyEditor,
    isVisible: async () => replyOpened,
    click: async () => undefined,
    fill: async (value: string) => { replyText = value; },
    inputValue: async () => replyText,
    press: async (key: string) => { if (key === 'Enter') posted = true; },
  };
  const postedComment = {
    count: async () => posted ? 1 : 0,
    nth: () => postedComment,
    isVisible: async () => posted,
    innerText: async () => 'Xin chào reply',
  };
  const page: BrowserPage = {
    url: () => 'https://www.tiktok.com/@creator/video/1234567890123456789',
    title: async () => 'TikTok',
    goto: async () => undefined,
    waitForTimeout: async () => undefined,
    locator: (selector: string) => {
      if (selector.includes('contenteditable') || selector.includes('data-e2e="comment-reply-text"')) return replyEditor;
      if (selector.includes('comment-reply') || selector.includes('aria-label*="Reply"') || selector.includes('has-text("Reply")')) return replyButton;
      if (selector.includes('comment-icon')) return opener;
      if (selector.includes('comment-list') || selector.includes('comment-container') || selector.includes('comment-panel') || selector.includes('comment-input')) return drawer;
      if (selector.includes('data-placeholder') || selector.includes('placeholder*="Add a reply"') || selector.includes('placeholder*="reply"') || selector.includes('aria-label*="Add a reply"') || selector.includes('aria-label*="reply"')) return replyEditor;
      if (selector.includes('comment-text') || selector.includes('comment-content') || selector.includes('comment-level')) return postedComment;
      return { count: async () => 0 };
    },
  };

  const result = await replyTikTokComments(
    { ...session(page), beforeExternalAction: async () => undefined },
    {
      videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'],
      text: 'Xin chào reply',
      maxReplies: 1,
    },
  );

  assert.equal(openerClicks, 1);
  assert.equal(replyText, 'Xin chào reply');
  assert.equal(posted, true);
  assert.equal(result.sent, 1);
  assert.equal(result.reason, undefined);
});

test('TikTok reply resolves the real DraftEditor contenteditable behind the Add a reply placeholder', async () => {
  let commentsOpen = false;
  let replyOpened = false;
  let draftEditorMarked = false;
  let replyText = '';
  let posted = false;
  const replyButton = {
    count: async () => commentsOpen ? 1 : 0,
    nth: () => replyButton,
    isVisible: async () => commentsOpen,
    click: async () => { replyOpened = true; },
  };
  const opener = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { commentsOpen = true; },
  };
  const drawer = {
    count: async () => commentsOpen ? 1 : 0,
    isVisible: async () => commentsOpen,
  };
  const draftEditor = {
    count: async () => replyOpened && draftEditorMarked ? 1 : 0,
    nth: () => draftEditor,
    isVisible: async () => replyOpened && draftEditorMarked,
    click: async () => undefined,
    fill: async (value: string) => { replyText = value; },
    inputValue: async () => replyText,
    press: async (key: string) => { if (key === 'Enter') posted = true; },
  };
  const postedComment = {
    count: async () => posted ? 1 : 0,
    nth: () => postedComment,
    isVisible: async () => posted,
    innerText: async () => 'Draft reply',
  };
  const page = {
    url: () => 'https://www.tiktok.com/@creator/video/1234567890123456789',
    title: async () => 'TikTok',
    goto: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async <T, A = unknown>(pageFunction: ((arg?: A) => T) | string, arg?: A) => {
      if (arg !== undefined) return false as T;
      if (replyOpened && typeof pageFunction === 'function' && pageFunction.toString().includes('DraftEditor-root')) {
        draftEditorMarked = true;
        return true as T;
      }
      return false as T;
    },
    locator: (selector: string) => {
      if (selector.includes('contenteditable') || selector.includes('data-e2e="comment-reply-text"')) return draftEditor;
      if (selector === '[data-socio-active-reply-editor="true"]') return draftEditor;
      if (selector.includes('comment-reply') || selector.includes('aria-label*="Reply"') || selector.includes('has-text("Reply")')) return replyButton;
      if (selector.includes('comment-icon')) return opener;
      if (selector.includes('comment-list') || selector.includes('comment-container') || selector.includes('comment-panel') || selector.includes('comment-input')) return drawer;
      if (selector.includes('comment-text') || selector.includes('comment-content') || selector.includes('comment-level')) return postedComment;
      return { count: async () => 0 };
    },
  } as unknown as BrowserPage;

  const result = await replyTikTokComments(
    { ...session(page), beforeExternalAction: async () => undefined },
    {
      videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'],
      text: 'Draft reply',
      maxReplies: 1,
    },
  );

  assert.equal(draftEditorMarked, true);
  assert.equal(replyText, 'Draft reply');
  assert.equal(posted, true);
  assert.equal(result.sent, 1);
});

test('TikTok reply keeps each click bound to its own in-viewport editor without scrolling between visible rows', async () => {
  let commentsOpen = false;
  let activeEditor = -1;
  let postedCount = 0;
  let scrollCount = 0;
  const buttonClicks: number[] = [];
  const editorFills: number[] = [];
  const editorValues = ['', ''];

  const makeReplyButton = (index: number) => ({
    count: async () => commentsOpen ? 2 : 0,
    nth: (next: number) => makeReplyButton(next),
    isVisible: async () => commentsOpen,
    click: async () => { activeEditor = index; buttonClicks.push(index); },
  });
  const replyButtons = makeReplyButton(0);
  const opener = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { commentsOpen = true; },
  };
  const drawer = {
    count: async () => commentsOpen ? 1 : 0,
    isVisible: async () => commentsOpen,
  };
  const makeReplyEditor = (index: number) => ({
    count: async () => 2,
    nth: (next: number) => makeReplyEditor(next),
    // TikTok can keep the old editor visible in the DOM after it is clipped
    // out of the scrollable drawer. Only the editor opened by the latest
    // Reply click intersects the real viewport.
    isVisible: async () => true,
    evaluate: async () => index === activeEditor,
    click: async () => undefined,
    fill: async (value: string) => {
      editorValues[index] = value;
      editorFills.push(index);
    },
    inputValue: async () => editorValues[index],
    press: async (key: string) => {
      if (key === 'Enter' && index === activeEditor) {
        postedCount += 1;
        activeEditor = -1;
      }
    },
  });
  const replyEditors = makeReplyEditor(0);
  const postedComment = {
    count: async () => postedCount,
    nth: () => postedComment,
    isVisible: async () => postedCount > 0,
    innerText: async () => 'Xin chào reply',
  };
  const page = {
    url: () => 'https://www.tiktok.com/@creator/video/1234567890123456789',
    title: async () => 'TikTok',
    goto: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async <T, A = unknown>(pageFunction: ((arg?: A) => T) | string, arg?: A) => {
      if (arg !== undefined) return false as T;
      if (typeof pageFunction === 'function' && pageFunction.toString().includes('scrollBy')) scrollCount += 1;
      return false as T;
    },
    locator: (selector: string) => {
      if (selector.includes('contenteditable')
        || selector.includes('data-placeholder')
        || selector.includes('placeholder*="Add a reply"')
        || selector.includes('placeholder*="reply"')
        || selector.includes('aria-label*="Add a reply"')
        || selector.includes('aria-label*="reply"')) return replyEditors;
      if (selector.includes('comment-reply')
        || selector.includes('data-e2e*="reply" i][data-e2e*="comment"')
        || selector.includes('aria-label*="Reply"')
        || selector.includes('has-text("Reply")')) return replyButtons;
      if (selector.includes('comment-icon')) return opener;
      if (selector.includes('comment-list') || selector.includes('comment-container') || selector.includes('comment-panel') || selector.includes('comment-input')) return drawer;
      if (selector.includes('comment-text') || selector.includes('comment-content') || selector.includes('comment-level')) return postedComment;
      return { count: async () => 0 };
    },
  } as unknown as BrowserPage;

  const result = await replyTikTokComments(
    { ...session(page), beforeExternalAction: async () => undefined },
    {
      videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'],
      text: 'Xin chào reply',
      maxReplies: 2,
    },
  );

  assert.deepEqual(buttonClicks, [0, 1]);
  assert.deepEqual(editorFills, [0, 1]);
  assert.equal(scrollCount, 0);
  assert.equal(postedCount, 2);
  assert.equal(result.sent, 2);
});

test('TikTok reply scrolls the comment drawer to reach the next reply row', async () => {
  let commentsOpen = false;
  let replyOpened = false;
  let postedCount = 0;
  let scrollCount = 0;
  const replyButton = {
    count: async () => commentsOpen ? 1 : 0,
    nth: () => replyButton,
    isVisible: async () => commentsOpen,
    click: async () => { replyOpened = true; },
  };
  const opener = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { commentsOpen = true; },
  };
  const drawer = {
    count: async () => commentsOpen ? 1 : 0,
    isVisible: async () => commentsOpen,
  };
  const replyEditor = {
    count: async () => replyOpened ? 1 : 0,
    nth: () => replyEditor,
    isVisible: async () => replyOpened,
    click: async () => undefined,
    fill: async () => undefined,
    inputValue: async () => 'Xin chào reply',
    press: async (key: string) => { if (key === 'Enter') { postedCount += 1; replyOpened = false; } },
  };
  const postedComment = {
    count: async () => postedCount,
    nth: () => postedComment,
    isVisible: async () => postedCount > 0,
    innerText: async () => 'Xin chào reply',
  };
  const page = {
    url: () => 'https://www.tiktok.com/@creator/video/1234567890123456789',
    title: async () => 'TikTok',
    goto: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async <T, A = unknown>(_pageFunction: ((arg?: A) => T) | string, arg?: A) => {
      // CAPTCHA probes pass a selector argument; the no-argument call is the
      // comment-list scroll performed between the two replies.
      if (arg !== undefined) return false as T;
      if (typeof _pageFunction !== 'function' || !_pageFunction.toString().includes('scrollBy')) return false as T;
      scrollCount += 1;
      return (scrollCount === 1) as T;
    },
    locator: (selector: string) => {
      if (selector.includes('contenteditable') || selector.includes('data-e2e="comment-reply-text"')) return replyEditor;
      if (selector.includes('comment-reply') || selector.includes('aria-label*="Reply"') || selector.includes('has-text("Reply")')) return replyButton;
      if (selector.includes('comment-icon')) return opener;
      if (selector.includes('comment-list') || selector.includes('comment-container') || selector.includes('comment-panel') || selector.includes('comment-input')) return drawer;
      if (selector.includes('data-placeholder') || selector.includes('placeholder*="Add a reply"') || selector.includes('placeholder*="reply"') || selector.includes('aria-label*="Add a reply"') || selector.includes('aria-label*="reply"')) return replyEditor;
      if (selector.includes('comment-text') || selector.includes('comment-content') || selector.includes('comment-level')) return postedComment;
      return { count: async () => 0 };
    },
  } as unknown as BrowserPage;

  const result = await replyTikTokComments(
    { ...session(page), beforeExternalAction: async () => undefined },
    {
      videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'],
      text: 'Xin chào reply',
      maxReplies: 2,
    },
  );

  assert.equal(scrollCount, 1);
  assert.equal(postedCount, 2);
  assert.equal(result.sent, 2);
  assert.equal(result.requested, 2);
  assert.equal(result.reason, undefined);
});

test('TikTok like-comments supports the current roleless DivLikeContainer control', async () => {
  let currentUrl = 'about:blank';
  let commentsOpen = false;
  const active = [false, false];
  let clicked = 0;
  const makeLike = (index: number) => ({
    count: async () => commentsOpen ? 2 : 0,
    nth: (next: number) => makeLike(next),
    isVisible: async () => commentsOpen,
    getAttribute: async (name: string) => name === 'aria-pressed' ? (active[index] ? 'true' : 'false') : null,
    click: async () => { active[index] = true; clicked += 1; },
  });
  const opener = {
    count: async () => 1,
    isVisible: async () => true,
    click: async () => { commentsOpen = true; },
  };
  const page: BrowserPage = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async (url: string) => { currentUrl = url; },
    waitForTimeout: async () => undefined,
    locator: (selector: string) => {
      if (selector.includes('DivLikeContainer')) return makeLike(0);
      if (selector.includes('comment-icon')) return opener;
      if (selector.includes('comment-list') || selector.includes('comment-container') || selector.includes('comment-panel') || selector.includes('comment-input')) {
        return { count: async () => commentsOpen ? 1 : 0, isVisible: async () => commentsOpen };
      }
      return { count: async () => 0 };
    },
  };

  const result = await likeTikTokComments(
    { profileId: 'test-profile', page, beforeExternalAction: async () => undefined },
    { videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'], maxLikes: 2 },
  );

  assert.equal(commentsOpen, true);
  assert.equal(clicked, 2);
  assert.equal(result.requested, 2);
  assert.equal(result.liked, 2);
});

test('TikTok like keeps the configured target when the comment drawer is unavailable', async () => {
  const page: BrowserPage = {
    url: () => 'https://www.tiktok.com/@creator/video/1234567890123456789',
    title: async () => 'TikTok',
    goto: async () => undefined,
    locator: () => ({ count: async () => 0 }),
  };

  const result = await likeTikTokComments(
    session(page),
    { videoUrls: ['https://www.tiktok.com/@creator/video/1234567890123456789'], maxLikes: 2 },
  );

  assert.equal(result.requested, 2);
  assert.equal(result.liked, 0);
  assert.equal(result.reason, 'Không mở được danh sách comment TikTok');
  const entry = (result.report as { entries?: Array<{ status?: string; reason?: string }> }).entries?.[0];
  assert.equal(entry?.status, 'FAILED');
  assert.equal(entry?.reason, 'Không mở được danh sách comment TikTok');
});

test('TikTok video navigation uses typed CDP Page.navigate and detaches session when available', async () => {
  const videoUrl = 'https://www.tiktok.com/@creator/video/1234567890123456789';
  let currentUrl = 'https://www.tiktok.com/en';
  let gotoCalls = 0;
  let detached = 0;
  const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const page = {
    url: () => currentUrl,
    title: async () => 'TikTok',
    goto: async () => { gotoCalls += 1; },
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    context: () => ({
      newCDPSession: async () => ({
        send: async (method: string, params?: Record<string, unknown>) => {
          cdpCalls.push({ method, params });
          if (method === 'Page.navigate' && typeof params?.url === 'string') {
            currentUrl = params.url;
          }
          return { frameId: 'frame-1', loaderId: 'loader-1' };
        },
        detach: async () => { detached += 1; },
      }),
    }),
    locator: () => ({ count: async () => 0 }),
  };

  const result = await likeTikTokComments(
    session(page as unknown as BrowserPage),
    { videoUrls: [videoUrl], maxLikes: 1 },
  );

  assert.equal(gotoCalls, 0);
  assert.equal(detached, 1);
  assert.deepEqual(cdpCalls, [
    { method: 'Page.navigate', params: { url: videoUrl, transitionType: 'typed' } },
  ]);
  assert.equal(result.reason, 'Không mở được danh sách comment TikTok');
});

test('TikTok video navigation clears _waftokenid and recovers via same-origin navigation after 403', async () => {
  const videoUrl = 'https://www.tiktok.com/@creator/video/1234567890123456789';
  let currentUrl = 'https://www.tiktok.com/en';
  let reloadCalls = 0;
  const assignCalls: string[] = [];
  const clearedCookies: Array<{ name?: string | RegExp }> = [];
  const page = {
    url: () => currentUrl,
    title: async () => currentUrl.startsWith('chrome-error://') ? 'HTTP ERROR 403' : 'TikTok',
    goto: async () => { throw new Error('page.goto should not be used when CDP is available'); },
    reload: async () => {
      reloadCalls += 1;
      currentUrl = 'chrome-error://chromewebdata/';
      throw new Error(`net::ERR_HTTP_RESPONSE_CODE_FAILURE at ${videoUrl}`);
    },
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
      const source = fn.toString();
      if (source.includes('window.location.assign')) {
        assignCalls.push(String(arg));
        currentUrl = String(arg);
        return undefined;
      }
      if (source.includes('performance?.timeOrigin')) return 1;
      if (source.includes('access to (?:www\\.)?tiktok\\.com was denied')) {
        return currentUrl.startsWith('chrome-error://');
      }
      return false;
    },
    context: () => ({
      clearCookies: async (options?: { name?: string | RegExp }) => {
        if (options) clearedCookies.push(options);
      },
      newCDPSession: async () => ({
        send: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Page.navigate' && typeof params?.url === 'string') {
            if (params.url === videoUrl) {
              currentUrl = 'chrome-error://chromewebdata/';
              return { errorText: 'net::ERR_HTTP_RESPONSE_CODE_FAILURE' };
            }
            currentUrl = params.url;
          }
          return { frameId: 'frame-1', loaderId: 'loader-1' };
        },
        detach: async () => undefined,
      }),
    }),
    locator: () => ({ count: async () => 0 }),
  };

  const result = await likeTikTokComments(
    session(page as unknown as BrowserPage),
    { videoUrls: [videoUrl], maxLikes: 1 },
  );

  assert.equal(reloadCalls, 1);
  assert.ok(clearedCookies.some((entry) => entry.name === '_waftokenid'));
  assert.deepEqual(assignCalls, [videoUrl]);
  assert.equal(result.reason, 'Không mở được danh sách comment TikTok');
});

test('TikTok denied-document check detects Vietnamese Chrome HTTP 403 copy', async () => {
  const videoUrl = 'https://www.tiktok.com/@creator/video/7674869170550476053';
  let currentUrl = videoUrl;
  let reloadCalls = 0;
  const page = {
    url: () => currentUrl,
    title: async () => 'www.tiktok.com',
    goto: async () => undefined,
    reload: async () => {
      reloadCalls += 1;
      throw new Error(`net::ERR_HTTP_RESPONSE_CODE_FAILURE at ${videoUrl}`);
    },
    waitForLoadState: async () => undefined,
    waitForTimeout: async () => undefined,
    evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
      const prevDocument = (globalThis as { document?: unknown }).document;
      (globalThis as { document?: unknown }).document = {
        title: 'www.tiktok.com',
        body: { innerText: 'Quyền truy cập www.tiktok.com bị từ chối\nBạn không có quyền xem trang này' },
        querySelector: () => null,
        querySelectorAll: () => [],
      };
      try {
        return fn(arg);
      } finally {
        if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
        else (globalThis as { document?: unknown }).document = prevDocument;
      }
    },
    context: () => ({
      newCDPSession: async () => ({
        send: async () => ({ frameId: 'frame-1', loaderId: 'loader-1' }),
        detach: async () => undefined,
      }),
    }),
    locator: () => ({ count: async () => 0 }),
  };

  const result = await replyTikTokComments(
    session(page as unknown as BrowserPage),
    { videoUrls: [videoUrl], text: 'Xin chào', maxReplies: 1 },
  );

  assert.equal(reloadCalls, 1);
  assert.match(String(result.reason), /đã thử Reload.*HTTP 403.*7674869170550476053/i);
});

test('TikTok creator verified badge (SpanVerifyBadgeContainer) does not trigger CAPTCHA solving', async () => {
  const videoUrl = 'https://www.tiktok.com/@ngocky004/video/7656837202311220500';
  let currentUrl = videoUrl;
  let realCaptchaVisible = false;
  let postedReplies = 0;
  let solveRotateCalls = 0;

  const badgeClassName = 'css-t0gib4-7937d88b--SpanVerifyBadgeContainer e1vrkfz90';
  const selectorMatchesVerifiedBadge = (selector: string): boolean => {
    const parts = selector.split(',').map((part) => part.trim());
    return parts.some((part) =>
      /\[(?:class|data-e2e)\*="verify"(?:\s+i)?\]/i.test(part)
      || (part === '.captcha_verify_container' && realCaptchaVisible),
    );
  };

  const makePage = (): BrowserPage => {
    let replyOpened = false;
    let posted = false;
    let editorValue = '';
    const replyButton: any = {
      count: async () => 1,
      nth: () => replyButton,
      isVisible: async () => true,
      click: async () => { replyOpened = true; },
    };
    const replyEditor: any = {
      count: async () => replyOpened ? 1 : 0,
      nth: () => replyEditor,
      isVisible: async () => replyOpened,
      click: async () => undefined,
      fill: async (value: string) => { editorValue = value; },
      inputValue: async () => editorValue,
      press: async (key: string) => { if (key === 'Enter') { posted = true; postedReplies += 1; } },
    };
    const postedComment: any = {
      count: async () => posted ? 1 : 0,
      nth: () => postedComment,
      isVisible: async () => posted,
      innerText: async () => 'Xin chào',
    };
    return {
      url: () => currentUrl,
      title: async () => 'TikTok',
      goto: async (url: string) => { currentUrl = url; },
      waitForTimeout: async () => undefined,
      evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        if (typeof arg === 'string') {
          const prevDocument = (globalThis as { document?: unknown }).document;
          const prevGetComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
          const prevWindow = (globalThis as { window?: unknown }).window;
          const makeEl = (className: string) => ({
            id: '',
            tagName: 'SPAN',
            className,
            getAttribute: () => null,
            getClientRects: () => [{ width: 14, height: 14 }],
          });
          (globalThis as { document?: unknown }).document = {
            title: 'TikTok',
            body: { innerText: 'Nắng quá' },
            querySelector: () => null,
            querySelectorAll: (sel: string) => {
              const matched = [];
              if (selectorMatchesVerifiedBadge(sel)) matched.push(makeEl(badgeClassName));
              if (sel.includes('.captcha_verify_container') && realCaptchaVisible) {
                matched.push(makeEl('captcha_verify_container'));
              }
              return matched;
            },
          };
          const fakeComputedStyle = () => ({ display: 'block', visibility: 'visible', opacity: '1' });
          (globalThis as { getComputedStyle?: unknown }).getComputedStyle = fakeComputedStyle;
          (globalThis as { window?: unknown }).window = { getComputedStyle: fakeComputedStyle };
          try {
            return fn(arg);
          } finally {
            if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
            else (globalThis as { document?: unknown }).document = prevDocument;
            if (prevGetComputedStyle === undefined) delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
            else (globalThis as { getComputedStyle?: unknown }).getComputedStyle = prevGetComputedStyle;
            if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
            else (globalThis as { window?: unknown }).window = prevWindow;
          }
        }
        return false;
      },
      locator: (selector: string) => {
        if (selector.includes('contenteditable') || selector.includes('comment-reply-text') || selector.includes('Add a reply')) return replyEditor;
        if (selector.includes('comment-reply') || selector.includes('aria-label*="Reply"') || selector.includes(':has-text("Reply")')) return replyButton;
        if (selector.includes('comment-list') || selector.includes('comment-container') || selector.includes('comment-panel') || selector.includes('comment-input')) {
          return { count: async () => 1, isVisible: async () => true };
        }
        if (selector.includes('comment-level') || selector.includes('comment-text') || selector.includes('comment-content')) {
          return postedComment;
        }
        if (selectorMatchesVerifiedBadge(selector) || (selector.includes('.captcha_verify_container') && realCaptchaVisible)) {
          return { count: async () => 1, nth: () => ({ isVisible: async () => true }) };
        }
        return { count: async () => 0 };
      },
    } as unknown as BrowserPage;
  };

  const solver = {
    solveRotate: async () => {
      solveRotateCalls += 1;
      return 0.5;
    },
  };

  // 1. Only creator verified badge present -> reply succeeds, solver never called.
  const okResult = await replyTikTokComments(
    { ...session(makePage()), beforeExternalAction: async () => undefined },
    { videoUrls: [videoUrl], text: 'Xin chào', maxReplies: 1 },
    solver,
  );
  assert.equal(postedReplies, 1);
  assert.equal(okResult.sent, 1);
  assert.equal(solveRotateCalls, 0);

  // 2. Genuine .captcha_verify_container present -> still triggers CAPTCHA verification failure.
  realCaptchaVisible = true;
  const blockedResult = await replyTikTokComments(
    { ...session(makePage()), beforeExternalAction: async () => undefined },
    { videoUrls: [videoUrl], text: 'Xin chào', maxReplies: 1 },
    solver,
  );
  assert.equal(blockedResult.sent, 0);
  assert.match(String(blockedResult.reason), /TikTok CAPTCHA chưa được giải/i);
});

function session(page: BrowserPage): PlatformSession {
  return { profileId: 'test-profile', page };
}

function fakePage(loginUrl: string): BrowserPage {
  return {
    url: () => loginUrl,
    title: async () => 'Login',
    goto: async () => undefined,
    locator: () => ({ count: async () => 0 }),
  };
}
