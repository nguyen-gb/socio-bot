import {
  gotoPlatformPage,
  navigatePlatformUrl,
  waitForPlatformPageReady,
  type BrowserPage,
  type PlatformSession,
} from '@socio/platform-core';
import { randomIntervalSeconds, type IntervalRangeInput } from '@socio/contracts';

function hasInterval(input: IntervalRangeInput): boolean {
  return input.intervalSeconds != null || input.intervalMinSeconds != null || input.intervalMaxSeconds != null;
}

async function waitForRandomInterval(page: BrowserPage, input: IntervalRangeInput): Promise<void> {
  await page.waitForTimeout?.(randomIntervalSeconds(input) * 1_000);
}

export interface TikTokVideoMetadata {
  videoUrl: string;
  videoId?: string;
  title?: string;
  username?: string;
  profileUrl?: string;
  description?: string;
  thumbnailUrl?: string;
  likes?: number;
  publishedAt?: string;
  views?: number;
  comments?: number;
  statsSource?: 'TIKTOK_VIDEO_STATS';
}

/**
 * Injectable search boundary used by local/staging product tests.
 *
 * The live implementation below remains the default. A test provider keeps
 * CAPTCHA and anti-bot behavior out of deterministic workflow tests without
 * changing the browser fingerprint or making a network request to TikTok.
 */
export interface TikTokSearchProvider {
  search(query: string, maxVideos: number): Promise<TikTokVideoMetadata[]>;
}

/** Solver boundary kept in the adapter package so the worker can provide the
 * AntiCaptcha.top implementation without creating a package dependency cycle. */
export interface TikTokRotateCaptchaSolver {
  /** Returns the provider's normalized rotate ratio (0..1). */
  solveRotate(imageBase64s: readonly [string, string], timeoutMs?: number): Promise<number>;
  /** Total budget for the complete solve operation, including retries. */
  timeoutMs?: number;
  report?: (message: string) => void;
}

export interface TikTokRotateCaptchaSolveResult {
  attempted: boolean;
  solved: boolean;
  reason?: string;
}

export type TikTokFixtureScenario = 'success' | 'empty' | 'challenge';

export function createTikTokFixtureSearchProvider(
  scenario: TikTokFixtureScenario = 'success',
): TikTokSearchProvider {
  return {
    async search(query, maxVideos) {
      if (scenario === 'challenge') {
        throw new TikTokVerificationRequiredError(
          'Fixture TikTok đang mô phỏng trạng thái cần xác minh; không gửi request tới TikTok thật.',
        );
      }
      if (scenario === 'empty') return [];

      const boundedMaxVideos = Math.min(20, Math.max(0, Math.floor(maxVideos)));
      return Array.from({ length: boundedMaxVideos }, (_, index) => ({
        videoUrl: `https://www.tiktok.com/@socio_fixture/video/${(1_000_000_000_000_000_001n + BigInt(index)).toString()}`,
        videoId: (1_000_000_000_000_000_001n + BigInt(index)).toString(),
        username: '@socio_fixture',
        description: `[fixture] ${query}`,
        likes: 100 + index,
        views: 1_000 + index * 100,
        comments: 10 + index,
      }));
    },
  };
}

interface LocatorLike {
  count(): Promise<number>;
  first?: () => LocatorLike;
  nth?: (index: number) => LocatorLike;
  locator?: (selector: string) => LocatorLike;
  isVisible?: () => Promise<boolean>;
  isEnabled?: () => Promise<boolean>;
  textContent?: () => Promise<string | null>;
  fill?: (value: string) => Promise<void>;
  click?: () => Promise<void>;
  press?: (key: string) => Promise<void>;
  inputValue?: () => Promise<string>;
  innerText?: () => Promise<string>;
  allTextContents?: () => Promise<string[]>;
  getAttribute?: (name: string) => Promise<string | null>;
  type?: (value: string) => Promise<void>;
  pressSequentially?: (value: string) => Promise<void>;
  setInputFiles?: (files: Array<{ name: string; mimeType: string; buffer: Buffer }>) => Promise<void>;
  screenshot?: () => Promise<Buffer>;
  boundingBox?: () => Promise<{ x: number; y: number; width: number; height: number } | null>;
  evaluate?: <T>(pageFunction: (element: Element) => T) => Promise<T>;
}

type BrowserUploadFile = { name: string; mimeType: string; buffer: Buffer };

interface FileChooserLike {
  setFiles(files: BrowserUploadFile[]): Promise<void>;
}

interface FrameLike {
  locator: (selector: string) => unknown;
  evaluate?: <T>(pageFunction: () => T) => Promise<T>;
}

interface EvaluatablePage extends BrowserPage {
  evaluate?: <T, A = unknown>(pageFunction: ((arg?: A) => T) | string, arg?: A) => Promise<T>;
  waitForTimeout?: (timeout: number) => Promise<void>;
  close?: () => Promise<void>;
  keyboard?: { press: (key: string) => Promise<void>; type?: (text: string) => Promise<void> };
  frames?: () => FrameLike[];
  waitForEvent?: (event: 'filechooser', options?: { timeout?: number }) => Promise<FileChooserLike>;
  mouse?: {
    move: (x: number, y: number, options?: { steps?: number }) => Promise<void>;
    down: () => Promise<void>;
    up: () => Promise<void>;
  };
}

interface TikTokRotateChallengeSnapshot {
  imageBase64s: [string, string];
  imageBoxes: { inside?: { x: number; y: number; width: number; height: number }; outside?: { x: number; y: number; width: number; height: number } };
  track: { x: number; y: number; width: number; height: number };
  handle?: { x: number; y: number; width: number; height: number };
}

const tikTokRotateSolveAttempts = new WeakMap<object, number>();

const tiktokHomeUrl = 'https://www.tiktok.com/en';
const tiktokVietnameseHomeUrl = 'https://www.tiktok.com/vi-VN/';
const tikTokNavigationTimeoutMs = 60_000;
const tikTokPageReadyWaitMs = 30_000;
const tikTokSearchResultsWaitMs = 30_000;
const tikTokTopResultsWaitMs = 30_000;
const tikTokResultHydrationWaitMs = 25_000;
const tikTokInteractiveSurfaceWaitMs = 30_000;
const tikTokFollowerCollectionWaitMs = 30_000;
const tikTokFollowerSettleWaitMs = 10_000;
const tikTokPostedResultWaitMs = 20_000;

const tiktokCommentEditorSelectors = [
  '[data-e2e="comment-input"] [contenteditable="true"]',
  '[data-e2e*="comment-input" i] [contenteditable="true"]',
  '[data-e2e*="comment" i] [contenteditable]',
  '[data-e2e="comment-input"] textarea',
  '[data-e2e*="comment-input" i] textarea',
  'textarea[placeholder*="Add comment" i]',
  'textarea[placeholder*="comment" i]',
  '[data-e2e="comment-input"] input',
  '[data-e2e*="comment-input" i] input',
  'input[placeholder*="Add comment" i]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[contenteditable]',
  '[role="textbox"]',
  'textarea',
  'input[placeholder*="comment" i]',
  'input[placeholder*="bình luận" i]',
];

const tiktokCommentPlaceholderSelectors = [
  'text=/add\\s+comment/i',
  'text=/bình\\s+luận/i',
  '[placeholder*="Add comment" i]',
  '[data-placeholder*="Add comment" i]',
  '[aria-label*="Add comment" i]',
  '[aria-label*="comment" i]',
];

const tiktokReplyEditorSelectors = [
  // Current desktop TikTok reply DOM. Keep this scope first: the page keeps
  // old DraftEditor roots mounted while the comment drawer virtualizes rows.
  '[data-e2e="comment-reply-text"] .public-DraftEditor-content[contenteditable="true"]',
  '[data-e2e="comment-reply-input"] .public-DraftEditor-content[contenteditable="true"]',
  '[data-e2e="comment-reply-text"] .DraftEditor-editorContainer [contenteditable="true"]',
  '[data-e2e="comment-reply-input"] .DraftEditor-editorContainer [contenteditable="true"]',
  '[data-socio-active-reply-editor="true"]',
  '[data-socio-reply-active="true"] .public-DraftEditor-content[contenteditable="true"]',
  '[data-socio-reply-active="true"] .DraftEditor-editorContainer [contenteditable="true"]',
  '.DraftEditor-root:has(.public-DraftEditorPlaceholder-inner:has-text("Add a reply")) .public-DraftEditor-content[contenteditable="true"]',
  '.DraftEditor-root:has(.public-DraftEditorPlaceholder-inner:has-text("Trả lời")) .public-DraftEditor-content[contenteditable="true"]',
  '[data-e2e*="reply" i] [contenteditable="true"]',
  '[data-e2e*="reply" i] [role="textbox"]',
  '[contenteditable="true"][data-placeholder*="Add a reply" i]',
  '[contenteditable="true"][data-placeholder*="reply" i]',
  '[role="textbox"][data-placeholder*="Add a reply" i]',
  '[role="textbox"][data-placeholder*="reply" i]',
  '[contenteditable="true"][aria-label*="Add a reply" i]',
  '[contenteditable="true"][aria-label*="reply" i]',
  '[role="textbox"][aria-label*="Add a reply" i]',
  '[role="textbox"][aria-label*="reply" i]',
  'textarea[placeholder*="reply" i]',
  'input[placeholder*="reply" i]',
  'textarea[aria-label*="reply" i]',
  'input[aria-label*="reply" i]',
];

const tiktokReplyPlaceholderSelectors = [
  '[data-e2e="comment-reply-text"] .public-DraftEditorPlaceholder-inner',
  '[data-e2e="comment-reply-input"] .public-DraftEditorPlaceholder-inner',
  '[contenteditable="true"][data-placeholder*="Add a reply" i]',
  '[contenteditable="true"][data-placeholder*="reply" i]',
  '[role="textbox"][data-placeholder*="Add a reply" i]',
  '[role="textbox"][data-placeholder*="reply" i]',
  '[contenteditable="true"][aria-label*="Add a reply" i]',
  '[contenteditable="true"][aria-label*="reply" i]',
  '[role="textbox"][aria-label*="Add a reply" i]',
  '[role="textbox"][aria-label*="reply" i]',
  'textarea[placeholder*="reply" i]',
  'input[placeholder*="reply" i]',
  'textarea[aria-label*="reply" i]',
  'input[aria-label*="reply" i]',
];

const tiktokCommentTextSelectors = [
  '[data-e2e*="comment-level" i]',
  '[data-e2e*="comment-text" i]',
  '[data-e2e*="comment-content" i]',
];

const tiktokMessageEditorSelectors = [
  '[data-e2e*="message-input" i] [contenteditable="true"]',
  '[data-e2e*="message-input" i] textarea',
  '[data-e2e*="message-input" i] input',
  'textarea[placeholder*="message" i]',
  'textarea[placeholder*="tin nhắn" i]',
  'input[placeholder*="message" i]',
  'input[placeholder*="tin nhắn" i]',
  '[contenteditable="true"]',
  '[contenteditable="plaintext-only"]',
  '[role="textbox"]',
];

const tiktokMessageTextSelectors = [
  '[data-e2e*="message-content" i]',
  '[data-e2e*="chat-message" i]',
  '[data-testid*="message" i]',
  '[role="log"]',
  '[role="list"] [role="listitem"]',
];

const tiktokMessageMediaSelectors = [
  '[data-e2e*="message-content" i] img',
  '[data-e2e*="chat-message" i] img',
  '[data-testid*="message" i] img',
  '[role="log"] img',
  '[role="list"] [role="listitem"] img',
];

const tiktokMessageFileInputSelectors = [
  '#image-selection-container input[type="file"]',
  '[data-e2e="dm-new-media-btn"] input[type="file"]',
  'input[type="file"][accept*="image" i]',
  'input[type="file"]',
];

const tiktokMessageMediaButtonSelectors = [
  '[data-e2e="dm-new-media-btn"]',
  '[role="button"][aria-label="Click to send media"]',
  '[role="button"][aria-controls="image-selection-container"]',
  'label[class*="MediaButton" i]',
];

const tiktokMessageMediaSendSelectors = [
  'button[data-e2e="dm-new-send-media-btn"]',
  '[data-e2e="dm-new-send-media-btn"]',
];

export function buildTikTokProfileUrl(username: string): string {
  return `https://www.tiktok.com/@${encodeURIComponent(username.replace(/^@/, ''))}`;
}

async function hasTikTokProfileSurface(page: EvaluatablePage): Promise<boolean> {
  // A video route also contains `tiktok.com/@`; only accept the exact
  // profile route after a search-result click. This prevents a nested video
  // link inside TikTok's search-user card from being mistaken for a profile.
  if (!extractTikTokUsernameFromUrl(page.url())) return false;
  if (await hasTikTokErrorSurface(page)) return false;
  try {
    const signal = await firstLocator(page, [
      'a[href*="/followers"]',
      '[data-e2e*="followers"]',
      'button:has-text("Message")',
      '[data-e2e*="user-title"]',
    ]);
    if (signal && (await signal.count()) > 0) return true;
    if (page.evaluate) {
      const bodyText = await page.evaluate(() => document.body?.innerText ?? '');
      return /Followers|Following|Message/i.test(bodyText);
    }
  } catch { /* The page may still be committing. */ }
  return false;
}

async function clearTikTokWafChallengeCookie(page: EvaluatablePage): Promise<void> {
  try {
    await page.context?.()?.clearCookies?.({ name: '_waftokenid' });
  } catch {
    // Clearing a transient WAF cookie is best-effort and must never mask the primary navigation flow.
  }
}

async function navigateTikTokUrl(page: EvaluatablePage, url: string): Promise<void> {
  await navigatePlatformUrl(page, url, { waitUntil: 'commit', timeoutMs: tikTokNavigationTimeoutMs });
  if (typeof page.context === 'function' && await hasTikTokDeniedDocument(page)) {
    throw new Error(`net::ERR_HTTP_RESPONSE_CODE_FAILURE at ${url}`);
  }
}

async function navigateTikTokViaSameOrigin(
  page: EvaluatablePage,
  url: string,
  expectedMatcher: (currentUrl: string, expectedUrl: string) => boolean,
): Promise<boolean> {
  if (typeof page.context !== 'function' || typeof page.evaluate !== 'function') return false;

  await clearTikTokWafChallengeCookie(page);
  await waitForTikTokUi(page, 1_400, 2_200);

  const currentUrl = page.url();
  let onTikTokOrigin = false;
  try {
    onTikTokOrigin = /^(?:www\.)?tiktok\.com$/i.test(new URL(currentUrl).hostname);
  } catch {
    onTikTokOrigin = false;
  }

  if (!onTikTokOrigin || currentUrl.startsWith('chrome-error://') || await hasTikTokDeniedDocument(page)) {
    try {
      await navigateTikTokUrl(page, tiktokHomeUrl);
      await waitForTikTokPageReady(page);
      await dismissTikTokBlockingPopup(page);
      await dismissTikTokCloseablePopup(page);
      await waitForTikTokUi(page, 900, 1_500);
    } catch {
      return false;
    }
  }

  try {
    await page.evaluate((targetUrl) => {
      if (targetUrl) window.location.assign(targetUrl);
    }, url);
    await page.waitForTimeout?.(1_000);
    await waitForTikTokPageReady(page);
    await dismissTikTokBlockingPopup(page);
    await dismissTikTokCloseablePopup(page);
    return expectedMatcher(page.url(), url)
      && !(await hasTikTokDeniedDocument(page))
      && !(await hasTikTokErrorSurface(page));
  } catch {
    return false;
  }
}

async function gotoTikTokSurface(page: EvaluatablePage, url: string): Promise<void> {
  const currentUrl = page.url().split('?')[0];
  if (currentUrl === url.split('?')[0] && await hasTikTokProfileSurface(page)) return;
  const hasBrowserContext = typeof page.context === 'function';
  let navigationError: unknown;
  let reloadAttempted = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // TikTok can replace the document while DOMContentLoaded is pending.
      // Typed CDP navigation / commit is sufficient here; readiness is checked
      // after the replacement document has settled.
      await navigateTikTokUrl(page, url);
      navigationError = undefined;
      break;
    } catch (error) {
      navigationError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (isTikTokNavigationTimeout(message) && isTikTokProfilePath(page.url(), url)) {
        // The profile document is already committed even though Playwright
        // missed the commit notification. Readiness and the rendered profile
        // surface are verified below before the action continues.
        navigationError = undefined;
        break;
      }
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|HTTP ERROR 403/i.test(message) && !reloadAttempted) {
        reloadAttempted = true;
        if (await retryTikTokPageWithReload(page) && isTikTokProfilePath(page.url(), url)) {
          navigationError = undefined;
          break;
        }
        if (hasBrowserContext && await navigateTikTokViaSameOrigin(page, url, isTikTokProfilePath)) {
          navigationError = undefined;
          break;
        }
      }
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|HTTP ERROR 403/i.test(message) && reloadAttempted) {
        throw new Error(tikTokReloadFailureMessage(url));
      }
      if (!isTikTokNavigationRace(message) && !/ERR_HTTP_RESPONSE_CODE_FAILURE/i.test(message)) throw error;
      await page.waitForTimeout?.(650 + attempt * 450);
    }
  }
  if (navigationError && !isTikTokNavigationRace(String(navigationError))) throw navigationError;
  await waitForTikTokPageReady(page);
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  await recoverTikTokErrorSurface(page, 'TikTok không hiển thị được trang profile trong browser automation');
  if (!(await hasTikTokProfileSurface(page))) {
    throw new Error('TikTok chưa hiển thị xong trang profile trong browser automation');
  }
}

async function gotoTikTokVideoPage(page: EvaluatablePage, url: string): Promise<void> {
  const hasBrowserContext = typeof page.context === 'function';
  let lastError: unknown;
  let reloadAttempted = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await navigateTikTokUrl(page, url);
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (isTikTokNavigationTimeout(message) && isTikTokVideoPath(page.url(), url)) {
        // A late navigation timeout is harmless when the browser is already
        // on the exact requested video. The shared ready-state check below is
        // authoritative for whether interaction may begin.
        lastError = undefined;
        break;
      }
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|HTTP ERROR 403/i.test(message) && !reloadAttempted) {
        reloadAttempted = true;
        if (await retryTikTokPageWithReload(page) && isTikTokVideoPath(page.url(), url)) {
          lastError = undefined;
          break;
        }
        if (hasBrowserContext && await navigateTikTokViaSameOrigin(page, url, isTikTokVideoPath)) {
          lastError = undefined;
          break;
        }
      }
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|HTTP ERROR 403/i.test(message) && reloadAttempted) {
        throw new Error(tikTokReloadFailureMessage(url));
      }
      if (!isTikTokNavigationRace(message) && !/ERR_HTTP_RESPONSE_CODE_FAILURE/i.test(message)) throw error;
      await page.waitForTimeout?.(650 + attempt * 450);
    }
  }
  if (lastError
    && !isTikTokNavigationRace(String(lastError))
    && !/ERR_HTTP_RESPONSE_CODE_FAILURE/i.test(String(lastError))) throw lastError;
  await waitForTikTokPageReady(page);
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  await recoverTikTokErrorSurface(page, 'TikTok không hiển thị được trang video trong browser automation');
}

/**
 * Prefer TikTok's own rendered video link when it is already on the current
 * surface. Direct navigation to a video URL can be rejected by TikTok even
 * though the same card is playable from the feed; clicking the rendered link
 * preserves the current document, cookies, and client-side route state.
 */
async function openTikTokVideoPage(page: EvaluatablePage, url: string): Promise<void> {
  const clicked = await clickVisibleTikTokVideoLink(page, url);
  if (clicked) {
    await waitForTikTokPageReady(page);
    await dismissTikTokBlockingPopup(page);
    await dismissTikTokCloseablePopup(page);
    await recoverTikTokErrorSurface(page, 'TikTok không hiển thị được trang video trong browser automation');
    if (isTikTokVideoPath(page.url(), url)) return;
  }
  await gotoTikTokVideoPage(page, url);
}

async function clickVisibleTikTokVideoLink(page: EvaluatablePage, url: string): Promise<boolean> {
  const targetPath = tikTokVideoPath(url);
  if (!targetPath) return false;
  const links = page.locator('a[href*="/video/"]') as unknown as LocatorLike;
  const count = await links.count();
  for (let index = 0; index < count; index += 1) {
    const candidate = links.nth ? links.nth(index) : links;
    if (!await isLocatorVisible(candidate)) continue;
    const href = await candidate.getAttribute?.('href');
    if (!href || tikTokVideoPath(href) !== targetPath || !candidate.click) continue;
    try {
      await candidate.click();
      await waitForTikTokUi(page, 650, 1_100);
      return true;
    } catch {
      // The card may have been recycled during a feed update. Re-resolve the
      // next candidate or fall back to the bounded direct navigation below.
    }
  }
  return false;
}

function tikTokVideoPath(value: string): string | undefined {
  try {
    const parsed = new URL(value, tiktokHomeUrl);
    const match = parsed.pathname.match(/^\/@[^/]+\/video\/[^/]+\/?$/i);
    return match ? parsed.pathname.replace(/\/$/, '').toLocaleLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function isTikTokVideoPath(currentUrl: string, expectedUrl: string): boolean {
  const currentPath = tikTokVideoPath(currentUrl);
  const expectedPath = tikTokVideoPath(expectedUrl);
  return Boolean(currentPath && expectedPath && currentPath === expectedPath);
}

function isTikTokProfilePath(currentUrl: string, expectedUrl: string): boolean {
  try {
    const current = new URL(currentUrl, tiktokHomeUrl);
    const expected = new URL(expectedUrl, tiktokHomeUrl);
    return /^(?:www\.)?tiktok\.com$/i.test(current.hostname)
      && current.hostname === expected.hostname
      && current.pathname.replace(/\/$/, '').toLocaleLowerCase()
        === expected.pathname.replace(/\/$/, '').toLocaleLowerCase();
  } catch {
    return false;
  }
}

function isTikTokNavigationRace(message: string): boolean {
  return /ERR_ABORTED|interrupted by another navigation|chrome-error:\/\/chromewebdata/i.test(message);
}

function isTikTokNavigationTimeout(message: string): boolean {
  return /Timeout \d+ms exceeded|Navigation timeout/i.test(message);
}

function tikTokReloadFailureMessage(url: string): string {
  return `TikTok không tải được trang sau khi đã thử Reload (HTTP 403 hoặc chrome-error): ${url}`;
}

async function hasTikTokErrorSurface(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    const result = await page.evaluate(() => {
      const visible = (element: Element): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
      };
      const bodyText = document.body?.innerText ?? '';
      const errorText = /something went wrong|please try again later|page unavailable|không thể tải|đã xảy ra lỗi/i.test(bodyText);
      const refresh = [...document.querySelectorAll('button,a')]
        .filter(visible)
        .some((element) => /refresh|try again|tải lại|thử lại/i.test((element as HTMLElement).innerText || element.getAttribute('aria-label') || ''));
      return errorText && refresh;
    });
    return result === true;
  } catch {
    return false;
  }
}

async function hasTikTokDeniedDocument(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    const result = await page.evaluate(() => {
      const bodyText = (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim();
      const title = document.title ?? '';
      const hardDenied = /access to (?:www\.)?tiktok\.com was denied|you don't have authorization to view this page|quyền truy cập (?:www\.)?tiktok\.com bị từ chối|bạn không có quyền xem trang này|http error 403|err_http_response_code_failure/i.test(`${title} ${bodyText}`);
      const waitingInterstitial = /^please wait\.?$/i.test(bodyText)
        && !document.querySelector('[data-e2e], input, button, video');
      return hardDenied || waitingInterstitial;
    });
    return result === true;
  } catch {
    return false;
  }
}

export class TikTokVerificationRequiredError extends Error {
  constructor(message = 'TikTok đang yêu cầu xác minh anti-bot. Hãy hoàn tất xác minh thủ công trên browser rồi chạy lại campaign.') {
    super(message);
    this.name = 'TikTokVerificationRequiredError';
  }
}

export class TikTokSearchAutomationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'TikTokSearchAutomationError';
  }
}

export async function searchTikTokVideos(
  session: PlatformSession,
  query: string,
  maxVideos: number,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<TikTokVideoMetadata[]> {
  const page = session.page as EvaluatablePage;
  let verificationSeenDuringNavigation = false;
  try {
    // Always let TikTok finish its ordinary home shell before entering Search.
    // A direct cold navigation to /search/video is prone to ERR_ABORTED while
    // TikTok is still replacing the root document with its feed route.
    const homeReady = isTikTokHomeShellUrl(page.url())
      && !(await hasTikTokDeniedDocument(page))
      && !(await hasTikTokErrorSurface(page));
    if (!homeReady) await enterTikTokRoot(page, session.platformHomeUrl);
    await waitForTikTokPageReady(page);
    await dismissTikTokBlockingPopup(page);
    await dismissTikTokCloseablePopup(page);
    await waitForTikTokUi(page, 900, 1_600);
    await gotoTikTokSearchPage(page, buildTikTokVideoSearchUrl(query));
    // The first page visit is the most sensitive BDTuring window. Let the
    // route, challenge scripts, and result surface settle before inspecting
    // the DOM or performing the next action.
    await waitForTikTokUi(page, 1_200, 2_200);
    verificationSeenDuringNavigation = await waitForTikTokVideoResults(page, captchaSolver);
    // A visible anchor can be committed before the card metadata and
    // thumbnails hydrate. Wait for the result surface itself to settle before
    // extracting videos, otherwise a slow session is reported as zero data.
    await waitForTikTokResultsLoad(page, 0);
  } catch (error) {
    if (/ERR_HTTP_RESPONSE_CODE_FAILURE/i.test(error instanceof Error ? error.message : String(error))) {
      throw new TikTokVerificationRequiredError(
        'TikTok đã từ chối trang Search và có thể đang yêu cầu xác minh anti-bot. Hãy hoàn tất xác minh thủ công trên browser rồi chạy lại campaign.',
      );
    }
    throw error;
  }
  const videos = new Map<string, TikTokVideoMetadata>();
  let unchangedPasses = 0;

  // Search results are lazy-loaded. The scroll budget follows the requested
  // result count instead of using a fixed number of feed passes: roughly six
  // newly visible cards are expected per pass, with a hard safety cap for a
  // malformed page.
  const requestedVideoCount = Math.max(0, Math.floor(maxVideos));
  const maxScrollPasses = Math.min(30, Math.max(3, Math.ceil(requestedVideoCount / 6)));
  for (let pass = 0; pass < maxScrollPasses && videos.size < maxVideos; pass += 1) {
    const batch = await extractVisibleVideos(page);
    const before = videos.size;
    for (const video of batch) {
      if (videos.size >= maxVideos) break;
      videos.set(video.videoUrl, video);
    }
    unchangedPasses = videos.size === before ? unchangedPasses + 1 : 0;
    if (unchangedPasses >= 3) break;
    if (videos.size >= maxVideos) break;
    await waitForTikTokActionDelay(page);
    const scrollState = await scrollSearchResults(page);
    await waitForTikTokResultsLoad(page, before);
    const state = await inspectTikTokSearchState(page);
    if (state.verificationRequired) {
      const solved = await solveVisibleTikTokRotateCaptcha(page, captchaSolver);
      if (!solved.solved) {
        throw new TikTokVerificationRequiredError(
          `TikTok CAPTCHA chưa được giải${solved.reason ? `: ${solved.reason}` : '.'}`,
        );
      }
    }
    if (!scrollState.moved && unchangedPasses > 0) break;
  }

  if (videos.size === 0) {
    const state = await inspectTikTokSearchState(page);
    const visibleCaptcha = state.verificationRequired && await hasVisibleTikTokCaptcha(page);
    if (visibleCaptcha || verificationSeenDuringNavigation || !state.explicitEmpty) {
      const reason = visibleCaptcha
        ? undefined
        : verificationSeenDuringNavigation
          ? 'TikTok đã hiển thị challenge/CAPTCHA trong lúc chuyển sang tab Videos; không ghi nhận kết quả rỗng là thành công. Hãy xử lý xác minh thủ công trên browser rồi chạy lại campaign.'
          : 'TikTok chưa trả dữ liệu search video. Có thể phiên tạm đang bị BDTuring yêu cầu xác minh; hãy xử lý xác minh thủ công trên browser rồi chạy lại campaign.';
      throw new TikTokVerificationRequiredError(
        reason,
      );
    }
  }

  return [...videos.values()].slice(0, maxVideos);
}

async function gotoTikTokSearchPage(page: EvaluatablePage, url: string): Promise<void> {
  let lastError: unknown;
  let reloadAttempted = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      // DOMContentLoaded is racy on TikTok Search: the app can replace the
      // document after the response commits and Playwright then reports
      // ERR_ABORTED. The commit milestone is enough; result readiness is
      // checked by waitForTikTokVideoResults below.
      await navigateTikTokUrl(page, url);
      await waitForTikTokPageReady(page);
      await recoverTikTokErrorSurface(page, 'TikTok không hiển thị được trang Search video trong browser automation');
      return;
    } catch (error) {
      lastError = error;
      const message = error instanceof Error ? error.message : String(error);
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|HTTP ERROR 403/i.test(message) && !reloadAttempted) {
        reloadAttempted = true;
        if (await retryTikTokPageWithReload(page) && isTikTokSearchSurfaceUrl(page.url(), url)) {
          lastError = undefined;
          return;
        }
      }
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|HTTP ERROR 403/i.test(message) && reloadAttempted) {
        throw new Error(tikTokReloadFailureMessage(url));
      }
      if (isTikTokSearchSurfaceUrl(page.url(), url)) {
        await waitForTikTokPageReady(page);
        await recoverTikTokErrorSurface(page, 'TikTok không hiển thị được trang Search video trong browser automation');
        return;
      }
      const retryable = isTikTokNavigationRace(message)
        || /ERR_HTTP_RESPONSE_CODE_FAILURE|Timeout \d+ms exceeded/i.test(message);
      if (!retryable) throw error;
      await waitForTikTokUi(page, 650 + attempt * 350, 1_050 + attempt * 450);
    }
  }
  if (lastError) throw lastError;
  throw new Error('TikTok không mở được trang Search video');
}

function isTikTokSearchSurfaceUrl(currentUrl: string, expectedUrl: string): boolean {
  try {
    const current = new URL(currentUrl);
    const expected = new URL(expectedUrl);
    return current.hostname === expected.hostname
      && current.pathname.replace(/\/$/, '') === expected.pathname.replace(/\/$/, '')
      && current.searchParams.get('q') === expected.searchParams.get('q');
  } catch {
    return false;
  }
}

function buildTikTokVideoSearchUrl(query: string): string {
  const url = new URL('https://www.tiktok.com/search/video');
  url.searchParams.set('q', query);
  return url.toString();
}

/** Open the current TikTok home feed with the browser-native Reload action. */
export async function openTikTokHomeFeed(
  page: EvaluatablePage,
  options: { scrollAfterClick?: boolean } = {},
): Promise<void> {
  if (!isTikTokHomeShellUrl(page.url())) await gotoTikTokHomeEntry(page);
  await waitForTikTokPageReady(page);
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  if (!page.keyboard?.press) throw new Error('Browser không hỗ trợ Ctrl+R để tải lại TikTok Home');
  await page.keyboard.press('Control+R');
  await page.waitForTimeout?.(500);
  await waitForTikTokPageReady(page);
  await recoverTikTokErrorSurface(page, tikTokReloadFailureMessage(page.url()));
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);

  if (options.scrollAfterClick !== false) {
    const videoPasses = randomInteger(2, 4);
    for (let pass = 0; pass < videoPasses; pass += 1) {
      await dismissTikTokBlockingPopup(page);
      await scrollTikTokFeed(page);
      await waitForTikTokUi(page);
      await dismissTikTokBlockingPopup(page);
    }
  }
}

function isTikTokHomeShellUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return /^(?:www\.)?tiktok\.com$/i.test(url.hostname)
      && (url.pathname === '/en' || url.pathname === '/en/' || url.pathname === '/vi-VN' || url.pathname === '/vi-VN/' || url.pathname === '/foryou' || url.pathname === '/foryou/');
  } catch {
    return false;
  }
}

/** Wait for the current TikTok document to finish loading before interacting. */
async function waitForTikTokPageReady(page: EvaluatablePage): Promise<void> {
  // Shared readiness covers DOMContentLoaded, the real browser load milestone,
  // document.readyState=complete and the platform-wide 1-3s human pause.
  // Individual TikTok controls still use their own bounded hydration waits.
  await waitForPlatformPageReady(page, { timeoutMs: tikTokPageReadyWaitMs });
}

/**
 * Treat Chromium's 403/chrome-error surface as recoverable once. This is the
 * programmatic equivalent of clicking the visible Reload button in the
 * screenshot; the action is allowed to continue only when the reloaded
 * document no longer presents the same error surface.
 */
async function clickTikTokReloadButton(page: EvaluatablePage): Promise<boolean> {
  const selectors = [
    '#reload-button',
    'button#reload-button',
    'button:has-text("Reload")',
    '[role="button"]:has-text("Reload")',
    'button:has-text("Tải lại")',
    '[role="button"]:has-text("Tải lại")',
  ];
  try {
    for (const selector of selectors) {
      const locator = page.locator(selector) as unknown as LocatorLike;
      const count = await locator.count();
      for (let index = 0; index < count; index += 1) {
        const candidate = locator.nth ? locator.nth(index) : locator;
        if (candidate.isVisible && !await candidate.isVisible()) continue;
        if (candidate.isEnabled && !await candidate.isEnabled()) continue;
        if (!candidate.click) continue;
        await candidate.click();
        await waitForTikTokPageReady(page);
        await dismissTikTokBlockingPopup(page);
        await dismissTikTokCloseablePopup(page);
        return !(await hasTikTokDeniedDocument(page)) && !(await hasTikTokErrorSurface(page));
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Retry the current TikTok URL exactly once using browser-native reload. */
async function retryTikTokPageWithReload(page: EvaluatablePage): Promise<boolean> {
  // Drop any stale ByteDance WAF cookie before retrying so the reloaded request
  // does not immediately replay the rejected challenge state.
  await clearTikTokWafChallengeCookie(page);
  if (typeof page.context === 'function') {
    await waitForTikTokUi(page, 1_000, 1_800);
  }
  // Chromium error documents expose an in-page Reload control; prefer that
  // real button when available. When absent, use page.reload() rather than
  // keyboard Control+R because CDP keyboard dispatch stays inside the DOM and
  // does not reload a chrome-error:// document.
  if (await clickTikTokReloadButton(page)) return true;
  if (typeof page.reload === 'function') {
    try {
      await page.reload({ waitUntil: 'commit', timeout: tikTokNavigationTimeoutMs });
      await waitForTikTokPageReady(page);
      await dismissTikTokBlockingPopup(page);
      await dismissTikTokCloseablePopup(page);
      return !(await hasTikTokDeniedDocument(page)) && !(await hasTikTokErrorSurface(page));
    } catch {
      return false;
    }
  }
  if (!page.keyboard?.press) return false;
  try {
    await page.keyboard.press('Control+R');
    await page.waitForTimeout?.(500);
    await waitForTikTokPageReady(page);
    await dismissTikTokBlockingPopup(page);
    await dismissTikTokCloseablePopup(page);
    return !(await hasTikTokDeniedDocument(page)) && !(await hasTikTokErrorSurface(page));
  } catch {
    return false;
  }
}

async function recoverTikTokErrorSurface(page: EvaluatablePage, message: string): Promise<void> {
  if (!(await hasTikTokDeniedDocument(page)) && !(await hasTikTokErrorSurface(page))) return;
  if (await retryTikTokPageWithReload(page)) return;
  throw new Error(message);
}

/**
 * Enter TikTok through the English entry without treating TikTok's own
 * client-side handoff to its feed as a failed campaign navigation. Waiting for
 * `domcontentloaded` on this route is racy: TikTok can replace the document
 * with `/foryou` while Chromium is still resolving the entry navigation, which
 * surfaces as `ERR_ABORTED` from Playwright. We only accept that race when the
 * final document is still on TikTok. We never retry by navigating to
 * `/foryou`; the rest of the flow observes whichever document TikTok mounted.
 */
export async function enterTikTokRoot(page: EvaluatablePage, requestedHomeUrl?: string): Promise<void> {
  void requestedHomeUrl;
  const entryUrls = [tiktokHomeUrl, tiktokVietnameseHomeUrl] as const;
  // Browser sessions normally already have a healthy /en or /vi-VN/ entry.
  // Reuse it and never send a campaign through TikTok's bare root.
  if ((isTikTokCanonicalHomeUrl(page.url()))
    && !(await hasTikTokDeniedDocument(page))
    && !(await hasTikTokErrorSurface(page))) {
    await waitForTikTokPageReady(page);
    return;
  }

  let lastError: unknown;
  let reloadAttempted = false;
  for (const homeUrl of entryUrls) {
    try {
      await navigateTikTokUrl(page, homeUrl);
      await waitForTikTokPageReady(page);
      if (!(await hasTikTokDeniedDocument(page)) && !(await hasTikTokErrorSurface(page))) return;
      if (await retryTikTokPageWithReload(page)
        && !(await hasTikTokDeniedDocument(page))
        && !(await hasTikTokErrorSurface(page))) return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastError = error;
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE|HTTP ERROR 403/i.test(message) && !reloadAttempted) {
        reloadAttempted = true;
        if (await retryTikTokPageWithReload(page)
          && !(await hasTikTokDeniedDocument(page))
          && !(await hasTikTokErrorSurface(page))) return;
      }
      // TikTok may replace the localized document with /foryou while the commit
      // navigation is still settling. Reuse that usable shell; otherwise try
      // the English fallback before surfacing the navigation error.
      if ((isTikTokNavigationRace(message) || isTikTokNavigationTimeout(message))
        && isTikTokHomeShellUrl(page.url())
        && !(await hasTikTokDeniedDocument(page))
        && !(await hasTikTokErrorSurface(page))) {
        await waitForTikTokPageReady(page);
        return;
      }
    }
    await waitForTikTokUi(page, 350, 700);
  }
  if (lastError) throw lastError;
  throw new Error('TikTok không mở được trang bắt đầu');
}

function isTikTokCanonicalHomeUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.hostname === 'www.tiktok.com'
      && (url.pathname === '/en' || url.pathname === '/en/' || url.pathname === '/vi-VN' || url.pathname === '/vi-VN/');
  } catch {
    return false;
  }
}

// Keep the internal name at call sites that specifically mean the initial
// home-feed transition. The exported entry helper is also used by the adapter
// so every TikTok action starts from the same localized entry flow.
const gotoTikTokHomeEntry = enterTikTokRoot;

async function searchTikTokFromHome(
  page: EvaluatablePage,
  query: string,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<boolean> {
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  let searchInput = await firstVisibleLocator(page, [
    'input[data-e2e="search-user-input"]',
    'input[aria-label*="Search"]',
    'input[placeholder*="Search"]',
    'input[placeholder*="Tìm kiếm"]',
    'input[type="search"]',
  ]);

  // On some responsive layouts the search field is opened by the header icon.
  // Click that control first, then resolve the input again after the panel has
  // had time to mount.
  for (let attempt = 0; !searchInput && attempt < 2; attempt += 1) {
    await dismissTikTokBlockingPopup(page);
    await dismissTikTokCloseablePopup(page);
    const searchTriggerSelectors = [
      'button[data-e2e="nav-search"]',
      '[data-e2e*="search-icon"]',
      'button[aria-label*="Search"]',
      '[role="searchbox"]',
    ];
    let searchTrigger = await firstVisibleLocator(page, searchTriggerSelectors);
    if (!searchTrigger?.click) break;
    try {
      await searchTrigger.click();
    } catch {
      // A login/onboarding dialog can mount between resolving the header
      // button and the pointer check. Close it, then resolve the target again
      // instead of retrying a stale locator behind the overlay.
      await dismissTikTokCloseablePopup(page);
      await waitForTikTokUi(page, 120, 280);
      searchTrigger = await firstVisibleLocator(page, searchTriggerSelectors);
      if (!searchTrigger?.click) throw new TikTokSearchAutomationError('Không tìm thấy nút mở search TikTok sau khi đóng popup');
      await searchTrigger.click();
    }
    await waitForTikTokUi(page);
    searchInput = await firstVisibleLocator(page, [
      'input[data-e2e="search-user-input"]',
      'input[aria-label*="Search"]',
      'input[placeholder*="Search"]',
      'input[placeholder*="Tìm kiếm"]',
      'input[type="search"]',
    ]);
  }

  if (!searchInput?.fill) throw new Error('Không tìm thấy ô search TikTok trên trang chủ');
  await dismissTikTokBlockingPopup(page);
  await searchInput.click?.();
  await waitForTikTokUi(page, 250, 550);
  await searchInput.fill(query);
  await waitForTikTokUi(page, 250, 550);

  if (searchInput.press) {
    await searchInput.press('Enter');
  } else {
    const submit = await firstLocator(page, [
      'button[data-e2e*="search"]',
      'button[aria-label*="Search"]',
    ]);
    if (!submit?.click) throw new Error('Không tìm thấy nút submit search TikTok');
    await submit.click();
  }
  await waitForTikTokPageReady(page);
  // TikTok first renders the default Top result surface.  On a cold
  // anonymous profile the Videos tab can be visible before Top has hydrated;
  // switching immediately can leave the page with an empty result surface or
  // mount the login/captcha dialog on top of the tab.  Let Top settle first,
  // closing only an optional closeable dialog when it appears.
  const topVerificationSeen = await waitForTikTokTopResults(page, captchaSolver);
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  await clickTikTokVideoTab(page, query);
  const videoVerificationSeen = await waitForTikTokVideoResults(page, captchaSolver);
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  return topVerificationSeen || videoVerificationSeen;
}

/**
 * Find a TikTok profile through TikTok's own home/search UI. Direct profile
 * navigation is intentionally not used here: the same profile route can
 * return TikTok's generic error page when it is opened as a cold navigation,
 * while the profile renders normally after a search result click.
 */
async function searchTikTokProfileFromHome(
  page: EvaluatablePage,
  username: string,
  captchaSolver?: TikTokRotateCaptchaSolver,
  recoveryAttempt = 0,
): Promise<void> {
  const targetUsername = normalizeTikTokUsername(username);
  if (!targetUsername) throw new Error('Username TikTok rỗng');
  const searchQuery = recoveryAttempt >= 2 ? targetUsername : `@${targetUsername}`;

  await enterTikTokRoot(page);
  await waitForTikTokPageReady(page);
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);

  let searchInput = await firstVisibleLocator(page, [
    'input[data-e2e="search-user-input"]',
    'input[aria-label*="Search" i]',
    'input[placeholder*="Search" i]',
    'input[placeholder*="Tìm kiếm" i]',
    'input[type="search"]',
  ]);

  // Compact layouts render only the search trigger until it is clicked.
  for (let attempt = 0; !searchInput && attempt < 2; attempt += 1) {
    const trigger = await firstVisibleLocator(page, [
      'button[data-e2e="nav-search"]',
      '[data-e2e*="search-icon" i]',
      'button[aria-label*="Search" i]',
      '[role="searchbox"]',
    ]);
    if (!trigger?.click) break;
    await trigger.click();
    await waitForTikTokActionDelay(page);
    searchInput = await firstVisibleLocator(page, [
      'input[data-e2e="search-user-input"]',
      'input[aria-label*="Search" i]',
      'input[placeholder*="Search" i]',
      'input[placeholder*="Tìm kiếm" i]',
      'input[type="search"]',
    ]);
  }

  if (!searchInput?.fill) throw new Error('Không tìm thấy ô search TikTok để tìm profile');
  await searchInput.click?.();
  await waitForTikTokActionDelay(page);
  // Prefixing the exact handle keeps TikTok on the user-result path for
  // handles that also occur in unrelated video captions or hashtags.
  await searchInput.fill(searchQuery);
  await waitForTikTokActionDelay(page);
  if (searchInput.press) {
    await searchInput.press('Enter');
  } else {
    const submit = await firstVisibleLocator(page, [
      'button[data-e2e*="search" i]',
      'button[aria-label*="Search" i]',
    ]);
    if (!submit?.click) throw new Error('Không tìm thấy nút submit search profile TikTok');
    await submit.click();
  }

  await waitForTikTokPageReady(page);
  let usersTabClicked = false;
  let videoTabTried = false;
  let errorRetryCount = 0;
  let fallbackTabIndex = 0;
  const fallbackTabs = [/^top$/, /^videos?$/];
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    await dismissTikTokBlockingPopup(page);
    await dismissTikTokCloseablePopup(page);
    const state = await inspectTikTokSearchState(page);
    if (state.verificationRequired) {
      const solved = await solveVisibleTikTokRotateCaptcha(page, captchaSolver);
      if (!solved.solved) {
        throw new TikTokVerificationRequiredError(
          `TikTok CAPTCHA chưa được giải khi tìm profile${solved.reason ? `: ${solved.reason}` : '.'}`,
        );
      }
      await waitForTikTokActionDelay(page);
      continue;
    }

    // The default Top surface often wraps the user card around several
    // nested video links. Switch to the dedicated Users surface before
    // resolving the exact profile so a click cannot land on a child video.
    if (recoveryAttempt === 0 && !usersTabClicked) {
      usersTabClicked = await clickTikTokUsersTab(page);
      if (usersTabClicked) {
        await waitForTikTokPageReady(page);
        await waitForTikTokActionDelay(page);
        continue;
      }
    }

    // If the first exact user-card click reaches TikTok's generic profile
    // error surface, restart from Home and use the creator link on the video
    // result surface. It is still an ordinary search -> exact profile click,
    // but it avoids reusing a broken Users response from the same session.
    if (recoveryAttempt > 0 && !videoTabTried) {
      try {
        await clickTikTokVideoTab(page, searchQuery);
        videoTabTried = true;
        await waitForTikTokPageReady(page);
        await waitForTikTokActionDelay(page);
        continue;
      } catch {
        videoTabTried = true;
      }
    }

    // Logged-in TikTok sessions can reject the Users API while still serving
    // the same query on the Videos surface. Try that rendered tab before
    // retrying the error page; its cards include the exact creator profile
    // anchors, so the next step is still a normal search-result click.
    if (await hasTikTokErrorSurface(page) && !videoTabTried) {
      try {
        await clickTikTokVideoTab(page, `@${targetUsername}`);
        videoTabTried = true;
        await waitForTikTokPageReady(page);
        await waitForTikTokActionDelay(page);
        continue;
      } catch {
        videoTabTried = true;
      }
    }

    // TikTok sometimes paints the search shell successfully but returns its
    // generic server error for the first Users request. A normal retry from
    // the rendered UI can recover it; never reload the profile URL as a
    // workaround because that reintroduces the cold-navigation block.
    if (await hasTikTokErrorSurface(page)) {
      if (errorRetryCount >= 2) {
        const fallbackTab = fallbackTabs[fallbackTabIndex++];
        if (fallbackTab && await clickTikTokSearchTab(page, fallbackTab)) {
          errorRetryCount = 0;
          usersTabClicked = true;
          await waitForTikTokPageReady(page);
          await waitForTikTokActionDelay(page);
          continue;
        }
        break;
      }
      const retry = await firstVisibleLocatorWithText(page, ['button', 'a'], 'try again')
        ?? await firstVisibleLocatorWithText(page, ['button', 'a'], 'refresh');
      if (!retry?.click) break;
      errorRetryCount += 1;
      await retry.click();
      await waitForTikTokPageReady(page);
      await waitForTikTokActionDelay(page);
      continue;
    }

    const profileResult = await findTikTokProfileSearchResult(page, targetUsername);
    if (profileResult?.click) {
      await waitForTikTokActionDelay(page);
      const profileClicked = await clickTikTokProfileSearchResult(page, profileResult, targetUsername);
      if (!profileClicked) {
        // Some TikTok search cards expose the profile text as a nested element
        // but attach navigation only to the parent anchor. The helper retries
        // through that anchor/hit target without ever constructing a profile
        // URL, preserving the Home -> Search -> exact result flow.
        await waitForTikTokUi(page, 450, 850);
        continue;
      }
      await dismissTikTokBlockingPopup(page);
      await dismissTikTokCloseablePopup(page);
      // A profile click can mount BDTuring after the search-page probe has
      // completed. Resolve that challenge before classifying the profile
      // route; otherwise TikTok's generic error shell hides a usable profile.
      await ensureTikTokCommentCaptchaSolved(page, captchaSolver);
      const currentUsername = extractTikTokUsernameFromUrl(page.url());
      if (currentUsername === targetUsername) {
        if (await hasTikTokProfileSurface(page)) return;
        if (await hasTikTokErrorSurface(page)) {
          // A profile route can finish its first request with TikTok's generic
          // error shell even though the same route becomes usable after the
          // rendered Refresh action. Try that recovery on the route we just
          // reached before rebuilding the search state.
          for (let refreshAttempt = 0; refreshAttempt < 2; refreshAttempt += 1) {
            const refresh = await firstVisibleLocatorWithText(page, ['button', 'a'], 'refresh')
              ?? await firstVisibleLocatorWithText(page, ['button', 'a'], 'try again');
            if (!refresh?.click) break;
            await refresh.click();
            await waitForTikTokPageReady(page);
            await dismissTikTokBlockingPopup(page);
            await dismissTikTokCloseablePopup(page);
            await ensureTikTokCommentCaptchaSolved(page, captchaSolver);
            if (await hasTikTokProfileSurface(page)) return;
          }
          if (recoveryAttempt < 2) {
            await waitForTikTokActionDelay(page);
            return searchTikTokProfileFromHome(page, username, captchaSolver, recoveryAttempt + 1);
          }
        }
      }
    }

    // Some desktop builds put profile cards only under the Users tab. Click
    // that visible tab once, then keep resolving the exact username from the
    // live DOM instead of guessing a profile URL.
    if (!usersTabClicked) {
      usersTabClicked = await clickTikTokUsersTab(page);
      if (usersTabClicked) {
        await waitForTikTokPageReady(page);
        continue;
      }
    }
    await waitForTikTokUi(page, 450, 850);
  }

  const diagnostics = await describeTikTokProfileSearchSurface(page, targetUsername);
  throw new Error(`TikTok không tìm thấy profile @${targetUsername} từ kết quả search${diagnostics ? ` (${diagnostics})` : ''}`);
}

async function findTikTokProfileSearchResult(
  page: EvaluatablePage,
  targetUsername: string,
): Promise<LocatorLike | undefined> {
  const selectors = [
    'main a[href*="/@"]',
    '[data-e2e*="search" i] a[href*="/@"]',
    'a[href*="/@"]',
  ];
  for (const selector of selectors) {
    const links = page.locator(selector) as unknown as LocatorLike;
    const count = await links.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = links.nth ? links.nth(index) : links;
      if (!await isLocatorVisible(candidate)) continue;
      const href = await candidate.getAttribute?.('href');
      if (extractTikTokUsernameFromUrl(href) !== targetUsername) continue;
      // Search-user cards can wrap a grid of video links inside the profile
      // anchor. Clicking the anchor's center then activates one of those
      // nested videos. Target the profile label/paragraph first so the click
      // lands on the profile header itself.
      const profileLabel = candidate.locator?.('p')?.first?.();
      if (profileLabel && await isLocatorVisible(profileLabel)) return profileLabel;
      return candidate;
    }
  }
  return undefined;
}

async function clickTikTokProfileSearchResult(
  page: EvaluatablePage,
  result: LocatorLike,
  targetUsername: string,
): Promise<boolean> {
  const alreadyOnTarget = (): boolean => extractTikTokUsernameFromUrl(page.url()) === targetUsername;

  // First use the semantic locator click. A short second attempt is useful
  // when TikTok has just mounted the result card and the first click lands
  // before its client-side handler is attached.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt === 0) {
      await result.click?.();
    } else if (page.mouse && result.boundingBox) {
      const box = await result.boundingBox();
      if (box) {
        const x = box.x + box.width / 2;
        const y = box.y + box.height / 2;
        await page.mouse.move(x, y, { steps: 4 });
        await page.mouse.down();
        await page.mouse.up();
      }
    }
    await waitForTikTokPageReady(page);
    if (alreadyOnTarget()) return true;
  }

  // If the nested label was not a hit target, retry the exact anchor exposed
  // by the current search DOM. This is still a UI click on the rendered result,
  // never a direct navigation to a guessed profile URL.
  for (const selector of [
    `a[href="/@${targetUsername}"]`,
    `a[href="https://www.tiktok.com/@${targetUsername}"]`,
  ]) {
    const anchors = page.locator(selector) as unknown as LocatorLike;
    const count = await anchors.count();
    for (let index = 0; index < count; index += 1) {
      const anchor = anchors.nth ? anchors.nth(index) : anchors;
      if (!await isLocatorVisible(anchor)) continue;
      await anchor.click?.();
      await waitForTikTokPageReady(page);
      if (alreadyOnTarget()) return true;
    }
  }
  return false;
}

async function clickTikTokUsersTab(page: EvaluatablePage): Promise<boolean> {
  const selectors = [
    'a[href*="/search/user"]',
    '[role="tab"]',
    'button',
  ];
  for (const selector of selectors) {
    const candidates = page.locator(selector) as unknown as LocatorLike;
    const count = await candidates.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = candidates.nth ? candidates.nth(index) : candidates;
      if (!await isLocatorVisible(candidate)) continue;
      const label = normalizeTikTokUiText(
        `${await candidate.textContent?.() ?? ''} ${await candidate.getAttribute?.('aria-label') ?? ''}`,
      );
      if (!/^(users?|người dùng|tài khoản)$/.test(label)) continue;
      if (!candidate.click) continue;
      await candidate.click();
      return true;
    }
  }
  return false;
}

async function clickTikTokSearchTab(page: EvaluatablePage, expected: RegExp): Promise<boolean> {
  for (const selector of ['[role="tab"]', 'a', 'button']) {
    const candidates = page.locator(selector) as unknown as LocatorLike;
    const count = await candidates.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = candidates.nth ? candidates.nth(index) : candidates;
      if (!await isLocatorVisible(candidate)) continue;
      const label = normalizeTikTokUiText(
        `${await candidate.textContent?.() ?? ''} ${await candidate.getAttribute?.('aria-label') ?? ''}`,
      );
      if (!expected.test(label) || !candidate.click) continue;
      await candidate.click();
      return true;
    }
  }
  return false;
}

function extractTikTokUsernameFromUrl(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value, tiktokHomeUrl);
    const match = parsed.pathname.match(/^\/@([a-zA-Z0-9._-]+)\/?$/);
    return match ? normalizeTikTokUsername(match[1] ?? '') : undefined;
  } catch {
    return undefined;
  }
}

async function describeTikTokProfileSearchSurface(
  page: EvaluatablePage,
  targetUsername: string,
): Promise<string | undefined> {
  if (!page.evaluate) return undefined;
  try {
    const snapshot = await page.evaluate((expected) => {
      const visible = (element: Element): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.opacity !== '0'
          && element.getClientRects().length > 0;
      };
      const anchors = [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/@"]')]
        .filter(visible)
        .slice(0, 20)
        .map((anchor) => ({ href: anchor.getAttribute('href'), text: (anchor.innerText || anchor.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 160) }));
      return {
        url: location.href,
        expected,
        anchors,
        body: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
      };
    }, targetUsername);
    return JSON.stringify(snapshot).slice(0, 2_000);
  } catch {
    return undefined;
  }
}

async function waitForTikTokTopResults(
  page: EvaluatablePage,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<boolean> {
  await waitForTikTokPageReady(page);
  const deadline = Date.now() + tikTokTopResultsWaitMs;
  const canWait = Boolean(page.waitForTimeout);
  let verificationSeen = false;
  while (Date.now() < deadline) {
    await dismissTikTokBlockingPopup(page);
    await dismissTikTokCloseablePopup(page);
    const state = await inspectTikTokSearchState(page);
    if (state.verificationRequired) {
      const solved = await solveVisibleTikTokRotateCaptcha(page, captchaSolver);
      if (solved.solved) {
        await waitForTikTokUi(page, 700, 1_100);
        continue;
      }
      verificationSeen = true;
      // A closeable login/captcha dialog is allowed to disappear.  If the
      // verification surface remains after that, fail closed instead of
      // pretending that an empty result is a successful search.
      await waitForTikTokUi(page, 180, 360);
      const afterClose = await inspectTikTokSearchState(page);
      if (afterClose.verificationRequired) {
        throw new TikTokVerificationRequiredError(
          `TikTok CAPTCHA chưa được giải${solved.reason ? `: ${solved.reason}` : '.'}`,
        );
      }
    }
    const surface = await inspectTikTokResultSurface(page);
    if (surface.explicitEmpty || surface.visibleVideoLinks > 0) return verificationSeen;
    if (!canWait) return verificationSeen;
    await waitForTikTokUi(page, 350, 650);
  }
  return verificationSeen;
}

async function waitForTikTokVideoResults(
  page: EvaluatablePage,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<boolean> {
  await waitForTikTokPageReady(page);
  const deadline = Date.now() + tikTokSearchResultsWaitMs;
  const canWait = Boolean(page.waitForTimeout);
  let verificationSeen = false;
  while (Date.now() < deadline) {
    await dismissTikTokBlockingPopup(page);
    await dismissTikTokCloseablePopup(page);
    const state = await inspectTikTokSearchState(page);
    if (state.verificationRequired) {
      const solved = await solveVisibleTikTokRotateCaptcha(page, captchaSolver);
      if (solved.solved) {
        await waitForTikTokUi(page, 700, 1_100);
        continue;
      }
      verificationSeen = true;
      await waitForTikTokUi(page, 180, 360);
      const afterClose = await inspectTikTokSearchState(page);
      if (afterClose.verificationRequired) {
        throw new TikTokVerificationRequiredError(
          `TikTok CAPTCHA chưa được giải${solved.reason ? `: ${solved.reason}` : '.'}`,
        );
      }
    }
    const surface = await inspectTikTokResultSurface(page);
    if (surface.explicitEmpty || surface.visibleVideoLinks > 0) return verificationSeen;
    if (!canWait) return verificationSeen;
    await waitForTikTokUi(page, 350, 650);
  }
  return verificationSeen;
}

async function inspectTikTokResultSurface(page: EvaluatablePage): Promise<{ visibleVideoLinks: number; explicitEmpty: boolean }> {
  if (!page.evaluate) return { visibleVideoLinks: 0, explicitEmpty: false };
  try {
    const result = await page.evaluate(() => {
      const visible = (element: Element): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && element.getClientRects().length > 0;
      };
      const bodyText = document.body?.innerText ?? '';
      const explicitEmpty = /no results|no videos|didn't find|nothing found|không tìm thấy|không có kết quả|không có video/i.test(bodyText);
      const visibleVideoLinks = [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"]')]
        .filter(visible)
        .length;
      return { visibleVideoLinks, explicitEmpty };
    });
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const surface = result as { visibleVideoLinks?: unknown; explicitEmpty?: unknown };
      return {
        visibleVideoLinks: typeof surface.visibleVideoLinks === 'number' ? surface.visibleVideoLinks : 0,
        explicitEmpty: surface.explicitEmpty === true,
      };
    }
  } catch {
    // The caller still has the bounded wait and the later extraction/state
    // checks as a fallback for lightweight BrowserPage implementations.
  }
  return { visibleVideoLinks: 0, explicitEmpty: false };
}

/** Switch Search to the Video/Videos result type before collecting cards. */
async function clickTikTokVideoTab(page: EvaluatablePage, query: string): Promise<void> {
  const tabSelectors = [
    'a[href*="/search/video"]',
    'button[data-e2e*="search-video"]',
    '[data-e2e*="search-video"]',
    '[role="tab"]',
    '[role="link"]',
    'button',
    'a',
  ];
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  const tab = await firstTikTokVideoTabForQuery(page, tabSelectors, query);
  if (tab?.click) {
    try {
      await tab.click();
      await waitForTikTokPageReady(page);
      if (isTikTokVideoSearchForQuery(page.url(), query)) return;
    } catch {
      await dismissTikTokCloseablePopup(page);
      await dismissTikTokBlockingPopup(page);
      const refreshed = await firstTikTokVideoTabForQuery(page, tabSelectors, query);
      if (refreshed?.click) {
        await refreshed.click();
        await waitForTikTokPageReady(page);
        if (isTikTokVideoSearchForQuery(page.url(), query)) return;
      }
    }
  }

  // Some TikTok builds navigate directly to /search/video after Enter.  Do
  // not accept a stale shared-profile URL for a different query.
  if (isTikTokVideoSearchForQuery(page.url(), query)) return;
  throw new TikTokSearchAutomationError('Không tìm thấy tab Video trên trang kết quả TikTok');
}

async function firstTikTokVideoTabForQuery(
  page: EvaluatablePage,
  selectors: string[],
  query: string,
): Promise<LocatorLike | undefined> {
  const expectedQuery = normalizeSearchQuery(query);
  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (!await isLocatorVisible(candidate)) continue;
      const text = normalizeTikTokUiText(await candidate.textContent?.());
      const ariaLabel = normalizeTikTokUiText(await candidate.getAttribute?.('aria-label'));
      if (text !== 'videos' && text !== 'video' && ariaLabel !== 'videos' && ariaLabel !== 'video') continue;
      const href = await candidate.getAttribute?.('href');
      if (href) {
        let url: URL;
        try { url = new URL(href, page.url()); } catch { continue; }
        if (!/\/search\/video(?:[/?]|$)/i.test(url.pathname)) continue;
        const candidateQuery = url.searchParams.get('q');
        if (candidateQuery && normalizeSearchQuery(candidateQuery) !== expectedQuery) continue;
      }
      return candidate;
    }
  }
  return undefined;
}

function normalizeSearchQuery(value: string | null | undefined): string {
  return (value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLocaleLowerCase();
}

function isTikTokVideoSearchForQuery(urlValue: string, query: string): boolean {
  try {
    const url = new URL(urlValue);
    return /\/search\/video(?:[/?]|$)/i.test(url.pathname)
      && normalizeSearchQuery(url.searchParams.get('q')) === normalizeSearchQuery(query);
  } catch {
    return false;
  }
}

async function firstTikTokForYouLabel(page: BrowserPage): Promise<LocatorLike | undefined> {
  const directForYou = await firstVisibleLocator(page, [
    'button[aria-label="For You"]',
    'a[aria-label="For You"]',
    '[role="tab"][aria-label="For You"]',
    '[role="link"][aria-label="For You"]',
    '[data-e2e="nav-for-you"]',
    '[data-e2e="nav-foryou"]',
    '[data-e2e="nav-home"]',
    '[data-e2e="nav-home-feed"]',
    '[data-e2e*="for-you"]',
    '[data-e2e*="for_you"]',
    'a[href="/foryou"]',
    'a[href="/foryou/"]',
    'a[href^="/foryou?"]',
  ]);
  if (directForYou) return directForYou;

  // At narrow widths TikTok collapses the label to an icon. In that layout
  // the accessible text may disappear too, but the navigation test id stays
  // attached to the home/For You control.
  const iconNavigation = await firstVisibleLocator(page, [
    '[data-testid="nav-home"]',
    '[data-testid="nav-foryou"]',
    '[data-testid="nav-for-you"]',
    '[data-e2e*="nav-home"]',
    '[data-e2e*="nav-foryou"]',
    '[data-e2e*="nav-for-you"]',
  ]);
  if (iconNavigation) return iconNavigation;

  const labels = await findLocators(page, ['div.TUXButton-label', '[class~="TUXButton-label"]']);
  for (const label of labels) {
    const text = normalizeTikTokUiText(await label.textContent?.());
    if (text !== 'for you') continue;
    if (await isLocatorVisible(label)) return label;

    // TikTok's compact side navigation keeps the text label in the DOM but
    // visually collapses it. The parent nav button remains the real click
    // target, so resolve that visible button after identifying the label.
    const visibleButton = await firstVisibleLocator(page, [
      'button[aria-label="For You"]',
      'a[aria-label="For You"]',
      '[role="tab"][aria-label="For You"]',
      'button:has(div.TUXButton-label)',
    ]);
    if (visibleButton) return visibleButton;
  }

  // Some TikTok builds render the nav item as a plain link and omit the
  // TUXButton-label class entirely. Match the visible accessible text as a
  // final DOM-shape-independent fallback.
  const visibleTextTarget = await firstVisibleLocatorWithText(page, [
    'a[href="/"]',
    'a[href="/foryou"]',
    'a[href="/foryou/"]',
    'a',
    'button',
    '[role="link"]',
    '[role="tab"]',
  ], 'for you');
  if (visibleTextTarget) return visibleTextTarget;

  const vietnameseTextTarget = await firstVisibleLocatorWithText(page, [
    'a[href="/"]',
    'a[href="/foryou"]',
    'a[href="/foryou/"]',
    'a',
    'button',
    '[role="link"]',
    '[role="tab"]',
  ], 'dành cho bạn');
  if (vietnameseTextTarget) return vietnameseTextTarget;

  // A few Playwright-compatible test/embedded page implementations do not
  // expose textContent on locators. The class is specific enough to use the
  // first label as a safe fallback in that case.
  return labels.length > 0 && labels.every((label) => !label.textContent) ? labels[0] : undefined;
}

async function hasTikTokFeedSurface(page: EvaluatablePage): Promise<boolean> {
  try {
    const videos = page.locator('a[href*="/video/"]') as unknown as LocatorLike;
    const count = await videos.count();
    for (let index = 0; index < Math.min(count, 8); index += 1) {
      const candidate = videos.nth ? videos.nth(index) : videos;
      if (await isLocatorVisible(candidate)) return true;
    }
    if (page.evaluate) {
      return await page.evaluate(() => Boolean(document.querySelector(
        '[data-e2e*="recommend-list-item" i], [data-e2e*="video-card" i], [data-e2e*="feed-item" i]',
      )));
    }
  } catch {
    // The root document may still be replacing itself; let the normal retry
    // window continue instead of treating that transient state as a feed.
  }
  return false;
}

async function isTikTokForYouSurface(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    return await page.evaluate(() => /^\/(?:foryou)?\/?$/i.test(location.pathname)
      || Boolean(document.querySelector(
        '[data-e2e*="recommend" i], [data-e2e*="feed-item" i], [data-e2e*="video-card" i]',
      )));
  } catch {
    return false;
  }
}

async function firstVisibleLocator(page: BrowserPage, selectors: string[]): Promise<LocatorLike | undefined> {
  // Do not stop after the first selector that has hidden matches. Responsive
  // TikTok layouts often keep a hidden desktop control while rendering the
  // clickable mobile/compact control under a later selector.
  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (await isLocatorVisible(candidate)) return candidate;
    }
  }
  return undefined;
}

async function firstVisibleLocatorWithText(
  page: BrowserPage,
  selectors: string[],
  expectedText: string,
): Promise<LocatorLike | undefined> {
  const expected = normalizeTikTokUiText(expectedText);
  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (!await isLocatorVisible(candidate)) continue;
      const text = normalizeTikTokUiText(await candidate.textContent?.());
      const ariaLabel = normalizeTikTokUiText(await candidate.getAttribute?.('aria-label'));
      if (text === expected || ariaLabel === expected) return candidate;
    }
  }
  return undefined;
}

async function dismissTikTokBlockingPopup(page: EvaluatablePage): Promise<void> {
  // The first-visit guide is currently labelled "Got it". Keep the selector
  // broad because TikTok has used both a regular button and a role=button
  // wrapper for the same control.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const gotIt = await firstVisibleLocatorWithText(page, [
      '#tux-web-canary-1-modal-overlay button',
      '#tux-web-canary-1-modal-overlay [role="button"]',
      '[data-testid*="modal"] button',
      'button',
      '[role="button"]',
      '[data-e2e*="got"]',
      '[aria-label*="Got it"]',
    ], 'got it');
    let dismissed = false;
    if (gotIt?.click) {
      try {
        await gotIt.click();
        dismissed = true;
      } catch {
        // The guide may be replacing its overlay at the same time as the
        // click. Fall through to the DOM-backed action below.
      }
    }
    if (!dismissed) dismissed = await clickTikTokGuideButtonInDom(page);
    if (!dismissed && !(await hasVisibleTikTokBlockingOverlay(page))) return;
    await waitForTikTokUi(page, 120, 260);
    if (!(await hasVisibleTikTokBlockingOverlay(page))) return;
  }
}

/** Close optional login/captcha dialogs without logging in or solving a challenge. */
async function dismissTikTokCloseablePopup(page: EvaluatablePage): Promise<void> {
  // CAPTCHA is a blocking verification surface, not an optional TikTok
  // dialog. Never let the generic popup cleanup click its close button.
  if (await hasVisibleTikTokCaptcha(page)) return;

  const closeSelectors = [
    '#tux-portal-container [role="dialog"] [class*="CloseButtonWrapper"]',
    '#tux-portal-container [role="dialog"] button[class*="ButtonHeaderIcon"]',
    '#tux-portal-container [role="dialog"] button[aria-label*="close" i]',
    '#tux-portal-container button[class*="ButtonHeaderIcon"]',
    '#tux-portal-container button[aria-label*="close" i]',
    '[data-floating-ui-portal] button[class*="ButtonHeaderIcon"]',
    '[role="dialog"] button[class*="ButtonHeaderIcon"]',
    '[role="dialog"] [class*="CloseButtonWrapper"]',
    '[role="dialog"] button[aria-label*="close" i]',
    '[role="dialog"] [data-e2e*="close"]',
    '[role="dialog"] [data-testid*="close"]',
    '[data-floating-ui-portal] button[aria-label*="close" i]',
    '[data-testid*="modal"] button[aria-label*="close" i]',
    '[data-e2e*="modal"] button[aria-label*="close" i]',
    'button[aria-label="Close"]',
    'button[aria-label*="close" i]',
    '[data-e2e*="close"]',
    '[data-testid*="close"]',
  ];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    // TikTok leaves exiting dialogs mounted for a short time. Search from
    // the last visible match so an older dialog cannot consume the click
    // while the topmost onboarding/login/captcha dialog remains open.
    const close = await lastVisibleLocator(page, closeSelectors);
    let dismissed = false;
    if (close?.click) {
      try {
        await close.click();
        dismissed = true;
      } catch {
        // A popup can be replaced while the close button is being clicked.
      }
    }
    if (!dismissed) dismissed = await clickTikTokCloseButtonInDom(page);
    if (!dismissed && await hasVisibleTikTokCloseablePopup(page) && page.keyboard?.press) {
      try {
        await page.keyboard.press('Escape');
        dismissed = true;
      } catch {
        // Keep the dialog state intact if keyboard input is unavailable.
      }
    }
    if (!dismissed) return;
    await waitForTikTokUi(page, 100, 240);
    if (!(await hasVisibleTikTokCloseablePopup(page))) return;
  }
}

async function clickTikTokCloseButtonInDom(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    const result = await page.evaluate((captchaSelector) => {
      const selector = captchaSelector ?? '';
      const normalize = (value: string | null | undefined): string => (value ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase();
      const isCaptchaRoot = (root: HTMLElement): boolean => root.matches(selector)
        || Boolean(root.querySelector(selector));
      const roots = [...document.querySelectorAll<HTMLElement>(
        '[role="dialog"], [data-floating-ui-portal], [data-testid*="modal"], [data-e2e*="modal"]',
      )];
      const visible = (element: HTMLElement): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && element.getClientRects().length > 0;
      };
      for (const root of roots.reverse()) {
        if (!visible(root)) continue;
        if (isCaptchaRoot(root)) continue;
        const candidates = [...root.querySelectorAll<HTMLElement>(
          'button, [role="button"], [data-e2e*="close"], [data-testid*="close"], [class*="CloseButtonWrapper"]',
        )];
        const target = candidates.reverse().find((element) => {
          if (!visible(element)) return false;
          const className = typeof element.className === 'string' ? element.className : '';
          if (/ButtonHeaderIcon|CloseButtonWrapper/i.test(className)) return true;
          const label = normalize(element.getAttribute('aria-label')) || normalize(element.textContent);
          return label === 'close' || label === 'dismiss' || label === 'cancel' || label === 'x';
        });
        if (target) {
          target.click();
          return true;
        }
      }
      return false;
    }, TIKTOK_CAPTCHA_ROOT_SELECTOR);
    return result === true;
  } catch {
    return false;
  }
}

async function hasVisibleTikTokCloseablePopup(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    const result = await page.evaluate((captchaSelector) => {
      const selector = captchaSelector ?? '';
      const isCaptchaRoot = (root: HTMLElement): boolean => root.matches(selector)
        || Boolean(root.querySelector(selector));
      const roots = [...document.querySelectorAll<HTMLElement>(
        '[role="dialog"], [data-floating-ui-portal], [data-testid*="modal"], [data-e2e*="modal"]',
      )];
      const overlay = document.querySelector<HTMLElement>('#tux-web-canary-1-modal-overlay');
      if (overlay) {
        const overlayStyle = window.getComputedStyle(overlay);
        const overlayVisible = overlayStyle.display !== 'none'
          && overlayStyle.visibility !== 'hidden'
          && overlay.getClientRects().length > 0;
        const portal = overlay.closest<HTMLElement>('[data-floating-ui-portal]') ?? overlay.parentElement;
        if (overlayVisible && portal && !isCaptchaRoot(portal) && portal.querySelector('button, [role="button"]')) return true;
      }
      return roots.some((root) => {
        const style = window.getComputedStyle(root);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && root.getClientRects().length > 0
          && !isCaptchaRoot(root)
          && Boolean(root.querySelector('button, [role="button"], [data-e2e*="close"], [data-testid*="close"], [class*="CloseButtonWrapper"]'));
      });
    }, TIKTOK_CAPTCHA_ROOT_SELECTOR);
    return result === true;
  } catch {
    return false;
  }
}

/** CAPTCHA/BDTuring roots are protected from all generic popup cleanup. */
async function hasVisibleTikTokCaptcha(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    // Playwright's locator engine pierces open shadow roots, while
    // document.querySelectorAll (used below for frame diagnostics) does not.
    // Check the same protected-root selectors through the live browser API so
    // a shadow-mounted BDTuring widget cannot be mistaken for a normal popup.
    const protectedRoots = page.locator(TIKTOK_CAPTCHA_ROOT_SELECTOR) as unknown as LocatorLike;
    const protectedRootCount = await protectedRoots.count();
    for (let index = 0; index < protectedRootCount; index += 1) {
      const candidate = protectedRoots.nth ? protectedRoots.nth(index) : protectedRoots;
      if (await isLocatorVisible(candidate)) return true;
    }
    for (const selector of [
      'text=Drag the slider to fit the puzzle',
      'text=/drag\\s+the\\s+slider/i',
      'text=/slide\\s+to\\s+complete/i',
    ]) {
      const instruction = page.locator(selector) as unknown as LocatorLike;
      const count = await instruction.count();
      for (let index = 0; index < count; index += 1) {
        const candidate = instruction.nth ? instruction.nth(index) : instruction;
        if (await isLocatorVisible(candidate)) return true;
      }
    }

    const mainFrameHasChallenge = await page.evaluate((captchaSelector) => {
      const isVisible = (element: Element): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.opacity !== '0'
          && element.getClientRects().length > 0;
      };
      const selector = captchaSelector ?? '';
      const roots = [...document.querySelectorAll<HTMLElement>(selector)];
      if (roots.some(isVisible)) return true;

      // The current TikTok BDTuring variant can render the challenge in a
      // generic portal/canvas without a captcha class on the root. Its
      // visible instruction is stable, so use that as a second signal. This
      // also matters when the challenge is mounted only after the comment
      // drawer is opened.
      const bodyText = document.body?.innerText ?? '';
      if (!/drag\s+the\s+slider|slide\s+to\s+complete|verify\s+you\s+are\s+human|security\s+verification/i.test(bodyText)) {
        return false;
      }
      return [...document.querySelectorAll<HTMLElement>(
        '[role="dialog"], [aria-modal="true"], [class*="modal" i], [class*="verify" i], [class*="captcha" i], canvas, iframe',
      )].some(isVisible);
    }, TIKTOK_CAPTCHA_ROOT_SELECTOR);
    if (mainFrameHasChallenge === true) return true;

    // BDTuring sometimes puts the entire visible puzzle in a generic
    // cross-origin iframe. The parent document then contains neither the
    // instruction text nor a captcha-specific class; inspect the child-frame
    // body text and its visible challenge nodes as well.
    for (const frame of page.frames?.().slice(1) ?? []) {
      if (!frame.evaluate) continue;
      try {
        const frameHasChallenge = await frame.evaluate(() => {
          const isVisible = (element: Element): boolean => {
            const style = window.getComputedStyle(element);
            return style.display !== 'none'
              && style.visibility !== 'hidden'
              && style.opacity !== '0'
              && element.getClientRects().length > 0;
          };
          const bodyText = document.body?.innerText ?? '';
          const instruction = /drag\s+the\s+slider|slide\s+to\s+complete|verify\s+you\s+are\s+human|security\s+verification/i.test(bodyText);
          if (!instruction) return false;
          return [...document.querySelectorAll<HTMLElement>(
            '[class*="captcha" i], [class*="verify" i], [class*="slide" i], [id*="captcha" i], [id*="verify" i], canvas, img',
          )].some(isVisible);
        });
        if (frameHasChallenge === true) return true;
      } catch {
        // The frame may detach while TikTok refreshes the challenge.
      }
    }
    return false;
  } catch {
    return false;
  }
}

const TIKTOK_CAPTCHA_ROOT_SELECTOR = [
  '.captcha_verify_container',
  '.captcha-verify-container',
  '[class*="captcha_verify" i]',
  '[class*="captcha-verify" i]',
  '[class*="secsdk-captcha" i]',
  '[data-e2e*="captcha" i]',
  '[data-e2e*="captcha-verify" i]',
  '[class*="bdturing" i]',
  '[class*="captcha" i]',
  '[class*="verify-bar" i]',
  '[class*="verify_bar" i]',
  '[class*="verify-spin" i]',
  '[class*="verify-modal" i]',
  '[class*="verify-dialog" i]',
  '[id*="captcha" i]',
  '[id*="bdturing" i]',
  'iframe[src*="captcha" i]',
  'iframe[src*="bdturing" i]',
].join(', ');

async function lastVisibleLocator(page: BrowserPage, selectors: string[]): Promise<LocatorLike | undefined> {
  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = count - 1; index >= 0; index -= 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (await isLocatorVisible(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Use the guide's own action as a last-resort fallback when Playwright's
 * locator cannot see the button correctly (TikTok sometimes marks the modal
 * subtree aria-hidden while it is still painted and intercepting pointers).
 */
async function clickTikTokGuideButtonInDom(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    const result = await page.evaluate(() => {
      const normalize = (value: string | null | undefined): string => (value ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase();
      const overlay = document.querySelector<HTMLElement>('#tux-web-canary-1-modal-overlay');
      if (!overlay) return false;
      const root = overlay.parentElement ?? document;
      const candidates = [...root.querySelectorAll<HTMLElement>('button, [role="button"], a, input[type="button"]')];
      const target = candidates.find((element) => {
        const label = normalize(element.textContent) || normalize(element.getAttribute('aria-label'));
        return label === 'got it' || label === 'dismiss' || label === 'close guide' || label === 'close tutorial';
      });
      if (!target) return false;
      target.click();
      return true;
    });
    return result === true;
  } catch {
    return false;
  }
}

async function hasVisibleTikTokBlockingOverlay(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    const result = await page.evaluate(() => {
      const overlay = document.querySelector<HTMLElement>('#tux-web-canary-1-modal-overlay');
      if (!overlay) return false;
      const style = window.getComputedStyle(overlay);
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && style.pointerEvents !== 'none'
        && overlay.getClientRects().length > 0;
    });
    return result === true;
  } catch {
    return false;
  }
}

/** Last-resort navigation click after the blocking guide has disappeared. */
async function clickTikTokForYouInDom(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate || await hasVisibleTikTokBlockingOverlay(page)) return false;
  try {
    const result = await page.evaluate(() => {
      const normalize = (value: string | null | undefined): string => (value ?? '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLocaleLowerCase();
      const candidates = [...document.querySelectorAll<HTMLElement>(
        'button[aria-label="For You"], a[aria-label="For You"], [role="tab"][aria-label="For You"], [role="link"][aria-label="For You"], [data-e2e="nav-for-you"], [data-e2e="nav-foryou"], button, a',
      )];
      const target = candidates.find((element) => {
        const label = normalize(element.getAttribute('aria-label')) || normalize(element.textContent);
        const style = window.getComputedStyle(element);
        return label === 'for you'
          && style.display !== 'none'
          && style.visibility !== 'hidden'
          && element.getClientRects().length > 0;
      });
      if (!target) return false;
      target.click();
      return true;
    });
    return result === true;
  } catch {
    return false;
  }
}

function normalizeTikTokUiText(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase()
    .replace(/[.!?]+$/g, '');
}

async function isLocatorVisible(locator: LocatorLike): Promise<boolean> {
  if (!locator.isVisible) return true;
  try {
    return await locator.isVisible();
  } catch {
    return false;
  }
}

async function isLocatorInViewport(page: EvaluatablePage, locator: LocatorLike): Promise<boolean> {
  if (!await isLocatorVisible(locator)) return false;
  // Playwright's isVisible() does not account for clipping by a scrollable
  // ancestor. Use the real element rect when available so a reply button that
  // exists below the comment drawer's fold is not treated as clickable.
  if (locator.evaluate) {
    try {
      return await locator.evaluate((element) => {
        const intersects = (left: number, top: number, right: number, bottom: number) => {
          const rect = element.getBoundingClientRect();
          return rect.right > left && rect.left < right && rect.bottom > top && rect.top < bottom;
        };
        let clip = { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
        let ancestor = element.parentElement;
        while (ancestor) {
          const style = window.getComputedStyle(ancestor);
          if (/(auto|scroll|overlay)/i.test(`${style.overflowX} ${style.overflowY}`)) {
            const rect = ancestor.getBoundingClientRect();
            clip = {
              left: Math.max(clip.left, rect.left),
              top: Math.max(clip.top, rect.top),
              right: Math.min(clip.right, rect.right),
              bottom: Math.min(clip.bottom, rect.bottom),
            };
          }
          ancestor = ancestor.parentElement;
        }
        return intersects(clip.left, clip.top, clip.right, clip.bottom);
      });
    } catch {
      // Fall through to the bounding-box check for a recycled/detached node.
    }
  }
  if (!locator.boundingBox) return true;
  try {
    const box = await locator.boundingBox();
    if (!box) return false;
    const viewport = page.evaluate
      ? await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })).catch(() => ({ width: 0, height: 0 }))
      : { width: 0, height: 0 };
    if (!viewport.width || !viewport.height) return true;
    return box.x + box.width > 0
      && box.y + box.height > 0
      && box.x < viewport.width
      && box.y < viewport.height;
  } catch {
    return false;
  }
}

async function scrollTikTokFeed(page: EvaluatablePage): Promise<void> {
  await scrollSearchResults(page);
}

async function readTikTokForYouFeedSignature(page: EvaluatablePage): Promise<string | undefined> {
  if (!page.evaluate) return undefined;
  try {
    return await page.evaluate(() => {
      const intersectionArea = (element: Element): number => {
        const rect = element.getBoundingClientRect();
        const width = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
        const height = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
        return width * height;
      };
      const videos = [...document.querySelectorAll<HTMLVideoElement>('video')]
        .map(video => ({ video, area: intersectionArea(video) }))
        .filter(item => item.area > 0)
        .sort((left, right) => right.area - left.area);
      const activeVideo = videos[0]?.video;
      const container = activeVideo?.closest<HTMLElement>(
        'article, [data-e2e*="feed" i], [data-e2e*="recommend" i], [class*="DivItemContainer" i], [class*="DivVideoContainer" i]',
      ) ?? activeVideo?.parentElement;
      const videoLink = container?.querySelector<HTMLAnchorElement>('a[href*="/video/"]')
        ?? [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"]')]
          .filter(link => intersectionArea(link) > 0)
          .sort((left, right) => intersectionArea(right) - intersectionArea(left))[0];
      const playerId = activeVideo?.closest<HTMLElement>('[id^="xgwrapper-"]')?.id || '';
      const source = activeVideo?.currentSrc || activeVideo?.src || activeVideo?.poster || '';
      const text = (container?.innerText || container?.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240);
      const href = videoLink ? new URL(videoLink.href, location.href).pathname : location.pathname;
      const signature = `${playerId}|${href}|${source}|${text}`;
      return signature.replace(/\|/g, '').trim() ? signature : undefined;
    });
  } catch {
    return undefined;
  }
}

async function waitForTikTokForYouVideo(page: EvaluatablePage): Promise<void> {
  const deadline = Date.now() + tikTokResultHydrationWaitMs;
  while (Date.now() < deadline) {
    if (await readTikTokForYouFeedSignature(page)) return;
    await waitForTikTokUi(page, 250, 500);
  }
  throw new TikTokSearchAutomationError('TikTok For You chưa hiển thị video sau khi Reload.');
}

/** Close the comment drawer, move one feed item, and verify a new video mounted. */
export async function advanceTikTokForYouFeed(page: EvaluatablePage): Promise<boolean> {
  const before = await readTikTokForYouFeedSignature(page);
  await page.keyboard?.press('Escape').catch(() => undefined);
  await waitForTikTokUi(page, 250, 500);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    let moved = false;
    const nextButton = await firstVisibleLocator(page, [
      'button[data-e2e="feed-navigation-next"]',
      'button[aria-label="Go to next video"]',
      '[role="button"][aria-label="Go to next video"]',
    ]);
    if (nextButton?.click) {
      try {
        await nextButton.click();
        moved = true;
      } catch {
        // TikTok can recycle the control while the feed is moving.
      }
    }
    if (page.keyboard?.press) {
      try {
        if (!moved) {
          await page.keyboard.press('ArrowDown');
          moved = true;
        }
      } catch {
        // Use the native scroll container fallback below.
      }
    }
    await waitForTikTokUi(page, 700, 1_200);
    let after = await readTikTokForYouFeedSignature(page);
    if (after && before && after !== before) return true;

    const scrollState = await scrollSearchResults(page);
    moved = moved || scrollState.moved;
    await waitForTikTokUi(page, 700, 1_200);
    after = await readTikTokForYouFeedSignature(page);
    if (after && (!before || after !== before)) return true;
    if (!before && moved) return true;
  }
  return false;
}

/**
 * Wait for the result list to react to a scroll.
 *
 * Search cards are actionable as soon as their video anchors are mounted. TikTok
 * may keep one or more thumbnails in a pending state for a long time (or leave
 * a CDN request pending indefinitely), so waiting for every image here can hold
 * the campaign for the full hydration timeout even though the next cards are
 * already visible and extractable.
 */
async function waitForTikTokResultsLoad(page: EvaluatablePage, previousVideoCount: number): Promise<void> {
  if (!page.evaluate) {
    await waitForTikTokUi(page, 500, 900);
    return;
  }
  const canWait = Boolean(page.waitForTimeout);
  // Keep this bounded independently from the long safety timeout used while
  // waiting for the very first Search result surface. A scroll only needs a
  // short render turn; it must not wait for lazy thumbnails.
  const deadline = Date.now() + Math.min(tikTokResultHydrationWaitMs, 3_000);
  let settledPasses = 0;
  while (Date.now() < deadline) {
    const snapshot = await page.evaluate(() => {
      const visible = (element: Element): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
      };
      const links = [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"]')].filter(visible);
      const images = links.flatMap(link => {
        const card = link.closest('article, li, [data-e2e], [class*="DivItemContainer" i]') ?? link.parentElement ?? link;
        return [...card.querySelectorAll<HTMLImageElement>('img')];
      }).filter(visible);
      const mediaLoading = images.some(image => !image.complete || image.naturalWidth === 0);
      const bodyText = document.body?.innerText ?? '';
      const explicitEmpty = /no results|no videos|didn't find|nothing found|không tìm thấy|không có kết quả|không có video/i.test(bodyText);
      return { videoCount: links.length, mediaLoading, explicitEmpty };
    }).catch(() => ({ videoCount: 0, mediaLoading: false, explicitEmpty: false }));
    if (!canWait) return;
    if (snapshot.explicitEmpty) return;
    if (typeof snapshot.videoCount !== 'number' || typeof snapshot.mediaLoading !== 'boolean') {
      await waitForTikTokUi(page, 250, 450);
      continue;
    }
    // An empty result list is not "settled" while the first cards are still
    // being mounted. Keep waiting instead of letting the campaign conclude
    // with a false zero-result/BDTuring diagnosis.
    if (snapshot.videoCount === 0 && previousVideoCount === 0) {
      settledPasses = 0;
      await waitForTikTokUi(page, 300, 550);
      continue;
    }
    // The URL anchors are the data we need. Do not gate progress on image
    // readiness; one short render turn is enough for TikTok's virtualized list
    // to expose the next card and keeps scroll-to-scroll latency predictable.
    if (snapshot.videoCount > previousVideoCount) {
      await waitForTikTokUi(page, 180, 320);
      return;
    }
    if (snapshot.videoCount > 0) {
      settledPasses += 1;
      if (settledPasses >= 2) return;
    }
    await waitForTikTokUi(page, 180, 320);
  }
  // The result list can contain cards without images (for example while the
  // CDN is slow). Do not discard the cards just because the short render
  // deadline expired; extraction still returns their URL/title/username.
}

async function waitForTikTokUi(page: EvaluatablePage, minMs = 500, maxMs = 1_000): Promise<void> {
  await page.waitForTimeout?.(randomInteger(minMs, maxMs));
}

/** Add a small human-like pause between high-level browser actions. */
async function waitForTikTokActionDelay(page: EvaluatablePage): Promise<void> {
  await waitForTikTokUi(page, 700, 1_400);
}

function randomInteger(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

/**
 * Solve the visible TikTok whirl CAPTCHA through the injected solver and then
 * perform the browser-native drag. The worker owns the remote API client; the
 * adapter only knows how to extract the two rendered images and operate the
 * normal slider control.
 */
export async function solveVisibleTikTokRotateCaptcha(
  page: EvaluatablePage,
  captchaSolver?: TikTokRotateCaptchaSolver,
  timeoutMs?: number,
): Promise<TikTokRotateCaptchaSolveResult> {
  // CAPTCHA is optional. TikTok often leaves verification-related text in the
  // page shell even when no challenge widget was mounted. Wait briefly for a
  // real visible widget; if it never appears, let the action continue instead
  // of reporting a misleading missing-image/slider error.
  if (!await waitForVisibleTikTokCaptcha(page, 1_500)) {
    return { attempted: false, solved: true, reason: 'TikTok CAPTCHA không xuất hiện; tiếp tục action' };
  }
  if (!captchaSolver) return { attempted: false, solved: false, reason: 'disabled' };
  if (!page.evaluate || !page.mouse) {
    return { attempted: false, solved: false, reason: 'browser page does not expose evaluate/mouse controls' };
  }

  const maxAttempts = 5;
  const solveDeadline = Date.now() + Math.max(1_000, timeoutMs ?? captchaSolver.timeoutMs ?? 30_000);
  const previousAttempts = tikTokRotateSolveAttempts.get(page) ?? 0;
  if (previousAttempts >= maxAttempts) return { attempted: true, solved: false, reason: 'solve attempt limit reached' };

  const boxSummary = (box: { x: number; y: number; width: number; height: number } | undefined): string => box
    ? `${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.width)}x${Math.round(box.height)}`
    : 'none';
  let lastReason = 'TikTok rotate CAPTCHA could not be solved';
  let attempted = false;

  // A rejected drag causes TikTok to issue a fresh challenge. Retry against
  // the fresh image pair instead of reusing a stale provider answer.
  for (let attemptIndex = previousAttempts; attemptIndex < maxAttempts && Date.now() < solveDeadline; attemptIndex += 1) {
    let challenge: TikTokRotateChallengeSnapshot | undefined;
    for (let waitAttempt = 0; waitAttempt < 8 && !challenge && Date.now() < solveDeadline; waitAttempt += 1) {
      challenge = await inspectTikTokRotateChallenge(page);
      if (!challenge) await page.waitForTimeout?.(250);
    }
    if (!challenge) {
      const diagnostics = await describeTikTokCaptchaSurface(page);
      lastReason = `rotate images or slider were not found${diagnostics ? ` (${diagnostics})` : ''}`;
      captchaSolver.report?.(lastReason);
      if (attemptIndex + 1 >= maxAttempts) break;
      await page.waitForTimeout?.(500);
      continue;
    }
    attempted = true;
    tikTokRotateSolveAttempts.set(page, attemptIndex + 1);

    try {
      const remainingMs = solveDeadline - Date.now();
      if (remainingMs <= 0) break;
      const rotate = await captchaSolver.solveRotate(challenge.imageBase64s, remainingMs);
      if (Date.now() >= solveDeadline) {
        lastReason = 'TikTok rotate CAPTCHA solve budget expired';
        break;
      }
      if (!Number.isFinite(rotate) || rotate < 0 || rotate > 1) {
        lastReason = 'solver returned an invalid rotate ratio';
        captchaSolver.report?.(lastReason);
        continue;
      }
      await dragTikTokRotateSlider(page, challenge, rotate);

      // TikTok verifies asynchronously after mouseup. Poll briefly instead of
      // immediately classifying the still-mounted widget as an unsolved CAPTCHA.
      for (let pollAttempt = 0; pollAttempt < 8 && Date.now() < solveDeadline; pollAttempt += 1) {
        await page.waitForTimeout?.(300 + pollAttempt * 100);
        const state = await inspectTikTokSearchState(page);
        if (!state.verificationRequired) return { attempted: true, solved: true };
      }
      lastReason = `TikTok challenge remained visible after drag (rotate=${Math.round(rotate * 180).toString()}deg; inside=${boxSummary(challenge.imageBoxes.inside)}; outside=${boxSummary(challenge.imageBoxes.outside)}; track=${boxSummary(challenge.track)}; handle=${boxSummary(challenge.handle)})`;
      captchaSolver.report?.(lastReason);
      await page.waitForTimeout?.(500);
    } catch (error) {
      lastReason = error instanceof Error ? error.message : String(error);
      captchaSolver.report?.(lastReason);
      await page.waitForTimeout?.(500);
    }
  }

  return { attempted, solved: false, reason: lastReason };
}

async function waitForVisibleTikTokCaptcha(page: EvaluatablePage, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  do {
    if (await hasVisibleTikTokCaptcha(page)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0 || !page.waitForTimeout) break;
    await page.waitForTimeout(Math.min(250, remaining));
  } while (Date.now() < deadline);
  return false;
}

async function inspectTikTokRotateChallenge(
  page: EvaluatablePage,
): Promise<TikTokRotateChallengeSnapshot | undefined> {
  const inside = await captureTikTokCaptchaImage(page, [
    '.captcha_verify_container .captcha_verify_img_slide:visible',
    '.captcha_verify_container [class*="captcha_verify_img_slide" i]:visible',
    '.captcha-verify-container .captcha_verify_img_slide:visible',
    '.captcha-verify-container [class*="cap-absolute" i]:visible',
    '.captcha-verify-container [class*="puzzle" i]:visible',
    '[class*="captcha_verify_container" i] [class*="captcha_verify_img_slide" i]:visible',
    '[class*="captcha-verify-container" i] [class*="cap-absolute" i]:visible',
  ]);
  const outside = await captureTikTokCaptchaImage(page, [
    '.captcha_verify_container #captcha-verify-image:visible',
    '.captcha_verify_container .captcha_verify_img:not(.captcha_verify_img_slide):visible',
    '.captcha-verify-container #captcha-verify-image:visible',
    '.captcha-verify-container img[class*="cap-h" i]:visible',
    '[class*="captcha_verify_container" i] [class*="captcha_verify_img" i]:not([class*="slide" i]):visible',
    '[class*="captcha-verify-container" i] img:visible',
  ]);

  const fallbackImages = inside && outside
    ? undefined
    : await captureTikTokCaptchaImages(page);
  const imagePair = inside && outside
    ? [inside.base64, outside.base64] as [string, string]
    : fallbackImages && fallbackImages.length >= 2
      ? [fallbackImages[0]!.base64, fallbackImages[1]!.base64] as [string, string]
      : fallbackImages?.length === 1
        // New TikTok BDTuring renders the inner and outer circles together in
        // one 210px image. AntiCaptcha type 43 still requires both fields;
        // send the composite image in both slots for this widget variant.
        ? [fallbackImages[0]!.base64, fallbackImages[0]!.base64] as [string, string]
        : undefined;
  if (!imagePair || imagePair.length !== 2) return undefined;

  const slider = await inspectTikTokSlider(page);
  const track = slider?.track ?? await firstVisibleBox(page, [
    '.captcha_verify_container .captcha_verify_slide--slidebar:visible',
    '.captcha_verify_container [class*="captcha_verify_slide--slidebar" i]:visible',
    '.captcha-verify-container [class*="slidebar" i]:visible',
    '.captcha-verify-container [class*="slider" i]:visible',
    '[class*="captcha_verify_container" i] [class*="slidebar" i]:visible',
    '[class*="captcha_verify_container" i] [class*="slider" i]:visible',
  ]);
  if (!track || track.width <= 1 || track.height <= 1) return undefined;

  const handle = slider?.handle ?? await firstVisibleBox(page, [
    '.captcha_verify_container .secsdk-captcha-drag-icon:visible',
    '.captcha_verify_container [class*="secsdk-captcha-drag-icon" i]:visible',
    '.captcha-verify-container #captcha_slide_button:visible',
    '.captcha-verify-container [class*="secsdk-captcha-drag-icon" i]:visible',
    '#captcha_slide_button:visible',
    '[class*="captcha_verify_container" i] [class*="drag-icon" i]:visible',
    '[class*="captcha_verify_container" i] [class*="slidebar" i] [class*="drag" i]:visible',
  ]);
  return {
    imageBase64s: imagePair,
    imageBoxes: {
      ...(inside ? { inside: inside.box } : {}),
      ...(outside ? { outside: outside.box } : {}),
    },
    track,
    ...(handle ? { handle } : {}),
  };
}

async function inspectTikTokSlider(
  page: EvaluatablePage,
): Promise<{ track: { x: number; y: number; width: number; height: number }; handle: { x: number; y: number; width: number; height: number } } | undefined> {
  if (!page.evaluate) return undefined;
  try {
    return await page.evaluate(() => {
      const visible = (element: Element): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
      };
      const rect = (element: Element) => {
        const box = element.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width, height: box.height };
      };
      const button = document.querySelector<HTMLElement>(
        '#captcha_slide_button, .captcha-verify-container .secsdk-captcha-drag-icon',
      );
      if (!button || !visible(button)) return undefined;
      const handle = rect(button);
      let ancestor: HTMLElement | null = button.parentElement;
      for (let depth = 0; ancestor && depth < 6; depth += 1, ancestor = ancestor.parentElement) {
        if (!visible(ancestor)) continue;
        const candidate = rect(ancestor);
        if (candidate.width >= handle.width * 2 && candidate.height >= handle.height * 0.6 && candidate.height <= handle.height * 2) {
          return { track: candidate, handle };
        }
      }
      return undefined;
    });
  } catch {
    return undefined;
  }
}

async function captureTikTokCaptchaImage(
  page: EvaluatablePage,
  selectors: string[],
): Promise<{ base64: string; area: number; box: { x: number; y: number; width: number; height: number } } | undefined> {
  for (const context of selectorContexts(page)) {
    for (const selector of selectors) {
      const locator = context.locator(selector) as LocatorLike;
      const count = await locator.count();
      for (let index = 0; index < count; index += 1) {
        const candidate = locator.nth ? locator.nth(index) : locator;
        if (!(await isLocatorVisible(candidate)) || !candidate.screenshot) continue;
        try {
          const screenshot = await candidate.screenshot();
          const box = await candidate.boundingBox?.();
          if (!screenshot.length || !box || box.width <= 1 || box.height <= 1) continue;
          const source = await candidate.getAttribute?.('src');
          const embeddedBase64 = source?.match(/^data:[^;]+;base64,(.+)$/i)?.[1];
          return {
            base64: embeddedBase64 || screenshot.toString('base64'),
            area: box.width * box.height,
            box,
          };
        } catch {
          // A challenge image can be replaced while it is loading. Continue
          // with the next selector/candidate rather than failing the task.
        }
      }
    }
  }
  return undefined;
}

async function captureTikTokCaptchaImages(
  page: EvaluatablePage,
): Promise<Array<{ base64: string; area: number }>> {
  const images: Array<{ base64: string; area: number }> = [];
  const seen = new Set<string>();
  const selectors = [
    '.captcha_verify_container img:visible',
    '.captcha_verify_container canvas:visible',
    '.captcha-verify-container img:visible',
    '.captcha-verify-container [class*="cap-absolute" i]:visible',
    '.captcha-verify-container [class*="puzzle" i]:visible',
    '[class*="captcha_verify_container" i] img:visible',
    '[class*="captcha_verify_container" i] canvas:visible',
    '[class*="captcha-verify-container" i] img:visible',
    '[class*="captcha-verify-container" i] canvas:visible',
    '[class*="captcha-verify-container" i] [class*="cap-absolute" i]:visible',
  ];
  for (const context of selectorContexts(page)) {
    for (const selector of selectors) {
      const locator = context.locator(selector) as LocatorLike;
      const count = await locator.count();
      for (let index = 0; index < count; index += 1) {
        const candidate = locator.nth ? locator.nth(index) : locator;
        if (!(await isLocatorVisible(candidate)) || !candidate.screenshot) continue;
        try {
          const screenshot = await candidate.screenshot();
          const box = await candidate.boundingBox?.();
          if (!screenshot.length || !box || box.width <= 1 || box.height <= 1) continue;
          const base64 = screenshot.toString('base64');
          if (seen.has(base64)) continue;
          seen.add(base64);
          images.push({ base64, area: box.width * box.height });
        } catch {
          // See captureTikTokCaptchaImage: the challenge may be rerendering.
        }
      }
    }
  }
  return images.sort((left, right) => left.area - right.area).slice(0, 2);
}

async function firstVisibleBox(
  page: EvaluatablePage,
  selectors: string[],
): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
  for (const context of selectorContexts(page)) {
    for (const selector of selectors) {
      const locator = context.locator(selector) as LocatorLike;
      const count = await locator.count();
      for (let index = 0; index < count; index += 1) {
        const candidate = locator.nth ? locator.nth(index) : locator;
        if (!(await isLocatorVisible(candidate)) || !candidate.boundingBox) continue;
        const box = await candidate.boundingBox().catch(() => null);
        if (box && box.width > 1 && box.height > 1) return box;
      }
    }
  }
  return undefined;
}

function selectorContexts(page: EvaluatablePage): Array<{ locator: (selector: string) => unknown }> {
  // Playwright's page.frames() includes the main frame at index zero. Search
  // it through page.locator once, then inspect child frames for TikTok's
  // cross-origin BDTuring widget, which is where the images often live.
  return [page, ...(page.frames?.().slice(1) ?? [])];
}

/** Keep challenge extraction failures actionable without logging page HTML or
 * image data. This is especially useful when TikTok moves the widget into a
 * new BDTuring iframe/class name. */
async function describeTikTokCaptchaSurface(page: EvaluatablePage): Promise<string | undefined> {
  const contexts = [page, ...(page.frames?.().slice(1) ?? [])] as Array<{
    evaluate?: <T>(pageFunction: () => T) => Promise<T>;
  }>;
  const snapshots: unknown[] = [];
  for (const context of contexts.slice(0, 6)) {
    if (!context.evaluate) continue;
    try {
      snapshots.push(await context.evaluate(() => {
        const visible = (element: Element): boolean => {
          const style = window.getComputedStyle(element);
          return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
        };
        const safeUrl = (value: string): string => {
          if (/^(data|blob):/i.test(value)) return '[embedded-image]';
          try {
            const parsed = new URL(value, window.location.href);
            if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return '[embedded-image]';
            return `${parsed.origin}${parsed.pathname}`;
          } catch {
            return value.split('?')[0]?.slice(0, 160) ?? '';
          }
        };
        const surfaces = [...document.querySelectorAll<HTMLElement>('body *')]
          .filter((element) => {
            if (!visible(element)) return false;
            const markers = `${element.id} ${typeof element.className === 'string' ? element.className : ''} ${element.getAttribute('data-e2e') ?? ''}`;
            return !/verify[-_]?badge/i.test(markers) && /captcha|verify|bdturing|whirl|rotate|slide/i.test(markers);
          })
          .slice(0, 20)
          .map(element => ({
            tag: element.tagName,
            id: element.id,
            className: typeof element.className === 'string' ? element.className.slice(0, 180) : '',
            dataE2e: element.getAttribute('data-e2e'),
          }));
        const images = [...document.querySelectorAll<HTMLImageElement | HTMLCanvasElement>('img, canvas')]
          .filter(visible)
          .slice(0, 20)
          .map(element => {
            const rect = element.getBoundingClientRect();
            return {
              tag: element.tagName,
              id: element.id,
              className: typeof element.className === 'string' ? element.className.slice(0, 120) : '',
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              src: element instanceof HTMLImageElement ? safeUrl(element.currentSrc || element.src) : undefined,
            };
          });
        const backgrounds = [...document.querySelectorAll<HTMLElement>('*')]
          .filter(element => visible(element) && window.getComputedStyle(element).backgroundImage !== 'none')
          .slice(0, 20)
          .map(element => {
            const rect = element.getBoundingClientRect();
            return {
              tag: element.tagName,
              id: element.id,
              className: typeof element.className === 'string' ? element.className.slice(0, 120) : '',
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              hasBackgroundImage: true,
            };
          });
        return {
          href: safeUrl(window.location.href),
          title: document.title.slice(0, 120),
          iframes: [...document.querySelectorAll<HTMLIFrameElement>('iframe')]
            .filter(visible)
            .slice(0, 10)
            .map(frame => ({ title: frame.title, src: safeUrl(frame.src) })),
          surfaces,
          images,
          backgrounds,
        };
      }));
    } catch {
      // A cross-origin or already-detached frame is not diagnostic data.
    }
  }
  if (snapshots.length === 0) return undefined;
  return JSON.stringify(snapshots).slice(0, 2_500);
}

async function dragTikTokRotateSlider(
  page: EvaluatablePage,
  challenge: TikTokRotateChallengeSnapshot,
  rotate: number,
): Promise<void> {
  const handle = challenge.handle ?? {
    x: challenge.track.x,
    y: challenge.track.y,
    width: Math.min(challenge.track.height, 40),
    height: challenge.track.height,
  };
  const startX = handle.x + handle.width / 2;
  const startY = handle.y + handle.height / 2;
  // TikTok's web whirl slider maps 0..1 to the usable travel of the bar,
  // excluding the drag icon's own width.
  const travel = Math.max(1, challenge.track.width - handle.width);
  const targetX = Math.min(
    challenge.track.x + handle.width / 2 + travel,
    Math.max(challenge.track.x + handle.width / 2, challenge.track.x + handle.width / 2 + travel * rotate),
  );
  const steps = 24 + Math.round(rotate * 12);
  await page.mouse!.move(startX, startY);
  await page.mouse!.down();
  try {
    for (let index = 1; index <= steps; index += 1) {
      const progress = index / steps;
      const jitter = index === steps ? 0 : (Math.random() - 0.5) * 2;
      await page.mouse!.move(
        startX + (targetX - startX) * progress,
        startY + jitter,
        { steps: 1 },
      );
      await page.waitForTimeout?.(12 + Math.floor(Math.random() * 18));
    }
  } finally {
    await page.mouse!.up();
  }
}

async function inspectTikTokSearchState(page: EvaluatablePage): Promise<{ verificationRequired: boolean; explicitEmpty: boolean }> {
  if (!page.evaluate) return { verificationRequired: false, explicitEmpty: false };
  try {
    const snapshot = await page.evaluate(() => {
      const bodyText = document.body?.innerText ?? '';
      const notVerifiedBadge = (element: Element): boolean => !/verify[-_]?badge/i.test(
        `${element.id} ${typeof element.className === 'string' ? element.className : ''} ${element.getAttribute('data-e2e') ?? ''}`,
      );
      const challengeNode = [...document.querySelectorAll<HTMLElement>(
        '.captcha_verify_container, .captcha-verify-container, [class*="captcha_verify" i], [class*="captcha-verify" i], [class*="secsdk-captcha" i], [data-e2e*="captcha" i], [data-e2e*="captcha-verify" i], [class*="bdturing" i], [class*="captcha" i], [class*="verify-bar" i], [class*="verify_bar" i], [class*="verify-spin" i], [class*="verify-modal" i], [class*="verify-dialog" i], [id*="captcha" i], [id*="bdturing" i]',
      )].some((element) => {
        if (!notVerifiedBadge(element)) return false;
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
      });
      const challengeIframe = [...document.querySelectorAll<HTMLIFrameElement>(
        'iframe[src*="captcha" i], iframe[src*="bdturing" i], iframe[src*="verify" i]',
      )].some((element) => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
      });
      return { bodyText, challengeNode, challengeIframe };
    });
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || typeof snapshot.bodyText !== 'string') {
      return { verificationRequired: false, explicitEmpty: false };
    }
    const bodyText = snapshot.bodyText.toLowerCase();
    let nestedFrameChallenge: boolean | undefined;
    if (snapshot.challengeIframe && page.frames) {
      const childFrames = page.frames().slice(1);
      nestedFrameChallenge = childFrames.length === 0 ? true : false;
      let inspectedFrame = false;
      for (const frame of childFrames) {
        if (!frame.evaluate) continue;
        try {
          const frameSnapshot = await frame.evaluate(() => {
            const visible = (element: Element): boolean => {
              const style = window.getComputedStyle(element);
              return style.display !== 'none' && style.visibility !== 'hidden' && element.getClientRects().length > 0;
            };
            const notVerifiedBadge = (element: Element): boolean => !/verify[-_]?badge/i.test(
              `${element.id} ${typeof element.className === 'string' ? element.className : ''} ${element.getAttribute('data-e2e') ?? ''}`,
            );
            const bodyText = document.body?.innerText ?? '';
            const challengeNode = [...document.querySelectorAll<HTMLElement>(
              '.captcha_verify_container, .captcha-verify-container, [class*="captcha_verify" i], [class*="captcha-verify" i], [class*="secsdk-captcha" i], [data-e2e*="captcha" i], [data-e2e*="captcha-verify" i], [class*="bdturing" i], [class*="captcha" i], [class*="verify-bar" i], [class*="verify_bar" i], [class*="verify-spin" i], [class*="verify-modal" i], [class*="verify-dialog" i], [id*="captcha" i], [id*="bdturing" i]',
            )].some((element) => notVerifiedBadge(element) && visible(element));
            const captchaSurface = [...document.querySelectorAll<HTMLElement>(
              '.captcha_verify_container, [class*="captcha_verify_container" i], [class*="captcha-verify-container" i], [class*="slidebar" i] [class*="drag" i]',
            )].some(visible);
            return { bodyText, challengeNode, captchaSurface };
          });
          inspectedFrame = true;
          const frameText = typeof frameSnapshot?.bodyText === 'string' ? frameSnapshot.bodyText.toLowerCase() : '';
          if (frameSnapshot?.challengeNode || frameSnapshot?.captchaSurface || /bdturing|whirl|verify to continue|security verification|captcha|xác minh/.test(frameText)) {
            nestedFrameChallenge = true;
            break;
          }
        } catch {
          // A cross-origin frame may be available for locators but reject
          // evaluate; leave the visible iframe classified as a challenge.
        }
      }
      if (!inspectedFrame) nestedFrameChallenge = true;
    }
    // Text such as "captcha" or "verify" can remain in TikTok's hidden
    // application shell even when no challenge is mounted. Only treat it as
    // verification when a visible challenge node/frame/widget is present.
    const visibleCaptcha = await hasVisibleTikTokCaptcha(page);
    const verificationRequired = snapshot.challengeNode
      || nestedFrameChallenge === true
      || visibleCaptcha;
    const explicitEmpty = /no results|no videos|didn't find|nothing found|không tìm thấy|không có kết quả|không có video/.test(bodyText);
    return { verificationRequired, explicitEmpty };
  } catch {
    // A page implementation without evaluate support cannot prove that an
    // empty result is a legitimate empty search, so the caller fails closed.
    return { verificationRequired: false, explicitEmpty: false };
  }
}

async function inspectTikTokSurfaceError(page: EvaluatablePage): Promise<string | undefined> {
  if (!page.evaluate) return undefined;
  try {
    const bodyText = await page.evaluate(() => document.body?.innerText ?? '');
    const normalized = bodyText.replace(/\s+/g, ' ').trim();
    if (/something went wrong|sorry about that|try again later|page isn't available|couldn't load/i.test(normalized)) {
      return normalized.slice(0, 180);
    }
  } catch {
    // The page may have been replaced by a challenge or navigation error.
  }
  return undefined;
}

export async function autoCommentTikTokHome(
  session: PlatformSession,
  input: {
    text: string;
    maxVideos: number;
    minLikes: number;
    maxLikes?: number;
    intervalSeconds?: number;
    intervalMinSeconds?: number;
    intervalMaxSeconds?: number;
    excludeVideoUrls?: string[];
    resumeCompletedCount?: number;
  },
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<Record<string, unknown>> {
  const page = session.page as EvaluatablePage;
  // Reload Home instead of clicking For You. Clicking that navigation item
  // can keep TikTok on the same virtualized player and makes the next target
  // impossible to distinguish from the video that was just commented.
  await openTikTokHomeFeed(page, { scrollAfterClick: false });
  await waitForTikTokForYouVideo(page);
  const hasLikeFilter = input.minLikes > 0 || input.maxLikes != null;
  const remainingTarget = Math.max(0, input.maxVideos - (input.resumeCompletedCount ?? 0));
  const visited = new Set(input.excludeVideoUrls ?? []);
  const reportEntries: Array<Record<string, unknown>> = [];
  const failures: Array<{ videoUrl?: string; reason: string }> = [];
  let sent = 0;
  let attempted = 0;
  let discovered = 0;
  let lastFailureReason: string | undefined;
  const maxFeedPasses = Math.max(12, remainingTarget * (hasLikeFilter ? 8 : 4));

  for (let pass = 0; pass < maxFeedPasses && attempted < remainingTarget; pass += 1) {
    const batch = await extractVisibleVideos(page);
    discovered += batch.filter(video => !visited.has(video.videoUrl)).length;
    const candidate = batch.find((video) => {
      if (visited.has(video.videoUrl)) return false;
      if (video.likes == null) return !hasLikeFilter;
      if (video.likes < input.minLikes) return false;
      return input.maxLikes == null || video.likes <= input.maxLikes;
    });

    if (candidate) {
      visited.add(candidate.videoUrl);
      const reserved = await reserveTikTokActionTarget(session, 'COMMENT', candidate.videoUrl);
      if (!reserved) {
        const entry = { action: 'COMMENT', status: 'SKIPPED', videoUrl: candidate.videoUrl, reason: 'Video đã được một campaign TikTok khác xử lý.', completedAt: new Date().toISOString() };
        reportEntries.push(entry);
        await recordTikTokActionProgress(session, entry);
      } else {
      attempted += 1;
      let externalActionStarted = false;
      try {
        const opened = await clickTikTokCommentOnVisibleCard(page, candidate.videoUrl);
        if (!opened) throw new Error('Không tìm thấy nút mở bình luận trên video For You đang hiển thị');
        await waitForTikTokActionDelay(page);
        await recordTikTokActionProgress(session, { action: 'COMMENT', status: 'IN_PROGRESS', videoUrl: candidate.videoUrl, startedAt: new Date().toISOString() });
        externalActionStarted = true;
        await sendComment(session, input.text, captchaSolver, attempted === 1 ? 30_000 : randomInteger(5_000, 10_000));
        await completeTikTokActionTarget(session, 'COMMENT', candidate.videoUrl);
        sent += 1;
        const entry = { action: 'COMMENT', status: 'SENT', videoUrl: candidate.videoUrl, completedAt: new Date().toISOString() };
        reportEntries.push(entry);
        await recordTikTokActionProgress(session, entry);
      } catch (error) {
        if (!externalActionStarted) await releaseTikTokActionTarget(session, 'COMMENT', candidate.videoUrl);
        const reason = error instanceof Error ? error.message : String(error);
        lastFailureReason = reason;
        failures.push({ videoUrl: candidate.videoUrl, reason });
        const entry = { action: 'COMMENT', status: 'FAILED', videoUrl: candidate.videoUrl, reason, completedAt: new Date().toISOString() };
        reportEntries.push(entry);
        await recordTikTokActionProgress(session, entry);
      }
      }
    }

    if (attempted >= remainingTarget) break;
    if (candidate && hasInterval(input)) await waitForRandomInterval(page, input);
    const advanced = await advanceTikTokForYouFeed(page);
    if (!advanced) {
      lastFailureReason = 'Không thể chuyển sang video For You tiếp theo sau khi đã thử cuộn.';
      break;
    }
  }

  if (attempted < remainingTarget) {
    const reason = lastFailureReason ?? (discovered === 0
      ? 'TikTok For You chưa trả về video sau khi Reload.'
      : `Chỉ tìm thấy ${attempted}/${remainingTarget} video For You phù hợp.`);
    failures.push({ reason });
    const entry = { action: 'COMMENT', status: 'FAILED', reason, completedAt: new Date().toISOString() };
    reportEntries.push(entry);
    await recordTikTokActionProgress(session, entry);
  }

  return {
    requested: remainingTarget,
    sent,
    totalSent: (input.resumeCompletedCount ?? 0) + sent,
    totalRequested: (input.resumeCompletedCount ?? 0) + remainingTarget,
    discovered,
    candidates: attempted,
    failures,
    report: { action: 'COMMENT', entries: reportEntries },
    ...(sent < remainingTarget ? { reason: lastFailureReason ?? `Chỉ comment được ${sent}/${remainingTarget} video TikTok.` } : {}),
  };
}

export async function commentTikTokVideos(
  session: PlatformSession,
  input: { videoUrls: string[]; text: string; maxVideos: number; excludeVideoUrls?: string[]; resumeCompletedCount?: number } & IntervalRangeInput,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<Record<string, unknown>> {
  const excluded = new Set(input.excludeVideoUrls ?? []);
  let sent = 0;
  const failures: Array<{ videoUrl: string; reason: string }> = [];
  const reportEntries: Array<Record<string, unknown>> = [];
  const videos: string[] = [];
  let duplicateVideos = 0;
  const requested = Math.min(input.maxVideos, input.videoUrls.filter(videoUrl => !excluded.has(videoUrl)).length);
  for (const videoUrl of input.videoUrls) {
    if (excluded.has(videoUrl)) continue;
    if (await reserveTikTokActionTarget(session, 'COMMENT', videoUrl)) videos.push(videoUrl);
    else {
      duplicateVideos += 1;
      const entry = { action: 'COMMENT', status: 'SKIPPED', videoUrl, reason: 'Video đã được một campaign TikTok khác xử lý.', completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
    }
    if (videos.length >= input.maxVideos) break;
  }

  for (const [index, videoUrl] of videos.entries()) {
    let externalActionStarted = false;
    try {
      const page = session.page as EvaluatablePage;
      // For You cards already expose the comment action in the current
      // document. Prefer that client-side surface: TikTok can return 403 for
      // a cold direct navigation to the same video URL even though the card
      // itself is fully playable and commentable.
      const openedCardComments = await clickTikTokCommentOnVisibleCard(page, videoUrl);
      if (!openedCardComments) {
        // A For You player can expose the current video only through
        // hydration data.  Do not turn that into a direct navigation: TikTok
        // may answer the navigation with a 403 while the same player remains
        // usable on the feed surface.
        if (await isTikTokForYouSurface(page)) {
          throw new Error('Không tìm thấy nút mở bình luận trên video For You đang hiển thị');
        }
        await openTikTokVideoPage(page, videoUrl);
      }
      // Give the video page and its comment surface time to hydrate before
      // reading the editor. This mirrors Search's paced navigation and avoids
      // clicking the first card while TikTok is still switching routes.
      await waitForTikTokActionDelay(page);
      await recordTikTokActionProgress(session, { action: 'COMMENT', status: 'IN_PROGRESS', videoUrl, startedAt: new Date().toISOString() });
      externalActionStarted = true;
      const captchaTimeoutMs = index === 0
        ? 30_000
        : randomInteger(5_000, 10_000);
      await sendComment(session, input.text, captchaSolver, captchaTimeoutMs);
      await completeTikTokActionTarget(session, 'COMMENT', videoUrl);
      sent += 1;
      const entry = { action: 'COMMENT', status: 'SENT', videoUrl, completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
      if (hasInterval(input) && index < videos.length - 1) {
        await waitForRandomInterval(page, input);
      }
    } catch (error) {
      if (!externalActionStarted) await releaseTikTokActionTarget(session, 'COMMENT', videoUrl);
      const reason = error instanceof Error ? error.message : String(error);
      failures.push({ videoUrl, reason });
      const entry = { action: 'COMMENT', status: 'FAILED', videoUrl, reason, completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
    }
  }
  return {
    requested,
    sent,
    totalSent: (input.resumeCompletedCount ?? 0) + sent,
    totalRequested: (input.resumeCompletedCount ?? 0) + requested,
    failures,
    report: { action: 'COMMENT', entries: reportEntries },
    ...(sent < requested
      ? { reason: sent === 0 && duplicateVideos > 0 ? 'Không còn video mới; các video đã được campaign trước comment.' : sent === 0 ? 'Không gửi được bình luận TikTok nào.' : `Chỉ comment được ${sent}/${requested} video TikTok.` }
      : {}),
  };
}

export async function replyTikTokComments(
  session: PlatformSession,
  input: { videoUrls: string[]; text: string; maxReplies: number; resumeCompletedCount?: number; completedCountsByVideo?: Record<string, number> } & IntervalRangeInput,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<Record<string, unknown>> {
  const page = session.page as EvaluatablePage;
  const repliesPerVideo = Math.max(0, Math.floor(input.maxReplies));
  const requested = input.videoUrls.length * repliesPerVideo;
  const completedBeforeRun = input.videoUrls.reduce((total, videoUrl) => total + Math.min(
    repliesPerVideo,
    Math.max(0, Math.floor(input.completedCountsByVideo?.[videoUrl] ?? 0)),
  ), 0);
  const remainingRequested = Math.max(0, requested - completedBeforeRun);
  let sent = 0;
  const failures: string[] = [];
  const reportEntries: Array<Record<string, unknown>> = [];
  let firstFailureReason: string | undefined;
  for (let videoIndex = 0; videoIndex < input.videoUrls.length; videoIndex += 1) {
    const videoUrl = input.videoUrls[videoIndex]!;
    const completedForVideo = Math.min(repliesPerVideo, Math.max(0, Math.floor(input.completedCountsByVideo?.[videoUrl] ?? 0)));
    if (completedForVideo >= repliesPerVideo) continue;
    const reserved = await reserveTikTokActionTarget(session, 'REPLY', videoUrl);
    if (!reserved) {
      const entry = { action: 'REPLY', status: 'SKIPPED', videoUrl, reason: 'Video đã được một campaign TikTok Reply khác xử lý.', completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
      continue;
    }
    let externalActionStarted = false;
    let targetCompleted = false;
    try {
      await openTikTokVideoPage(page, videoUrl);
      await waitForTikTokActionDelay(page);
      // Direct video routes do not always mount the comment drawer. Reply
      // controls only exist after the drawer is opened and its lazy content
      // has hydrated, so never treat the initial video shell as an empty
      // comment list.
      const commentsOpened = await openTikTokCommentDrawer(page);
      if (!commentsOpened) throw new Error('Không mở được danh sách comment TikTok');
      const firstReplyButtons = await waitForTikTokCommentReplyButtons(page);
      if (firstReplyButtons.length === 0) {
        const reason = 'Không tìm thấy comment TikTok có thể reply.';
        firstFailureReason ??= reason;
        failures.push(`${videoUrl}: ${reason}`);
        const entry = { action: 'REPLY', status: 'FAILED', videoUrl, reason, completedAt: new Date().toISOString() };
        reportEntries.push(entry);
        await recordTikTokActionProgress(session, entry);
        await releaseTikTokActionTarget(session, 'REPLY', videoUrl);
        continue;
      }

      // Reply buttons are virtualized inside TikTok's comment drawer. Claim a
      // row before clicking it and exhaust the currently visible unprocessed
      // rows before scrolling. This prevents the loop from clicking every
      // Reply control and then returning to a previously handled comment.
      let repliedForVideo = completedForVideo;
      let historicalTargetsToSkip = completedForVideo;
      let pendingInitialButtons: LocatorLike[] | undefined = firstReplyButtons;
      let fallbackVisibleIndex = 0;
      // TikTok can recycle a comment row and recreate its Reply button after
      // every successful submit. DOM attributes alone are therefore not
      // durable: the same logical comment may come back as a fresh element.
      // Keep a per-video identity set so a rerender cannot send the next
      // reply to the comment that was just handled.
      const processedReplyTargetKeys = new Set<string>();
      while (repliedForVideo < repliesPerVideo) {
        const replyButtons = pendingInitialButtons
          ?? await waitForTikTokCommentReplyButtons(page, 2_000);
        pendingInitialButtons = undefined;

        let replyButton: LocatorLike | undefined;
        let usedFallbackIndex = false;
        for (const [candidateIndex, candidate] of replyButtons.entries()) {
          const targetKey = await getTikTokCommentReplyTargetKey(candidate);
          if (targetKey && processedReplyTargetKeys.has(targetKey)) continue;
          const claim = await claimTikTokCommentReplyTarget(candidate);
          if (claim === 'claimed') {
            if (targetKey) processedReplyTargetKeys.add(targetKey);
            if (historicalTargetsToSkip > 0) {
              historicalTargetsToSkip -= 1;
              continue;
            }
            replyButton = candidate;
            break;
          }
          if (claim === 'unsupported' && !replyButton) {
            if (candidateIndex >= fallbackVisibleIndex) {
              if (historicalTargetsToSkip > 0) {
                historicalTargetsToSkip -= 1;
                fallbackVisibleIndex = candidateIndex + 1;
                continue;
              }
              replyButton = candidate;
              usedFallbackIndex = true;
              break;
            }
          }
        }

        if (!replyButton) {
          const moved = await scrollTikTokCommentList(page);
          if (!moved) break;
          fallbackVisibleIndex = 0;
          await waitForTikTokUi(page, 450, 850);
          continue;
        }
        if (usedFallbackIndex) fallbackVisibleIndex += 1;

        try {
          await waitForTikTokActionDelay(page);
          await replyButton.click?.();
          await waitForTikTokUi(page, 350, 700);
          await ensureTikTokCommentCaptchaSolved(page, captchaSolver);
          const replyEditor = await waitForTikTokReplyEditor(page);
          if (!replyEditor) throw new Error('Không tìm thấy DraftEditor của ô reply TikTok sau khi đã mở Reply');
          const filled = await fillTikTokCommentEditor(page, input.text, tiktokReplyEditorSelectors, replyEditor);
          if (!filled) throw new Error('Không thể nhập nội dung vào DraftEditor reply TikTok');
          await recordTikTokActionProgress(session, { action: 'REPLY', status: 'IN_PROGRESS', videoUrl, startedAt: new Date().toISOString() });
          externalActionStarted = true;
          await submitComment(
            page,
            input.text,
            session,
            captchaSolver,
            undefined,
            tiktokReplyEditorSelectors,
            tiktokReplyPlaceholderSelectors,
            replyEditor,
          );
          if (!targetCompleted) {
            await completeTikTokActionTarget(session, 'REPLY', videoUrl);
            targetCompleted = true;
          }
          sent += 1;
          const entry = { action: 'REPLY', status: 'SENT', videoUrl, completedAt: new Date().toISOString() };
          reportEntries.push(entry);
          await recordTikTokActionProgress(session, entry);
          repliedForVideo += 1;
          if (hasInterval(input) && (repliedForVideo < repliesPerVideo || videoIndex < input.videoUrls.length - 1)) await waitForRandomInterval(page, input);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          firstFailureReason ??= reason;
          failures.push(`${videoUrl}: ${reason}`);
          const entry = { action: 'REPLY', status: 'FAILED', videoUrl, reason, completedAt: new Date().toISOString() };
          reportEntries.push(entry);
          await recordTikTokActionProgress(session, entry);
          if (/DraftEditor|ô reply TikTok/i.test(reason)) {
            // A structural editor failure affects every row on this TikTok
            // layout. Stop immediately instead of clicking/scrolling through
            // the whole comment list and repeating the same failed sequence.
            break;
          }
        }
      }

      if (repliedForVideo < repliesPerVideo) {
        const reason = repliedForVideo === 0
          ? 'Không tìm thấy comment TikTok có thể reply.'
          : `Chỉ reply được ${repliedForVideo}/${repliesPerVideo} comment TikTok.`;
        firstFailureReason ??= reason;
        failures.push(`${videoUrl}: ${reason}`);
        const entry = { action: 'REPLY', status: 'FAILED', videoUrl, reason, completedAt: new Date().toISOString() };
        reportEntries.push(entry);
        await recordTikTokActionProgress(session, entry);
      }
      if (!externalActionStarted) await releaseTikTokActionTarget(session, 'REPLY', videoUrl);
    } catch (error) {
      if (!externalActionStarted) await releaseTikTokActionTarget(session, 'REPLY', videoUrl);
      const reason = error instanceof Error ? error.message : String(error);
      firstFailureReason ??= reason;
      failures.push(`${videoUrl}: ${reason}`);
      const entry = { action: 'REPLY', status: 'FAILED', videoUrl, reason, completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
    }
  }
  return {
    requested,
    sent,
    totalSent: completedBeforeRun + sent,
    totalRequested: completedBeforeRun + remainingRequested,
    videos: input.videoUrls.length,
    failures,
    report: { action: 'REPLY', entries: reportEntries },
    ...(firstFailureReason ? { reason: firstFailureReason } : {}),
  };
}

export async function likeTikTokComments(
  session: PlatformSession,
  input: { videoUrls: string[]; maxLikes: number; resumeCompletedCount?: number; completedCountsByVideo?: Record<string, number> } & IntervalRangeInput,
): Promise<Record<string, unknown>> {
  const page = session.page as EvaluatablePage;
  const likesPerVideo = Math.max(0, Math.floor(input.maxLikes));
  const requested = input.videoUrls.length * likesPerVideo;
  const completedBeforeRun = input.videoUrls.reduce((total, videoUrl) => total + Math.min(
    likesPerVideo,
    Math.max(0, Math.floor(input.completedCountsByVideo?.[videoUrl] ?? 0)),
  ), 0);
  const remainingRequested = Math.max(0, requested - completedBeforeRun);
  let liked = 0;
  const failures: string[] = [];
  const reportEntries: Array<Record<string, unknown>> = [];
  let firstFailureReason: string | undefined;
  for (let videoIndex = 0; videoIndex < input.videoUrls.length; videoIndex += 1) {
    const videoUrl = input.videoUrls[videoIndex]!;
    const completedForVideo = Math.min(likesPerVideo, Math.max(0, Math.floor(input.completedCountsByVideo?.[videoUrl] ?? 0)));
    const remainingForVideo = Math.max(0, likesPerVideo - completedForVideo);
    if (remainingForVideo === 0) continue;
    const reserved = await reserveTikTokActionTarget(session, 'LIKE', videoUrl);
    if (!reserved) {
      const entry = { action: 'LIKE', status: 'SKIPPED', videoUrl, reason: 'Video đã được một campaign TikTok Like khác xử lý.', completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
      continue;
    }
    let externalActionStarted = false;
    let targetCompleted = false;
    try {
      await openTikTokVideoPage(page, videoUrl);
      await waitForTikTokActionDelay(page);
      // A direct video route does not necessarily mount the comment drawer.
      // The old flow looked for like controls immediately and therefore saw
      // only the video player, counted zero buttons, and never opened the
      // comment list. Open the drawer and wait for its lazy content first.
      const commentsOpened = await openTikTokCommentDrawer(page);
      if (!commentsOpened) throw new Error('Không mở được danh sách comment TikTok');
      const likeButtons = await waitForTikTokCommentLikeButtons(page);
      const count = Math.min(likeButtons.length, remainingForVideo);
      if (count < remainingForVideo) {
        const reason = count === 0
          ? 'Danh sách comment TikTok không có nút tim khả dụng.'
          : `Chỉ tìm thấy ${count}/${remainingForVideo} comment TikTok còn thiếu có nút tim khả dụng.`;
        firstFailureReason ??= reason;
        failures.push(`${videoUrl}: ${reason}`);
        const entry = { action: 'LIKE', status: 'FAILED', videoUrl, reason, completedAt: new Date().toISOString() };
        reportEntries.push(entry);
        await recordTikTokActionProgress(session, entry);
        if (count === 0) {
          await releaseTikTokActionTarget(session, 'LIKE', videoUrl);
          continue;
        }
      }
      for (let index = 0; index < count; index += 1) {
        try {
          await waitForTikTokActionDelay(page);
          // Re-resolve after every click because TikTok recycles comment rows
          // while the drawer updates. Never silently treat an absent click
          // handler as a successful like.
          const currentButtons = await findVisibleTikTokCommentLikeButtons(page);
          const button = currentButtons[0];
          if (!button?.click) throw new Error('Nút tim comment TikTok không còn khả dụng');
          externalActionStarted = true;
          await beginExternalAction(session);
          await recordTikTokActionProgress(session, { action: 'LIKE', status: 'IN_PROGRESS', videoUrl, startedAt: new Date().toISOString() });
          await button.click();
          await waitForTikTokUi(page, 300, 650);
          if (!targetCompleted) {
            await completeTikTokActionTarget(session, 'LIKE', videoUrl);
            targetCompleted = true;
          }
          liked += 1;
          const entry = { action: 'LIKE', status: 'LIKED', videoUrl, completedAt: new Date().toISOString() };
          reportEntries.push(entry);
          await recordTikTokActionProgress(session, entry);
          if (hasInterval(input) && (index < count - 1 || videoIndex < input.videoUrls.length - 1)) await waitForRandomInterval(page, input);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          firstFailureReason ??= reason;
          failures.push(`${videoUrl}: ${reason}`);
          const entry = { action: 'LIKE', status: 'FAILED', videoUrl, reason, completedAt: new Date().toISOString() };
          reportEntries.push(entry);
          await recordTikTokActionProgress(session, entry);
        }
      }
      if (!externalActionStarted) await releaseTikTokActionTarget(session, 'LIKE', videoUrl);
    } catch (error) {
      if (!externalActionStarted) await releaseTikTokActionTarget(session, 'LIKE', videoUrl);
      const reason = error instanceof Error ? error.message : String(error);
      firstFailureReason ??= reason;
      failures.push(`${videoUrl}: ${reason}`);
      const entry = { action: 'LIKE', status: 'FAILED', videoUrl, reason, completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
    }
  }
  return {
    requested,
    liked,
    totalSent: completedBeforeRun + liked,
    totalRequested: completedBeforeRun + remainingRequested,
    videos: input.videoUrls.length,
    failures,
    report: { action: 'LIKE', entries: reportEntries },
    ...(firstFailureReason ? { reason: firstFailureReason } : {}),
  };
}

const tiktokCommentLikeSelectors = [
  '[data-key-interaction="comment_like"]',
  '[data-key-interaction*="comment_like" i]',
  '[data-e2e*="comment-like" i]',
  // Current desktop TikTok renders a comment's like control as a plain div
  // (no button role/data-e2e) whose component class remains
  // `DivLikeContainer` and whose accessible label is "Like video N likes".
  // Keep this scoped to the comment component so the main video's like rail
  // can never be selected.
  '[class*="DivLikeContainer" i][aria-label^="Like video" i]',
  '[class*="DivLikeContainer" i][aria-label*="Thích" i]',
  'button[aria-label*="like comment" i]',
  '[role="button"][aria-label*="like comment" i]',
  'button[aria-label*="thích" i][data-e2e*="comment" i]',
  '[role="button"][aria-label*="thích" i][data-e2e*="comment" i]',
] as const;

const tiktokCommentReplySelectors = [
  '[data-e2e="comment-reply-1"]',
  '[data-e2e="comment-reply"]',
  '[data-e2e*="comment-reply" i]:not([data-e2e*="post" i]):not([data-key-interaction="comment_submit"])',
  '[data-e2e*="reply" i][data-e2e*="comment" i]:not([data-e2e*="post" i]):not([data-key-interaction="comment_submit"])',
  'button[aria-label*="Reply" i]',
  'button[aria-label*="Trả lời" i]',
  '[role="button"][aria-label*="Reply" i]',
  '[role="button"][aria-label*="Trả lời" i]',
  'button:has-text("Reply")',
  'button:has-text("Trả lời")',
] as const;

const tiktokCommentDrawerSelectors = [
  '[data-e2e*="comment-list" i]',
  '[data-e2e*="comment-container" i]',
  '[data-e2e*="comment-panel" i]',
  '[data-e2e="comment-input"]',
  '[role="dialog"][aria-label*="comment" i]',
  '[role="dialog"][aria-label*="bình luận" i]',
] as const;

const tiktokCommentOpenSelectors = [
  '[data-e2e="comment-icon"]',
  '[data-e2e*="comment-icon" i]',
  'button[aria-label*="comment" i]',
  'button[aria-label*="bình luận" i]',
  '[role="button"][aria-label*="comment" i]',
  '[role="button"][aria-label*="bình luận" i]',
] as const;

async function openTikTokCommentDrawer(page: EvaluatablePage): Promise<boolean> {
  if ((await findVisibleTikTokCommentLikeButtons(page)).length > 0) return true;
  if ((await findVisibleTikTokCommentReplyButtons(page)).length > 0) return true;
  if (await firstVisibleLocator(page, [...tiktokCommentDrawerSelectors])) return true;

  let opener = await firstVisibleLocator(page, [...tiktokCommentOpenSelectors]);
  if (!opener?.click) return false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await opener.click();
    } catch {
      // TikTok can recycle the right-rail control while the video route is
      // hydrating. Resolve it again instead of proceeding against a stale
      // locator.
      opener = await firstVisibleLocator(page, [...tiktokCommentOpenSelectors]);
      if (!opener?.click) return false;
      continue;
    }
    await waitForTikTokPageReady(page);
    await waitForTikTokUi(page, 450, 850);
    if ((await findVisibleTikTokCommentLikeButtons(page)).length > 0
      || await firstVisibleLocator(page, [...tiktokCommentDrawerSelectors])) return true;
    opener = await firstVisibleLocator(page, [...tiktokCommentOpenSelectors]);
    if (!opener?.click) break;
  }
  return false;
}

async function waitForTikTokCommentReplyButtons(page: EvaluatablePage, timeoutMs = tikTokInteractiveSurfaceWaitMs): Promise<LocatorLike[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const buttons = await findVisibleTikTokCommentReplyButtons(page);
    if (buttons.length > 0) return buttons;
    await waitForTikTokUi(page, 300, 550);
  }
  return [];
}

async function findVisibleTikTokCommentReplyButtons(page: EvaluatablePage): Promise<LocatorLike[]> {
  for (const selector of tiktokCommentReplySelectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    const visible: LocatorLike[] = [];
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (!await isLocatorInViewport(page, candidate)) continue;
      if (candidate.isEnabled && !await candidate.isEnabled().catch(() => false)) continue;
      // A successful reply inserts a new nested comment with its own Reply
      // button. Do not treat that child button as the next top-level target,
      // otherwise consecutive replies stay attached to the same parent.
      if (!await isTopLevelTikTokCommentReplyButton(candidate)) continue;
      const dataE2e = candidate.getAttribute ? await candidate.getAttribute('data-e2e').catch(() => null) : null;
      const interaction = candidate.getAttribute ? await candidate.getAttribute('data-key-interaction').catch(() => null) : null;
      if (/post|submit/i.test(`${dataE2e ?? ''} ${interaction ?? ''}`)) continue;
      visible.push(candidate);
    }
    if (visible.length > 0) return visible;
  }
  return [];
}

async function isTopLevelTikTokCommentReplyButton(replyButton: LocatorLike): Promise<boolean> {
  if (!replyButton.evaluate) return true;
  try {
    return await replyButton.evaluate((element) => {
      const row = element.closest<HTMLElement>(
        '[class*="DivCommentItemWrapper" i], [data-e2e^="comment-level" i], [data-e2e*="comment-item" i], [data-testid*="comment-item" i], li, [role="listitem"]',
      );
      if (!row) return true;

      const marker = [
        row.getAttribute('data-e2e') ?? '',
        row.getAttribute('data-testid') ?? '',
        String(row.className ?? ''),
      ].join(' ');
      const level = marker.match(/comment[-_ ]?level[-_ ]?(\d+)/i)?.[1]
        ?? row.querySelector<HTMLElement>('[data-e2e^="comment-level" i]')?.getAttribute('data-e2e')?.match(/comment[-_ ]?level[-_ ]?(\d+)/i)?.[1];
      if (level) return Number(level) <= 1;

      // Some builds omit the numeric level but nest the child item inside a
      // second comment-item/list-item wrapper. In that case the closest outer
      // comment container identifies this as a reply to another comment.
      let ancestor = row.parentElement;
      while (ancestor) {
        if (ancestor.matches('[class*="DivCommentItemWrapper" i], [data-e2e^="comment-level" i], [data-e2e*="comment-item" i], [data-testid*="comment-item" i], li, [role="listitem"]')) {
          return false;
        }
        ancestor = ancestor.parentElement;
      }
      return true;
    });
  } catch {
    // A row can be recycled while it is being inspected. Keep the candidate
    // available; the durable target key/processed set still prevents repeats.
    return true;
  }
}

async function claimTikTokCommentReplyTarget(replyButton: LocatorLike): Promise<'claimed' | 'processed' | 'unsupported'> {
  if (!replyButton.evaluate) return 'unsupported';
  try {
    return await replyButton.evaluate((element) => {
      document.querySelectorAll<HTMLElement>('[data-socio-reply-active="true"]')
        .forEach(candidate => candidate.removeAttribute('data-socio-reply-active'));
      document.querySelectorAll<HTMLElement>('[data-socio-active-reply-editor="true"]')
        .forEach(candidate => candidate.removeAttribute('data-socio-active-reply-editor'));
      const row = element.closest<HTMLElement>(
        '[class*="DivCommentItemWrapper" i], [data-e2e^="comment-level" i], [data-e2e*="comment-item" i], [data-testid*="comment-item" i], li',
      );
      const target = row ?? element as HTMLElement;
      if (target.getAttribute('data-socio-reply-processed') === 'true') return 'processed';
      target.setAttribute('data-socio-reply-processed', 'true');
      target.setAttribute('data-socio-reply-active', 'true');
      return 'claimed';
    });
  } catch {
    // The row can be recycled between a viewport scan and the claim. Treat it
    // as already processed so the caller resolves a fresh live row.
    return 'processed';
  }
}

/**
 * Return an identity for the logical comment owning a Reply control. TikTok's
 * comment list is virtualized, so the DOM element identity and any marker
 * written on it disappear when the row is recycled. Prefer platform IDs, but
 * include author/link/text fallbacks because some desktop builds expose no
 * comment id at all.
 */
async function getTikTokCommentReplyTargetKey(replyButton: LocatorLike): Promise<string | undefined> {
  if (!replyButton.evaluate) return undefined;
  try {
    return await replyButton.evaluate((element) => {
      const button = element as HTMLElement;
      let row = button.closest<HTMLElement>(
        '[class*="DivCommentItemWrapper" i], [data-e2e^="comment-level" i], [data-e2e*="comment-item" i], [data-testid*="comment-item" i], li, [role="listitem"]',
      );
      if (!row) {
        let current = button.parentElement;
        for (let depth = 0; current && depth < 8; depth += 1, current = current.parentElement) {
          const candidateText = (current.innerText || current.textContent || '').replace(/\s+/g, ' ').trim();
          if (candidateText.length >= 12 && /reply|trả lời/i.test(candidateText)) {
            row = current;
            break;
          }
        }
      }
      if (!row) return undefined;

      const readAttribute = (names: string[]): string => {
        for (const name of names) {
          const value = row.getAttribute(name)?.trim();
          if (value) return value;
        }
        return '';
      };
      const stableId = readAttribute([
        'data-comment-id',
        'data-commentid',
        'data-id',
        'data-item-id',
      ]) || (() => {
        const testId = row.getAttribute('data-testid')?.trim() ?? '';
        return /comment|reply/i.test(testId) ? testId : '';
      })();
      const authorHref = row.querySelector<HTMLAnchorElement>('a[href*="/@"], a[href*="/user/"]')?.getAttribute('href') ?? '';
      // The row can contain replies that were inserted after the previous
      // submit. Do not fingerprint the whole row: that makes the same parent
      // look like a new target on every reply. Strip nested comment rows and
      // action/meta controls before using the remaining top-level text.
      const nestedRowSelector = '[class*="DivCommentItemWrapper" i], [data-e2e^="comment-level" i], [data-e2e*="comment-item" i], [data-testid*="comment-item" i], li, [role="listitem"]';
      const nestedRows = [...row.querySelectorAll<HTMLElement>(nestedRowSelector)];
      const directTextNode = [...row.querySelectorAll<HTMLElement>(
        '[data-e2e^="comment-level" i], [data-e2e*="comment-text" i], [data-e2e*="comment-content" i], [data-testid*="comment-text" i], [data-testid*="comment-content" i]',
      )].find(candidate => !nestedRows.some(nested => nested !== candidate && nested.contains(candidate)));
      const snapshot = row.cloneNode(true) as HTMLElement;
      snapshot.querySelectorAll(nestedRowSelector).forEach(candidate => candidate.remove());
      snapshot.querySelectorAll('button, [role="button"], a, time, [data-e2e*="reply" i], [data-e2e*="like" i]').forEach(candidate => candidate.remove());
      const authorName = row.querySelector<HTMLElement>('[data-e2e*="comment-username" i], [data-e2e*="comment-author" i]')?.innerText?.trim() ?? '';
      const text = (directTextNode?.innerText || directTextNode?.textContent || snapshot.innerText || snapshot.textContent || '')
        .split(/\r?\n/)
        .map(line => line.replace(/\s+/g, ' ').trim())
        .filter(line => Boolean(line) && line !== authorName)
        .filter(line => !/^(reply|trả lời|view\s+\d+\s+repl(?:y|ies)|\d+\s*(?:s|m|h|d|w|y)\s*ago|\d{1,2}[-/]\d{1,2})$/i.test(line))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const identity = [stableId, authorHref.trim(), text].filter(Boolean).join('|').slice(0, 800);
      return identity || undefined;
    });
  } catch {
    return undefined;
  }
}

async function markActiveTikTokReplyEditor(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    return await page.evaluate(() => {
      document.querySelectorAll<HTMLElement>('[data-socio-active-reply-editor="true"]')
        .forEach(candidate => candidate.removeAttribute('data-socio-active-reply-editor'));

      const visible = (element: Element): element is HTMLElement => {
        const node = element as HTMLElement;
        const style = window.getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.opacity !== '0'
          && rect.width > 0
          && rect.height > 0
          && rect.right > 0
          && rect.left < window.innerWidth
          && rect.bottom > 0
          && rect.top < window.innerHeight;
      };
      const editorIn = (root: ParentNode | null): HTMLElement | null => root?.querySelector<HTMLElement>(
        '.public-DraftEditor-content[contenteditable="true"], .DraftEditor-editorContainer [contenteditable="true"], [role="textbox"][contenteditable="true"]',
      ) ?? null;

      const activeTarget = document.querySelector<HTMLElement>('[data-socio-reply-active="true"]');
      let editor = editorIn(activeTarget);

      // TikTok's reply composer is a Draft.js editor. Its placeholder is a
      // sibling of the real contenteditable node and carries no placeholder,
      // aria-label, or data-e2e attribute, so ordinary input selectors cannot
      // resolve it. Use the visible "Add a reply" DraftEditor only to locate
      // the corresponding contenteditable element.
      if (!editor || !visible(editor)) {
        const roots = [...document.querySelectorAll<HTMLElement>('.DraftEditor-root')];
        const replyRoot = roots.find((root) => {
          if (!visible(root)) return false;
          const placeholder = root.querySelector<HTMLElement>('.public-DraftEditorPlaceholder-inner');
          const label = (placeholder?.innerText ?? placeholder?.textContent ?? '').replace(/\s+/g, ' ').trim();
          return /add a reply|reply to|trả lời|thêm câu trả lời/i.test(label);
        });
        editor = editorIn(replyRoot ?? null);
      }

      if (!editor || !visible(editor)) return false;
      editor.setAttribute('data-socio-active-reply-editor', 'true');
      return true;
    });
  } catch {
    return false;
  }
}

async function waitForTikTokReplyEditor(page: EvaluatablePage, timeoutMs = 10_000): Promise<LocatorLike | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // The reply composer is a separate, fixed input surface in the current
    // TikTok desktop DOM. Resolve it directly before touching row markers or
    // document-wide DraftEditor selectors; those older roots remain mounted
    // during virtualization and cause Playwright to auto-scroll to the wrong
    // comment.
    const scopedEditor = await findLocatorInViewport(page, [
      '[data-e2e="comment-reply-text"] .public-DraftEditor-content[contenteditable="true"]',
      '[data-e2e="comment-reply-input"] .public-DraftEditor-content[contenteditable="true"]',
      '[data-e2e="comment-reply-text"] .DraftEditor-editorContainer [contenteditable="true"]',
      '[data-e2e="comment-reply-input"] .DraftEditor-editorContainer [contenteditable="true"]',
    ]);
    if (scopedEditor) return scopedEditor;
    await markActiveTikTokReplyEditor(page);
    const editor = await findLocatorInViewport(page, tiktokReplyEditorSelectors);
    if (editor) return editor;
    await waitForTikTokUi(page, 120, 240);
  }
  return undefined;
}

async function scrollTikTokCommentList(page: EvaluatablePage): Promise<boolean> {
  if (!page.evaluate) return false;
  try {
    return await page.evaluate(() => {
      // TikTok renders the video feed and the comment drawer as two separate
      // scroll surfaces. The feed container (currently #column-list-container)
      // is also scrollable, so never fall back to main/section/document-level
      // containers when looking for the next comment.
      const commentRowSelector = [
        '[class*="DivCommentItemWrapper" i]',
        '[data-e2e^="comment-level" i]',
        '[data-e2e*="comment-item" i]',
        '[data-testid*="comment-item" i]',
      ].join(', ');
      const commentPaneSelector = [
        '[class*="DivCommentMain" i]',
        '[data-e2e*="comment-main" i]',
        '[class*="DivCommentListContainer" i]',
      ].join(', ');
      const visible = (element: Element): element is HTMLElement => {
        const node = element as HTMLElement;
        const style = window.getComputedStyle(node);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.opacity !== '0'
          && node.getClientRects().length > 0;
      };
      const scrollable = (element: HTMLElement | null): boolean => Boolean(
        element
          && element.scrollHeight > element.clientHeight + 8
          && /(auto|scroll|overlay)/i.test(window.getComputedStyle(element).overflowY),
      );
      const containsCommentRows = (element: HTMLElement): boolean => Boolean(
        element.querySelector(commentRowSelector),
      );
      const isReplyButton = (element: HTMLElement): boolean => {
        const label = `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('data-e2e') ?? ''} ${(element.innerText ?? '').trim()}`;
        return /reply|trả lời/i.test(label);
      };
      const reply = [...document.querySelectorAll<HTMLElement>('button, [role="button"], [data-e2e*="reply" i]')]
        .find(element => visible(element) && isReplyButton(element));
      const candidates: HTMLElement[] = [];
      let current = reply ?? null;
      while (current) {
        if (scrollable(current) && containsCommentRows(current)) candidates.push(current);
        current = current.parentElement;
      }
      if (candidates.length === 0) {
        // If no Reply control is currently mounted (virtualization can briefly
        // remove it), resolve the known comment pane directly. These selectors
        // are intentionally comment-specific and cannot match the video feed.
        const candidate = [...document.querySelectorAll<HTMLElement>(commentPaneSelector)]
          .find(element => visible(element) && scrollable(element) && containsCommentRows(element));
        if (candidate) candidates.push(candidate);
      }
      const target = candidates[0];
      if (!target) return false;
      const before = target.scrollTop;
      const step = Math.max(260, Math.floor(target.clientHeight * 0.82));
      target.scrollBy({ top: step, behavior: 'auto' });
      return target.scrollTop > before + 1;
    });
  } catch {
    return false;
  }
}

async function waitForTikTokCommentLikeButtons(page: EvaluatablePage): Promise<LocatorLike[]> {
  const deadline = Date.now() + tikTokInteractiveSurfaceWaitMs;
  while (Date.now() < deadline) {
    const buttons = await findVisibleTikTokCommentLikeButtons(page);
    if (buttons.length > 0) return buttons;
    await waitForTikTokUi(page, 300, 550);
  }
  return [];
}

async function findVisibleTikTokCommentLikeButtons(page: EvaluatablePage): Promise<LocatorLike[]> {
  for (const selector of tiktokCommentLikeSelectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    const visible: LocatorLike[] = [];
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (!await isLocatorInViewport(page, candidate)) continue;
      if (await isTikTokCommentLikeActive(candidate)) continue;
      visible.push(candidate);
    }
    if (visible.length > 0) return visible;
  }
  return [];
}

async function isTikTokCommentLikeActive(button: LocatorLike): Promise<boolean> {
  const pressed = await button.getAttribute?.('aria-pressed');
  if (pressed === 'true') return true;
  const label = `${await button.getAttribute?.('aria-label') ?? ''} ${await button.getAttribute?.('title') ?? ''}`.toLocaleLowerCase();
  return /unlike|liked|đã thích|bỏ thích/.test(label);
}

export async function messageTikTokFollowers(
  session: PlatformSession,
  input: { username: string; text: string; mediaAssetIds: string[]; maxFollowers: number; excludeUsernames?: string[]; resumeCompletedCount?: number } & IntervalRangeInput,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<Record<string, unknown>> {
  let page = session.page as EvaluatablePage;
  const username = input.username.replace(/^@/, '');
  // Start from TikTok's localized entry, wait for the shell to settle, then open the
  // channel directly. This avoids the extra home -> search -> result steps
  // while preserving the same navigation/recovery behaviour used elsewhere.
  await enterTikTokRoot(page);
  await waitForTikTokPageReady(page);
  await waitForTikTokActionDelay(page);
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  await session.captureStepScreenshot?.('tiktok-message-root-ready');
  await gotoTikTokSurface(page, buildTikTokProfileUrl(username));
  await waitForTikTokActionDelay(page);
  await dismissTikTokBlockingPopup(page);
  await dismissTikTokCloseablePopup(page);
  await session.captureStepScreenshot?.('tiktok-message-channel-profile');
  // The profile route can mount BDTuring a moment after the search-result
  // click. Resolve it before looking for the followers control; otherwise the
  // challenge overlay makes the visible/hidden responsive tabs misleading.
  await ensureTikTokCommentCaptchaSolved(page, captchaSolver);
  const followersButton = await waitForTikTokFollowersButton(page);
  if (!followersButton?.click) throw new Error('Không tìm thấy danh sách follower của kênh TikTok');
  const ownUsernames = new Set(
    [session.accountUsername, session.accountExternalId]
      .map(value => normalizeTikTokUsername(value ?? ''))
      .filter(Boolean),
  );
  // The account table can contain a display name and a stale external id,
  // while TikTok's current handle is exposed only by the signed-in profile
  // link in the left rail. Read that rendered handle before opening followers
  // so the campaign never messages the logged-in account itself.
  for (const handle of await extractVisibleTikTokProfileHandles(page)) {
    if (normalizeTikTokUsername(handle) !== normalizeTikTokUsername(username)) {
      ownUsernames.add(normalizeTikTokUsername(handle));
    }
  }
  await waitForTikTokActionDelay(page);
  await followersButton.click();
  // The followers route is a client-side dialog transition. Do not start
  // collecting anchors from the old profile shell while the dialog/list is
  // still being mounted; wait for the replacement document and then its
  // normal human-paced settle window.
  await waitForTikTokPageReady(page);
  await waitForTikTokActionDelay(page);
  await session.captureStepScreenshot?.('tiktok-message-followers-list');

  const followers = new Map<string, string>();
  const excluded = new Set((input.excludeUsernames ?? []).map(normalizeTikTokUsername));
  const remainingTarget = Math.max(0, Math.floor(input.maxFollowers) - (input.resumeCompletedCount ?? 0));
  // Collect a buffer because some visible followers may already be present in
  // the durable cross-campaign ledger and must be skipped.
  const followerCollectionTarget = remainingTarget + excluded.size + Math.max(5, remainingTarget * 2);
  const collectionDeadline = Date.now() + tikTokFollowerCollectionWaitMs;
  let lastGrowthAt = Date.now();
  for (let pass = 0; pass < 30 && followers.size < followerCollectionTarget; pass += 1) {
    const before = followers.size;
    for (const follower of await extractVisibleFollowerProfiles(page)) {
      if (followers.size >= followerCollectionTarget) break;
      if (ownUsernames.has(normalizeTikTokUsername(follower.username))) continue;
      followers.set(follower.username, follower.profileUrl);
    }
    if (followers.size > before) lastGrowthAt = Date.now();
    if (followers.size >= followerCollectionTarget) break;
    const now = Date.now();
    if (now >= collectionDeadline) break;
    // An initially empty dialog is usually still hydrating. Once at least one
    // row exists, keep polling/scrolling until the list has stopped growing
    // for a full settle window instead of concluding after two quick passes.
    if (followers.size > 0 && now - lastGrowthAt >= tikTokFollowerSettleWaitMs) break;
    await scrollFollowerList(page);
    await waitForTikTokActionDelay(page);
  }

  let sent = 0;
  const failures: Array<{ username: string; reason: string }> = [];
  const reportEntries: Array<Record<string, unknown>> = [];
  const targets: Array<[string, string]> = [];
  let duplicateFollowers = 0;
  for (const [targetUsername, targetProfileUrl] of followers.entries()) {
    if (targets.length >= remainingTarget) break;
    if (excluded.has(normalizeTikTokUsername(targetUsername))) continue;
    if (await reserveTikTokActionTarget(session, 'MESSAGE', targetUsername)) {
      targets.push([targetUsername, targetProfileUrl]);
    } else {
      duplicateFollowers += 1;
      const entry = { action: 'MESSAGE', status: 'SKIPPED', username: targetUsername, profileUrl: targetProfileUrl, reason: 'Follower đã được một campaign TikTok khác nhắn tin.', completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
    }
  }
  await session.captureStepScreenshot?.('tiktok-message-followers-collected');
  const requested = remainingTarget;
  let firstFailureReason: string | undefined;
  if (targets.length < requested) {
    const reason = targets.length === 0
      ? (duplicateFollowers > 0
        ? 'Không còn follower mới; các follower tìm thấy đã được campaign trước nhắn tin.'
        : 'Không tìm thấy follower khả dụng để gửi tin nhắn TikTok.')
      : `Chỉ tìm thấy ${targets.length}/${requested} follower khả dụng để gửi tin nhắn TikTok.`;
    firstFailureReason = reason;
    failures.push({ username, reason });
    const entry = { action: 'MESSAGE', status: 'FAILED', username, profileUrl: buildTikTokProfileUrl(username), reason, completedAt: new Date().toISOString() };
    reportEntries.push(entry);
    await recordTikTokActionProgress(session, entry);
  }
  for (const [targetUsername, targetProfileUrl] of targets) {
    let externalActionStarted = false;
    try {
      // The follower list already provides TikTok's rendered, verified
      // profile href. Open it directly and click its profile-scoped Message
      // control; searching every username again adds latency and can select an
      // approximate account.
      await openTikTokFollowerMessageComposer(page, targetProfileUrl, captchaSolver);
      await session.captureStepScreenshot?.('tiktok-message-follower-profile');
      await session.captureStepScreenshot?.('tiktok-message-composer-route');
      await recordTikTokActionProgress(session, { action: 'MESSAGE', status: 'IN_PROGRESS', username: targetUsername, profileUrl: targetProfileUrl, startedAt: new Date().toISOString() });
      externalActionStarted = true;
      const messageResult = await sendTikTokMessage(session, input.text, input.mediaAssetIds, captchaSolver, targetUsername, targetProfileUrl);
      await completeTikTokActionTarget(session, 'MESSAGE', targetUsername);
      await session.captureStepScreenshot?.('tiktok-message-sent');
      sent += 1;
      const entry = {
        action: 'MESSAGE', status: 'SENT', username: targetUsername, profileUrl: targetProfileUrl,
        ...(messageResult.mediaWarning ? { mediaStatus: 'SKIPPED', mediaWarning: messageResult.mediaWarning } : {}),
        completedAt: new Date().toISOString(),
      };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
      if (hasInterval(input) && targetUsername !== targets[targets.length - 1]?.[0]) {
        await waitForRandomInterval(page, input);
      }
    } catch (error) {
      if (!externalActionStarted) await releaseTikTokActionTarget(session, 'MESSAGE', targetUsername);
      const reason = error instanceof Error ? error.message : String(error);
      firstFailureReason ??= reason;
      failures.push({ username: targetUsername, reason });
      const entry = { action: 'MESSAGE', status: 'FAILED', username: targetUsername, profileUrl: targetProfileUrl, reason, completedAt: new Date().toISOString() };
      reportEntries.push(entry);
      await recordTikTokActionProgress(session, entry);
    }
  }
  return {
    channelUsername: `@${username}`,
    discovered: followers.size,
    requested,
    sent,
    totalSent: (input.resumeCompletedCount ?? 0) + sent,
    totalRequested: (input.resumeCompletedCount ?? 0) + requested,
    failures,
    report: { action: 'MESSAGE', entries: reportEntries },
    ...(firstFailureReason ? { reason: firstFailureReason } : {}),
  };
}

export async function openTikTokFollowerMessageComposer(
  page: EvaluatablePage,
  targetProfileUrl: string,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<void> {
  await gotoTikTokSurface(page, targetProfileUrl);
  await waitForTikTokActionDelay(page);
  await ensureTikTokCommentCaptchaSolved(page, captchaSolver);
  const messageButton = await findTikTokProfileMessageButton(page);
  if (!messageButton?.click) throw new Error('Không tìm thấy nút nhắn tin cho follower');
  await waitForTikTokActionDelay(page);
  await messageButton.click();
  await waitForTikTokPageReady(page);
  await waitForTikTokActionDelay(page);
}

async function waitForTikTokFollowersButton(page: EvaluatablePage): Promise<LocatorLike | undefined> {
  const deadline = Date.now() + tikTokInteractiveSurfaceWaitMs;
  while (Date.now() < deadline) {
    const button = await firstVisibleLocator(page, [
      'a[href*="/followers"]',
      // Notifications also owns a visible `data-e2e="followers"` tab. Scope
      // the primary selector to the profile stats heading so follower
      // campaigns never click the notification filter by mistake.
      'h3 [data-e2e="followers"]',
      '[class*="CreatorPageHeader" i] [data-e2e="followers"]',
      '[class*="UserProfileHeader" i] [data-e2e="followers"]',
      '[data-e2e*="followers"]',
      'button:has-text("Followers")',
    ]);
    if (button) return button;
    await waitForTikTokUi(page, 550, 950);
  }
  return undefined;
}

async function findTikTokProfileMessageButton(page: EvaluatablePage): Promise<LocatorLike | undefined> {
  // TikTok's current desktop profile surface uses `message-button`. Keep the
  // profile-specific selectors ahead of the text fallback so the persistent
  // left-rail Messages button can never open the generic inbox by mistake.
  return await firstVisibleLocator(page, [
    '[data-e2e="message-button"]',
    '[data-e2e="user-profile-message"]',
    '[data-e2e="profile-message"]',
    '[data-e2e="message"]',
    '[data-testid*="profile-message" i]',
    'button[aria-label="Message"]',
    'a[aria-label="Message"]',
  ]) ?? await firstVisibleLocatorWithText(page, [
    'button',
    'a',
    '[role="button"]',
  ], 'Message');
}

async function sendComment(
  session: PlatformSession,
  text: string,
  captchaSolver?: TikTokRotateCaptchaSolver,
  captchaTimeoutMs?: number,
): Promise<void> {
  const page = session.page as EvaluatablePage;
  const captchaDeadline = captchaTimeoutMs == null ? undefined : Date.now() + captchaTimeoutMs;
  const remainingCaptchaMs = () => captchaDeadline == null ? undefined : Math.max(1, captchaDeadline - Date.now());
  // TikTok can place the rotate challenge over the freshly opened comment
  // drawer. Resolve it before looking for an editor; otherwise the overlay
  // makes every editor candidate invisible and the task incorrectly reports
  // that the comment text was not accepted.
  await ensureTikTokCommentCaptchaSolved(page, captchaSolver, remainingCaptchaMs());
  let editor: LocatorLike | undefined;
  for (let attempt = 0; attempt < 10 && !editor; attempt += 1) {
    editor = await findVisibleLocator(page, tiktokCommentEditorSelectors);
    if (editor) break;
    // The comment drawer is lazy-mounted on both direct video routes and
    // feed-card panels. Re-resolve the opener on every pass because TikTok
    // recycles the card DOM during hydration.
    const commentOpener = await firstVisibleLocator(page, [
      '[data-e2e="comment-icon"]',
      '[data-e2e*="comment-icon" i]',
      '[data-e2e*="comment" i]',
      'button[aria-label*="comment" i]',
      'button[aria-label*="bình luận" i]',
      '[role="button"][aria-label*="comment" i]',
      '[role="button"][aria-label*="bình luận" i]',
    ]);
    if (commentOpener?.click) {
      try { await commentOpener.click(); } catch { /* Re-resolve after route hydration. */ }
    }
    await waitForTikTokUi(page, 350, 750);
    // Opening the drawer is what triggers the BDTuring challenge on some
    // desktop builds. Solve it here before trying the editor again; waiting
    // until submit would leave the overlay covering the editor and produce a
    // misleading "text was not accepted" error.
    await ensureTikTokCommentCaptchaSolved(page, captchaSolver, remainingCaptchaMs());
    editor = await findVisibleLocator(page, tiktokCommentEditorSelectors);
  }
  // A challenge can be mounted just after the final editor scan. Give the
  // solver one last chance, then re-scan the live drawer before failing.
  if (!editor) {
    await ensureTikTokCommentCaptchaSolved(page, captchaSolver, remainingCaptchaMs());
    editor = await findVisibleLocator(page, tiktokCommentEditorSelectors);
  }
  let filled = editor
    ? await fillTikTokCommentEditor(page, text, tiktokCommentEditorSelectors)
    : false;
  if (!filled) {
    filled = await fillTikTokCommentByVisiblePlaceholder(page, text);
  }
  if (!filled) {
    const diagnostics = await describeTikTokCommentEditors(page);
    throw new Error(`${editor ? 'TikTok không nhận nội dung trong ô nhập bình luận' : 'Không tìm thấy ô nhập bình luận TikTok'}${diagnostics ? ` (${diagnostics})` : ''}`);
  }
  await waitForTikTokActionDelay(page);
  await submitComment(page, text, session, captchaSolver, remainingCaptchaMs());
}

async function findVisibleLocator(page: EvaluatablePage, selectors: string[]): Promise<LocatorLike | undefined> {
  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (await isLocatorVisible(candidate)) return candidate;
    }
  }
  return undefined;
}

async function findLocatorInViewport(page: EvaluatablePage, selectors: string[]): Promise<LocatorLike | undefined> {
  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (await isLocatorInViewport(page, candidate)) return candidate;
    }
  }
  return undefined;
}

async function waitForTikTokEditor(
  page: EvaluatablePage,
  selectors: string[],
  timeoutMs = 15_000,
  requireInViewport = false,
): Promise<LocatorLike | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const editor = requireInViewport
      ? await findLocatorInViewport(page, selectors)
      : await findVisibleLocator(page, selectors);
    if (editor) return editor;
    await waitForTikTokUi(page, 180, 360);
  }
  return undefined;
}

async function readTikTokEditorValue(editor: LocatorLike): Promise<string> {
  const inputValue = editor.inputValue ? await editor.inputValue().catch(() => '') : '';
  if (inputValue) return inputValue;
  const text = editor.textContent ? await editor.textContent().catch(() => null) : null;
  if (text) return text;
  const innerText = editor.innerText ? await editor.innerText().catch(() => '') : '';
  if (innerText) return innerText;
  const value = editor.getAttribute ? await editor.getAttribute('value').catch(() => null) : null;
  return value ?? '';
}

async function fillTikTokCommentEditor(
  page: EvaluatablePage,
  text: string,
  selectors: string[],
  preferredEditor?: LocatorLike,
): Promise<boolean> {
  const normalizedText = text.replace(/\s+/g, ' ').trim();
  const focusWithoutScroll = async (editor: LocatorLike): Promise<boolean> => {
    if (!editor.evaluate) return false;
    try {
      return await editor.evaluate((element) => {
        const target = element as HTMLElement;
        if (document.activeElement !== target) target.focus({ preventScroll: true });
        return document.activeElement === target;
      });
    } catch {
      return false;
    }
  };
  const fillEditor = async (editor: LocatorLike): Promise<boolean> => {
    try {
      let actual = (await readTikTokEditorValue(editor)).replace(/\s+/g, ' ').trim();
      if (actual === normalizedText || actual.includes(normalizedText)) return true;

      // Reply click already focuses the DraftEditor. Keep that focus and type
      // through the page keyboard so Chromium never performs locator-action
      // auto-scroll while the drawer is virtualizing its rows.
      const focused = await focusWithoutScroll(editor);
      if (focused && page.keyboard?.type && !actual) {
        await page.keyboard.type(text);
        await waitForTikTokUi(page, 180, 420);
        actual = (await readTikTokEditorValue(editor)).replace(/\s+/g, ' ').trim();
        if (actual === normalizedText || actual.includes(normalizedText)) return true;
      }

      // Lightweight test/browser implementations may not expose page.keyboard.
      // Keep the locator fallback, but only use it after the no-scroll path.
      if (!editor.fill) return false;
      if (!focused) await editor.click?.();
      await editor.fill(text);
      await waitForTikTokUi(page, 180, 420);
      actual = (await readTikTokEditorValue(editor)).replace(/\s+/g, ' ').trim();
      if (actual === normalizedText || actual.includes(normalizedText)) return true;

      // Some TikTok editor builds swallow Playwright's fill event while the
      // comment drawer is hydrating. Re-focus the same live control and use
      // native keyboard input as a fallback, then verify the rendered value.
      await editor.fill('');
      if (editor.pressSequentially) await editor.pressSequentially(text);
      else if (editor.type) await editor.type(text);
      await waitForTikTokUi(page, 180, 420);
      actual = (await readTikTokEditorValue(editor)).replace(/\s+/g, ' ').trim();
      return actual === normalizedText || actual.includes(normalizedText);
    } catch {
      return false;
    }
  };

  // A reply editor is tied to one specific comment row. Never discard that
  // locator and restart a document-wide scan: TikTok keeps older reply boxes
  // mounted outside the drawer viewport, which makes Playwright auto-scroll
  // back to the wrong comment when those stale controls are clicked.
  if (preferredEditor) return fillEditor(preferredEditor);

  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      const editor = locator.nth ? locator.nth(index) : locator;
      if (!await isLocatorVisible(editor) || !editor.fill) continue;
      if (await fillEditor(editor)) return true;
    }
  }
  return false;
}

async function fillTikTokCommentByVisiblePlaceholder(
  page: EvaluatablePage,
  text: string,
  selectors: string[] = tiktokCommentPlaceholderSelectors,
): Promise<boolean> {
  const placeholder = await findLocatorInViewport(page, selectors);
  if (!placeholder?.click) return false;
  try {
    await placeholder.click();
    if (page.keyboard?.type) {
      await page.keyboard.type(text);
    } else {
      // Keep this fallback limited to ordinary printable characters for the
      // lightweight BrowserPage implementations used by local tests.
      for (const character of text) await page.keyboard?.press(character);
    }
    await waitForTikTokUi(page, 180, 420);
    if (page.evaluate) {
      const normalized = text.replace(/\s+/g, ' ').trim();
      const rendered = await page.evaluate((expected) => (document.body?.innerText ?? '').replace(/\s+/g, ' ').includes(expected ?? ''), normalized);
      if (rendered) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function describeTikTokCommentEditors(page: EvaluatablePage): Promise<string | undefined> {
  const inspect = async (context: { evaluate?: <T>(pageFunction: () => T) => Promise<T> }): Promise<unknown> => {
    if (!context.evaluate) return undefined;
    try {
      return await context.evaluate(() => {
        const visible = (element: Element): boolean => {
          const style = window.getComputedStyle(element);
          return style.display !== 'none'
            && style.visibility !== 'hidden'
            && style.opacity !== '0'
            && element.getClientRects().length > 0;
        };
        const nodes = [...document.querySelectorAll<HTMLElement>(
          'input, textarea, [contenteditable], [role="textbox"], [data-e2e*="comment" i]',
        )].filter(visible).slice(-25).map((element) => {
          const rect = element.getBoundingClientRect();
          return {
            tag: element.tagName,
            type: element.getAttribute('type'),
            role: element.getAttribute('role'),
            dataE2e: element.getAttribute('data-e2e'),
            placeholder: element.getAttribute('placeholder') ?? element.getAttribute('data-placeholder'),
            ariaLabel: element.getAttribute('aria-label'),
            contenteditable: element.getAttribute('contenteditable'),
            value: element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value.slice(0, 120) : (element.textContent ?? '').slice(0, 120),
            box: `${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
          };
        });
        return nodes;
      });
    } catch {
      return undefined;
    }
  };
  const snapshots = [await inspect(page), ...(page.frames?.().slice(1) ?? []).slice(0, 4).map(frame => inspect(frame))];
  const resolved = await Promise.all(snapshots);
  const useful = resolved.filter((snapshot): snapshot is unknown => Array.isArray(snapshot) && snapshot.length > 0);
  return useful.length > 0 ? JSON.stringify(useful).slice(0, 2_000) : undefined;
}

async function sendTikTokMessage(
  session: PlatformSession,
  text: string,
  mediaAssetIds: string[],
  captchaSolver?: TikTokRotateCaptchaSolver,
  targetUsername?: string,
  targetProfileUrl?: string,
): Promise<{ mediaWarning?: string }> {
  let page = session.page as EvaluatablePage;
  await ensureTikTokCommentCaptchaSolved(page, captchaSolver);
  let externalActionStarted = false;
  const startExternalAction = async () => {
    if (externalActionStarted) return;
    await beginExternalAction(session);
    externalActionStarted = true;
  };
  // The profile Message click may update the route before TikTok finishes
  // hydrating the recipient composer. Text-only sends already waited for the
  // editor below, but media used to look for the image button immediately and
  // could therefore fail even though the composer appeared moments later.
  let editor = await waitForTikTokMessageEditor(page, captchaSolver);
  if (!editor && targetUsername) {
    const recovered = await reopenTikTokMessageComposer(session, targetUsername, targetProfileUrl, captchaSolver);
    if (recovered) {
      page = recovered;
      await session.captureStepScreenshot?.('tiktok-message-composer-retry');
      editor = await waitForTikTokMessageEditor(page, captchaSolver);
    }
  }
  if (!editor) {
    const diagnostics = await describeTikTokMessageSurface(page);
    throw new Error(`Không tìm thấy ô nhập tin nhắn TikTok${diagnostics ? ` (${diagnostics})` : ''}`);
  }
  let mediaWarning: string | undefined;
  if (mediaAssetIds.length > 0) {
    if (!session.resolveMediaAssets) throw new Error('Chưa có bộ giải media cho TikTok');
    const beforeMediaMessages = await readVisibleTikTokMessageTexts(page);
    const beforeMediaCount = await countVisibleTikTokMessageMedia(page);
    const files = await session.resolveMediaAssets(mediaAssetIds);
    try {
      await attachTikTokMessageMedia(page, files, startExternalAction);
      // TikTok's media popup sends only the selected image(s). Confirm that
      // independent message before filling/sending the configured text.
      await waitForTikTokMessagePosted(page, '', beforeMediaMessages, beforeMediaCount);
    } catch (error) {
      mediaWarning = error instanceof Error ? error.message : String(error);
      // Some recipients/sessions do not expose TikTok's media control. When
      // text is also configured, preserve the useful action and report that
      // only the attachment was skipped. An image-only campaign still fails
      // because nothing can be sent safely.
      if (!text) throw error;
    }
  }

  if (!text) return {};
  // Sending media replaces parts of the composer. Resolve the live editor
  // again before filling the independent text message.
  if (mediaAssetIds.length > 0) editor = await waitForTikTokMessageEditor(page, captchaSolver);
  if (!editor) {
    const diagnostics = await describeTikTokMessageSurface(page);
    throw new Error(`Không tìm thấy ô nhập tin nhắn TikTok${diagnostics ? ` (${diagnostics})` : ''}`);
  }
  if (!await fillTikTokMessageEditor(page, editor, text)) {
    throw new Error('TikTok không nhận nội dung trong ô nhập tin nhắn');
  }
  const beforeMessages = await readVisibleTikTokMessageTexts(page);
  await waitForTikTokActionDelay(page);
  if (editor?.click) {
    try { await editor.click(); } catch { /* Re-resolve below if TikTok recycled the composer. */ }
  } else if (text) {
    editor = await findVisibleLocator(page, tiktokMessageEditorSelectors);
    try { await editor?.click?.(); } catch { /* The composer may still be hydrating. */ }
  }
  await startExternalAction();
  let pressed = false;
  if (editor?.press) {
    try {
      await editor.press('Enter');
      pressed = true;
    } catch {
      // The message drawer can recycle its editor after media upload. Fall
      // back to the page keyboard while keeping Enter as the only submit path.
    }
  }
  if (!pressed && page.keyboard?.press) {
    await page.keyboard.press('Enter');
    pressed = true;
  }
  if (!pressed) throw new Error('TikTok không hỗ trợ nhấn Enter để gửi tin nhắn');
  await waitForTikTokMessagePosted(page, text, beforeMessages);
  return mediaWarning ? { mediaWarning } : {};
}

export async function attachTikTokMessageMedia(
  page: EvaluatablePage,
  files: BrowserUploadFile[],
  beforeUpload?: () => Promise<void>,
): Promise<void> {
  let input = await firstLocator(page, tiktokMessageFileInputSelectors);
  if (input?.setInputFiles) {
    await beforeUpload?.();
    await input.setInputFiles(files);
  } else {
    const mediaButton = await firstLocator(page, tiktokMessageMediaButtonSelectors);
    if (!mediaButton?.click) {
      throw new Error('TikTok không hiển thị nút chọn ảnh trong tin nhắn');
    }

    // TikTok's current desktop composer mounts the native file input only
    // after `dm-new-media-btn` is activated. Capture the file chooser before
    // clicking so Playwright can supply files without opening a blocking OS
    // dialog. Older builds still fall back to the mounted input below.
    const fileChooserPromise = page.waitForEvent
      ? page.waitForEvent('filechooser', { timeout: 3_000 }).catch(() => undefined)
      : undefined;
    await mediaButton.click();

    const fileChooser = await fileChooserPromise;
    if (fileChooser) {
      await beforeUpload?.();
      await fileChooser.setFiles(files);
    } else {
      await waitForTikTokUi(page, 250, 500);
      input = await firstLocator(page, tiktokMessageFileInputSelectors);
      if (!input?.setInputFiles) {
        throw new Error('TikTok đã mở nút media nhưng không tạo file input hoặc file chooser');
      }
      await beforeUpload?.();
      await input.setInputFiles(files);
    }
  }

  const deadline = Date.now() + tikTokInteractiveSurfaceWaitMs;
  while (Date.now() < deadline) {
    const sendMedia = await firstVisibleLocator(page, tiktokMessageMediaSendSelectors);
    if (sendMedia?.click) {
      await sendMedia.click();
      await waitForTikTokActionDelay(page);
      return;
    }
    await waitForTikTokUi(page, 350, 650);
  }
  throw new Error('TikTok đã nhận ảnh nhưng không hiển thị nút Send trong popup media');
}

async function reopenTikTokMessageComposer(
  session: PlatformSession,
  targetUsername: string,
  targetProfileUrl: string | undefined,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<EvaluatablePage | undefined> {
  // Keep TikTok recovery in the original tab. Opening a second tab creates a
  // new tab-scoped bootstrap context; on the same account that can produce a
  // "Please wait"/403 document even while the original tab is healthy.
  const page = session.page as EvaluatablePage;
  try {
    await openTikTokFollowerMessageComposer(
      page,
      targetProfileUrl ?? buildTikTokProfileUrl(targetUsername),
      captchaSolver,
    );
    return page;
  } catch {
    return undefined;
  }
}

async function waitForTikTokMessageEditor(
  page: EvaluatablePage,
  captchaSolver?: TikTokRotateCaptchaSolver,
): Promise<LocatorLike | undefined> {
  let expandedChat = false;
  // The profile Message button can first mount TikTok's compact DM drawer and
  // only then hydrate the conversation composer. Give that route enough time
  // to settle, and expand the drawer once when the compact chat exposes its
  // standard control. This remains scoped to the live DM surface; it never
  // clicks the persistent left-rail Messages button.
  for (let attempt = 0; attempt < 14; attempt += 1) {
    await ensureTikTokCommentCaptchaSolved(page, captchaSolver);
    const editor = await findVisibleLocator(page, tiktokMessageEditorSelectors);
    if (editor) return editor;

    if (!expandedChat) {
      const expandChat = await firstVisibleLocator(page, [
        '[data-testid="dm-new-v3-chat-expand-btn"]',
        '[data-e2e*="chat-expand" i]',
        'button[aria-label*="expand chat" i]',
        'button[aria-label*="mở rộng đoạn chat" i]',
      ]);
      if (expandChat?.click) {
        try {
          await expandChat.click();
          expandedChat = true;
          await waitForTikTokActionDelay(page);
          continue;
        } catch {
          expandedChat = true;
        }
      }
    }
    await waitForTikTokUi(page, 550, 950);
  }
  return undefined;
}

async function describeTikTokMessageSurface(page: EvaluatablePage): Promise<string | undefined> {
  if (!page.evaluate) return undefined;
  try {
    const snapshot = await page.evaluate(() => {
      const visible = (element: Element): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.opacity !== '0'
          && element.getClientRects().length > 0;
      };
      const elements = [...document.querySelectorAll<HTMLElement>(
        'input, textarea, [contenteditable], [role="textbox"], button, a[href*="message" i], [data-e2e*="message" i], [data-testid*="message" i]',
      )].filter(visible).slice(-80).map((element) => {
        const rect = element.getBoundingClientRect();
        return {
          tag: element.tagName,
          role: element.getAttribute('role'),
          dataE2e: element.getAttribute('data-e2e'),
          dataTestId: element.getAttribute('data-testid'),
          href: element.getAttribute('href'),
          placeholder: element.getAttribute('placeholder') ?? element.getAttribute('data-placeholder'),
          ariaLabel: element.getAttribute('aria-label'),
          contenteditable: element.getAttribute('contenteditable'),
          text: (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
          box: `${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)}x${Math.round(rect.height)}`,
        };
      });
      return {
        url: location.href,
        title: document.title,
        body: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
        elements,
      };
    });
    return JSON.stringify(snapshot).slice(0, 4_000);
  } catch {
    return undefined;
  }
}

async function fillTikTokMessageEditor(
  page: EvaluatablePage,
  editor: LocatorLike,
  text: string,
): Promise<boolean> {
  if (!editor.fill) return false;
  const expected = normalizeTikTokUiText(text);
  try {
    await editor.click?.();
    await editor.fill(text);
    await waitForTikTokUi(page, 180, 420);
    let actual = normalizeTikTokUiText(await readTikTokEditorValue(editor));
    if (actual === expected || actual.includes(expected)) return true;
    await editor.fill('');
    if (editor.pressSequentially) await editor.pressSequentially(text);
    else if (editor.type) await editor.type(text);
    await waitForTikTokUi(page, 180, 420);
    actual = normalizeTikTokUiText(await readTikTokEditorValue(editor));
    return actual === expected || actual.includes(expected);
  } catch {
    return false;
  }
}

async function waitForTikTokMessagePosted(
  page: EvaluatablePage,
  text: string,
  beforeMessages: string[],
  beforeMediaCount?: number,
): Promise<void> {
  const expected = normalizeTikTokUiText(text);
  await waitForTikTokUi(page, 1_100, 1_800);
  const deadline = Date.now() + tikTokPostedResultWaitMs;
  while (Date.now() < deadline) {
    const messages = await readVisibleTikTokMessageTexts(page);
    const matchingBefore = beforeMessages.filter((message) => normalizeTikTokUiText(message).includes(expected)).length;
    const matchingAfter = messages.filter((message) => normalizeTikTokUiText(message).includes(expected)).length;
    const editorValues: string[] = [];
    for (const selector of tiktokMessageEditorSelectors) {
      const candidates = page.locator(selector) as unknown as LocatorLike;
      const count = await candidates.count();
      for (let index = 0; index < count; index += 1) {
        const candidate = candidates.nth ? candidates.nth(index) : candidates;
        if (await isLocatorVisible(candidate)) editorValues.push(await readTikTokEditorValue(candidate));
      }
    }
    const editorStillContains = expected.length > 0
      && editorValues.some((value) => normalizeTikTokUiText(value).includes(expected));
    const newMatchingMessage = expected
      ? matchingAfter > matchingBefore || messages.length > beforeMessages.length
      : beforeMediaCount == null && messages.length > beforeMessages.length;
    const mediaPosted = beforeMediaCount == null
      || await countVisibleTikTokMessageMedia(page) > beforeMediaCount;
    const textPosted = expected ? newMatchingMessage : true;
    if (textPosted && mediaPosted && !editorStillContains) return;
    await waitForTikTokUi(page, 450, 750);
  }
  throw new Error(`TikTok chưa hiển thị tin nhắn sau khi nhấn Enter${text ? `: ${text}` : ''}`);
}

async function countVisibleTikTokMessageMedia(page: EvaluatablePage): Promise<number> {
  for (const selector of tiktokMessageMediaSelectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    let visible = 0;
    for (let index = 0; index < Math.min(count, 100); index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (await isLocatorVisible(candidate)) visible += 1;
    }
    if (visible > 0) return visible;
  }
  return 0;
}

async function readVisibleTikTokMessageTexts(page: EvaluatablePage): Promise<string[]> {
  const texts: string[] = [];
  for (const selector of tiktokMessageTextSelectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < Math.min(count, 100); index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (!await isLocatorVisible(candidate)) continue;
      const value = candidate.innerText
        ? await candidate.innerText().catch(() => '')
        : await candidate.textContent?.().catch(() => null) ?? '';
      if (value) texts.push(value);
    }
    if (texts.length > 0) return texts;
  }
  return texts;
}

/**
 * Open the comment drawer for a video card that is already visible in the
 * current For You document. This keeps the interaction inside TikTok's
 * hydrated client route and avoids a direct video navigation that can return
 * an HTTP 403 page even when the same card is available in the feed.
 */
async function clickTikTokCommentOnVisibleCard(page: EvaluatablePage, videoUrl: string): Promise<boolean> {
  if (!page.evaluate) return false;
  const targetPath = tikTokVideoPath(videoUrl);
  if (!targetPath) return false;
  try {
    return await page.evaluate((expectedPath?: string) => {
      if (!expectedPath) return false;
      const normalizePath = (value: string): string | undefined => {
        try {
          const parsed = new URL(value, location.href);
          const match = parsed.pathname.match(/^\/\@[^/]+\/video\/[^/]+\/?$/i);
          return match ? parsed.pathname.replace(/\/$/, '').toLowerCase() : undefined;
        } catch { return undefined; }
      };
      const videoLink = [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"]')]
        .find(candidate => normalizePath(candidate.href) === expectedPath);
      const isVisible = (element: Element): boolean => {
        const style = getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.pointerEvents !== 'none'
          && element.getClientRects().length > 0;
      };

      // On For You, the current player is frequently rendered without an
      // anchor for its video URL.  In that case the visible comment control
      // belongs to the current player, which is exactly the item kept mounted
      // by autoCommentTikTokHome above.
      if (!videoLink && (/^\/(?:foryou)?\/?$/i.test(location.pathname) || document.querySelector('[data-e2e*="recommend" i]'))) {
        const currentPlayerControl = [...document.querySelectorAll<HTMLElement>([
          '[data-e2e="comment-icon"]',
          '[data-e2e*="comment-icon" i]',
          'button[aria-label*="comment" i]',
          'button[aria-label*="bình luận" i]',
          '[role="button"][aria-label*="comment" i]',
          '[role="button"][aria-label*="bình luận" i]',
        ].join(','))].find(element => isVisible(element));
        if (currentPlayerControl) {
          currentPlayerControl.click();
          return true;
        }

        // Some desktop builds render the right-side player controls as
        // unlabeled containers while the feed skeleton is hydrating. Keep the
        // fallback scoped to the normal For You player and click the stable
        // comment-control slot (the second right-rail control) only when no
        // semantic control exists. This is a normal user-facing click, not a
        // browser fingerprint or network workaround.
        const controlX = Math.round(window.innerWidth * 0.714);
        const controlY = Math.round(window.innerHeight * 0.478);
        const pointTarget = document.elementFromPoint(controlX, controlY) as HTMLElement | null;
        if (!pointTarget || !isVisible(pointTarget)) return false;
        pointTarget.click();
        return true;
      }
      if (!videoLink) return false;

      let card: Element = videoLink;
      for (let depth = 0; depth < 14 && card.parentElement; depth += 1) {
        const parent = card.parentElement;
        const hasCommentControl = Boolean(parent.querySelector(
          '[data-e2e*="comment" i], button[aria-label*="comment" i], [role="button"][aria-label*="comment" i]',
        ));
        card = parent;
        if (hasCommentControl) break;
      }
      const control = [...card.querySelectorAll<HTMLElement>([
        '[data-e2e*="comment" i]',
        'button[aria-label*="comment" i]',
        'button[aria-label*="bình luận" i]',
        '[role="button"][aria-label*="comment" i]',
        '[role="button"][aria-label*="bình luận" i]',
      ].join(','))].find(element => isVisible(element));
      if (!control) return false;
      control.click();
      return true;
    }, targetPath);
  } catch {
    return false;
  }
}

async function extractVisibleFollowerProfiles(page: EvaluatablePage): Promise<Array<{ username: string; profileUrl: string }>> {
  if (!page.evaluate) throw new Error('TikTok follower crawl cần BrowserPage.evaluate');
  return page.evaluate(() => {
    const output: Array<{ username: string; profileUrl: string }> = [];
    const seen = new Set<string>();
    for (const link of [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/@"]')]) {
      const url = new URL(link.href, location.href);
      const match = url.pathname.match(/^\/@([a-zA-Z0-9._-]+)\/?$/);
      if (!match) continue;
      const username = `@${match[1]}`;
      if (seen.has(username)) continue;
      seen.add(username);
      output.push({ username, profileUrl: `https://www.tiktok.com/@${match[1]}` });
    }
    return output;
  });
}

async function extractVisibleTikTokProfileHandles(page: EvaluatablePage): Promise<string[]> {
  if (!page.evaluate) return [];
  try {
    return await page.evaluate(() => {
      const visible = (element: Element): boolean => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none'
          && style.visibility !== 'hidden'
          && style.opacity !== '0'
          && element.getClientRects().length > 0;
      };
      const handles = new Set<string>();
      for (const link of [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/@"]')]) {
        if (!visible(link)) continue;
        try {
          const url = new URL(link.href, location.href);
          const match = url.pathname.match(/^\/@([a-zA-Z0-9._-]+)\/?$/);
          if (match) handles.add(`@${match[1]}`);
        } catch { /* Ignore a recycled anchor. */ }
      }
      return [...handles];
    });
  } catch {
    return [];
  }
}

async function scrollFollowerList(page: EvaluatablePage): Promise<void> {
  if (!page.evaluate) return;
  await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement | null;
    const scrollable = dialog
      ? [...dialog.querySelectorAll<HTMLElement>('*')].find((element) => element.scrollHeight > element.clientHeight + 50)
      : null;
    (scrollable ?? dialog ?? document.scrollingElement)?.scrollBy(0, 700);
  });
}

function normalizeTikTokUsername(value: string): string {
  return value.trim().replace(/^@/, '').toLowerCase();
}

async function submitComment(
  page: EvaluatablePage,
  text: string,
  session: PlatformSession,
  captchaSolver?: TikTokRotateCaptchaSolver,
  captchaTimeoutMs?: number,
  editorSelectors: string[] = tiktokCommentEditorSelectors,
  placeholderSelectors: string[] = tiktokCommentPlaceholderSelectors,
  preferredEditor?: LocatorLike,
): Promise<void> {
  await waitForTikTokActionDelay(page);
  // Reply already verified the visible challenge immediately after opening
  // its composer. Running the broad CAPTCHA wait again after typing can race
  // TikTok's virtualized drawer and move focus away from the active editor.
  if (!preferredEditor) await ensureTikTokCommentCaptchaSolved(page, captchaSolver, captchaTimeoutMs);
  // TikTok's desktop comment surface accepts Enter from the focused editor.
  // Re-focus the live editor after CAPTCHA handling because solving the
  // challenge can leave focus on the slider instead of the comment field.
  let editor = preferredEditor;
  if (editor && !await isLocatorInViewport(page, editor)) editor = undefined;
  editor ??= await findLocatorInViewport(page, editorSelectors);
  if (editor?.evaluate) {
    // DraftEditor is focus-sensitive. Focus without scrolling if a page
    // update moved focus, but never invoke locator.click() on the reply input.
    await editor.evaluate((element) => {
      const target = element as HTMLElement;
      if (document.activeElement !== target) target.focus({ preventScroll: true });
    }).catch(() => undefined);
  } else if (editor?.click) {
    try { await editor.click(); } catch { /* The drawer may recycle the editor while hydrating. */ }
  } else {
    const placeholder = await findLocatorInViewport(page, placeholderSelectors);
    if (placeholder?.click) {
      try { await placeholder.click(); } catch { /* Let the keyboard fallback report the real failure. */ }
    }
  }

  // Do not mark the task as having started an external side effect until the
  // final Enter is about to be dispatched. The verification below only
  // returns after TikTok renders the submitted comment in the comment list.
  const beforeComments = await readVisibleTikTokCommentTexts(page);
  await beginExternalAction(session);
  let pressed = false;
  if (preferredEditor && page.keyboard?.press) {
    try {
      await page.keyboard.press('Enter');
      pressed = true;
    } catch {
      // Fall through to the editor-specific keyboard path.
    }
  }
  if (!pressed && editor?.press) {
    try {
      await editor.press('Enter');
      pressed = true;
    } catch {
      // Fall back to the page keyboard if the editor was recycled after the
      // focus click.
    }
  }
  if (!pressed && page.keyboard?.press) {
    await page.keyboard.press('Enter');
    pressed = true;
  }
  if (!pressed) throw new Error('TikTok không hỗ trợ nhấn Enter để gửi bình luận');
  await waitForTikTokCommentPosted(page, text, beforeComments);
}

async function waitForTikTokCommentPosted(page: EvaluatablePage, text: string, beforeComments: string[] = []): Promise<void> {
  const expected = normalizeTikTokUiText(text);
  if (!expected) throw new Error('Nội dung bình luận TikTok rỗng sau khi nhập');
  const beforeMatchingCount = beforeComments.filter(comment => normalizeTikTokUiText(comment).includes(expected)).length;

  // Give TikTok time to dispatch the comment request and update the drawer.
  // This delay is intentionally longer than the ordinary UI pacing delay so
  // the browser/profile is not closed while the submit request is in flight.
  await waitForTikTokUi(page, 1_100, 1_800);
  const deadline = Date.now() + tikTokPostedResultWaitMs;
  while (Date.now() < deadline) {
    const comments = await readVisibleTikTokCommentTexts(page);
    const matchingCount = comments.filter(comment => normalizeTikTokUiText(comment).includes(expected)).length;
    // Do not accept a pre-existing comment with identical text as proof that
    // Enter submitted a new reply. TikTok keeps the drawer mounted after a
    // failed submit, so a new matching row (or a larger visible comment set)
    // is the minimum positive evidence we can safely use.
    if (matchingCount > beforeMatchingCount || (beforeComments.length === 0 && matchingCount > 0)) return;
    await waitForTikTokUi(page, 450, 750);
  }
  throw new Error(`TikTok chưa hiển thị bình luận sau khi nhấn Enter: ${text}`);
}

async function readVisibleTikTokCommentTexts(page: EvaluatablePage): Promise<string[]> {
  const texts: string[] = [];
  for (const selector of tiktokCommentTextSelectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < Math.min(count, 100); index += 1) {
      const candidate = locator.nth ? locator.nth(index) : locator;
      if (!(await isLocatorVisible(candidate))) continue;
      const value = candidate.innerText
        ? await candidate.innerText().catch(() => '')
        : await candidate.textContent?.().catch(() => null) ?? '';
      if (value) texts.push(value);
    }
    if (texts.length > 0) return texts;
  }
  return texts;
}

async function firstVisibleEnabledLocator(
  page: EvaluatablePage,
  selectors: string[],
  attempts = 20,
): Promise<LocatorLike | undefined> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    for (const selector of selectors) {
      const locator = page.locator(selector) as unknown as LocatorLike;
      const count = await locator.count();
      for (let index = 0; index < count; index += 1) {
        const candidate = locator.nth ? locator.nth(index) : locator;
        if (!await isLocatorVisible(candidate)) continue;
        // The lightweight browser-page test double does not expose
        // isEnabled(); a real Playwright Locator always does. Preserve the
        // test-double behavior while never selecting TikTok's disabled Post
        // button in production.
        if (candidate.isEnabled && !await candidate.isEnabled()) continue;
        return candidate;
      }
    }
    await waitForTikTokUi(page, 180, 420);
  }
  return undefined;
}

async function ensureTikTokCommentCaptchaSolved(
  page: EvaluatablePage,
  captchaSolver?: TikTokRotateCaptchaSolver,
  timeoutMs?: number,
): Promise<void> {
  // Do not use the broad search-state text probe here. The normal TikTok
  // comment surface can contain words such as "verify" in hidden/help copy,
  // which would incorrectly start the remote solver after every comment
  // button click. hasVisibleTikTokCaptcha already checks the visible widget,
  // generic portals and child frames, so only a real rendered challenge may
  // enter the bounded 30s/5-10s AntiCaptcha path.
  // A comment can mount the challenge a moment after the drawer opens. Use
  // the caller's per-comment budget (30s for the first comment, 5-10s later)
  // as the appearance window too; if no widget appears by then, continue.
  const captchaVisible = await waitForVisibleTikTokCaptcha(page, timeoutMs ?? 1_500);
  if (!captchaVisible) return;
  const solved = await solveVisibleTikTokRotateCaptcha(page, captchaSolver, timeoutMs);
  if (!solved.solved) {
    throw new TikTokVerificationRequiredError(
      `TikTok CAPTCHA chưa được giải${solved.reason ? `: ${solved.reason}` : '.'}`,
    );
  }
  await waitForTikTokUi(page, 700, 1_100);
  if (await hasVisibleTikTokCaptcha(page)) {
    throw new TikTokVerificationRequiredError('TikTok CAPTCHA vẫn còn hiển thị sau khi kéo slider.');
  }
}

async function extractVisibleVideos(page: EvaluatablePage): Promise<TikTokVideoMetadata[]> {
  if (!page.evaluate) throw new Error('TikTok crawl cần BrowserPage.evaluate');
  return page.evaluate(() => {
    const numberFromText = (value: string): number | undefined => {
      const match = value.replace(/,/g, '').match(/(\d+(?:\.\d+)?)\s*([KMB])?/i);
      if (!match) return undefined;
      const multiplier = match[2]?.toUpperCase() === 'B' ? 1_000_000_000 : match[2]?.toUpperCase() === 'M' ? 1_000_000 : match[2]?.toUpperCase() === 'K' ? 1_000 : 1;
      return Math.round(Number(match[1]) * multiplier);
    };
    const trailingNumberFromText = (value: string | null | undefined): number | undefined => {
      const match = (value ?? '').trim().match(/(?:^|[^\d])([\d.,]+\s*[KMB]?)\s*$/i);
      return match ? numberFromText(match[1] ?? '') : undefined;
    };
    type MetricKind = 'likes' | 'views' | 'comments';
    const metricMarkers: Record<MetricKind, RegExp[]> = {
      likes: [/like/, /digg/],
      views: [/\bview(?:s|count)?\b/, /play(?:s|count)?/],
      comments: [/comment/],
    };
    const metric = (card: Element, kind: MetricKind): number | undefined => {
      // Search cards expose the like count in a dedicated node. Read that
      // node first so a number from the caption, author row, or another card
      // metric can never be mistaken for likes.
      if (kind === 'likes') {
        const dedicatedLike = card.querySelector<HTMLElement>(
          '[data-e2e="search-card-video-like"], [data-e2e*="video-like" i], [data-e2e*="video-digg" i]',
        );
        if (dedicatedLike) {
          for (const value of [dedicatedLike.getAttribute('aria-label'), dedicatedLike.textContent]) {
            const parsed = value ? numberFromText(value.trim()) : undefined;
            if (parsed != null) return parsed;
          }
        }
      }
      const nodes = [...card.querySelectorAll<HTMLElement>('[aria-label], [data-e2e], [class*="like" i], [class*="digg" i]')];
      for (const candidate of nodes) {
        const className = candidate.getAttribute('class') ?? (typeof candidate.className === 'string' ? candidate.className : '');
        const marker = `${candidate.getAttribute('aria-label') ?? ''} ${candidate.getAttribute('data-e2e') ?? ''} ${className}`.toLowerCase();
        if (!metricMarkers[kind].some((pattern) => pattern.test(marker))) continue;
        // A node carrying another metric's marker is not a valid fallback.
        // This prevents a like-count element from being reused as views.
        const otherKind = (Object.keys(metricMarkers) as MetricKind[]).find((other) => other !== kind && metricMarkers[other].some((pattern) => pattern.test(marker)));
        if (otherKind) continue;
        for (const valueNode of [candidate, candidate.parentElement, candidate.parentElement?.parentElement]) {
          if (!valueNode) continue;
          const value = (valueNode.getAttribute('aria-label') ?? valueNode.textContent ?? '').trim();
          if (value.length > 120) continue;
          const parsed = numberFromText(value);
          if (parsed != null) return parsed;
        }
      }
      if (kind === 'likes') {
        const icon = [...card.querySelectorAll<HTMLElement>('svg, [role="img"]')].find((candidate) => {
          const className = candidate.getAttribute('class') ?? (typeof candidate.className === 'string' ? candidate.className : '');
          const marker = `${candidate.getAttribute('aria-label') ?? ''} ${candidate.getAttribute('data-e2e') ?? ''} ${className}`.toLowerCase();
          return /heart|like|digg|favorite/.test(marker);
        });
        for (const wrapper of [icon?.parentElement, icon?.parentElement?.parentElement]) {
          if (!wrapper) continue;
          const value = wrapper.textContent?.trim() ?? '';
          if (value.length <= 120) {
            const parsed = numberFromText(value);
            if (parsed != null) return parsed;
          }
        }
        // Do not scan the entire card as a last resort: captions can contain
        // heart emojis followed by numbers and would produce a false like
        // count. An unknown count is safer than a wrong count.
        return undefined;
      }
      return undefined;
    };
    const structuredMetadata = new Map<string, {
      videoUrl?: string;
      title?: string;
      username?: string;
      profileUrl?: string;
      thumbnailUrl?: string;
      publishedAt?: string;
      likes?: number;
      views?: number;
      comments?: number;
    }>();
    const asObject = (value: unknown): Record<string, unknown> | undefined => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
    const asNumber = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined;
    const visit = (value: unknown, depth = 0): void => {
      if (depth > 10) return;
      if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
      const object = asObject(value);
      if (!object) return;
      const id = String(object.id ?? object.videoId ?? object.itemId ?? '').match(/\d{8,}/)?.[0];
      const stats = asObject(object.stats ?? object.statistics);
      const author = asObject(object.author);
      const video = asObject(object.video);
      const title = [object.desc, object.title, object.description]
        .find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0)
        ?.trim();
      const usernameValue = [
        author?.uniqueId,
        author?.unique_id,
        object.authorUniqueId,
        object.authorUsername,
      ].find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
      const normalizedUsername = usernameValue?.replace(/^@/, '').trim();
      const explicitVideoUrl = [object.webVideoUrl, object.shareUrl, object.videoUrl]
        .find((candidate): candidate is string => typeof candidate === 'string' && /\/video\/\d+/i.test(candidate));
      const derivedVideoUrl = id && normalizedUsername
        ? `https://www.tiktok.com/@${normalizedUsername}/video/${id}`
        : undefined;
      const thumbnailUrl = [
        object.thumbnailUrl,
        object.coverUrl,
        video?.cover,
        video?.originCover,
        video?.dynamicCover,
      ].find((candidate): candidate is string => typeof candidate === 'string' && candidate.trim().length > 0);
      const createTime = object.createTime ?? object.createdAt;
      const publishedAt = typeof createTime === 'number' || typeof createTime === 'string' && /^\d{9,13}$/.test(createTime)
        ? new Date(Number(createTime) * (String(createTime).length > 10 ? 1 : 1_000)).toISOString().slice(0, 10)
        : undefined;
      if (id && (stats || title || usernameValue || explicitVideoUrl)) {
        const current = structuredMetadata.get(id) ?? {};
        const likes = asNumber(stats?.diggCount ?? stats?.likeCount ?? stats?.likes);
        const views = asNumber(stats?.playCount ?? stats?.viewCount ?? stats?.views);
        const comments = asNumber(stats?.commentCount ?? stats?.comments);
        structuredMetadata.set(id, {
          videoUrl: explicitVideoUrl ?? derivedVideoUrl ?? current.videoUrl,
          title: title ?? current.title,
          username: normalizedUsername ? `@${normalizedUsername}` : current.username,
          profileUrl: normalizedUsername ? `https://www.tiktok.com/@${normalizedUsername}` : current.profileUrl,
          thumbnailUrl: thumbnailUrl ?? current.thumbnailUrl,
          publishedAt: publishedAt ?? current.publishedAt,
          likes: likes ?? current.likes,
          views: views ?? current.views,
          comments: comments ?? current.comments,
        });
      }
      for (const child of Object.values(object)) visit(child, depth + 1);
    };
    for (const script of [...document.querySelectorAll('script')]) {
      const raw = script.textContent ?? '';
      if (!raw.includes('playCount') && !raw.includes('diggCount')) continue;
      try { visit(JSON.parse(raw)); } catch { /* Most TikTok scripts are not JSON; DOM metrics remain usable. */ }
    }
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"]')];
    const seen = new Set<string>();
    const output: TikTokVideoMetadata[] = [];
    for (const link of links) {
      const videoUrl = new URL(link.href, location.href).href.split('?')[0]!;
      if (seen.has(videoUrl)) continue;
      seen.add(videoUrl);
      const ancestors: Element[] = [link];
      let ancestor = link.parentElement;
      for (let depth = 0; depth < 14 && ancestor; depth += 1) {
        ancestors.push(ancestor);
        ancestor = ancestor.parentElement;
      }
      // The video URL anchor is only the media surface on TikTok Search. The
      // caption, author link, and date live in the outer grid item. Prefer an
      // ancestor that contains those metadata nodes; otherwise use TikTok's
      // stable grid-item marker before falling back to metric discovery.
      const metadataCard = ancestors.find((candidate) => Boolean(
        candidate.querySelector('[data-e2e="search-card-video-caption"]')
          && candidate.querySelector('[id^="search_video-item-user-link"], a[href*="/@"]'),
      ));
      const gridItemCard = ancestors.find((candidate) => candidate.matches(
        '[id*="grid-item-container" i], [class*="grid-item-container" i], [data-e2e*="grid-item-container" i]',
      ));
      const card = metadataCard
        ?? gridItemCard
        ?? ancestors.find((candidate) => metric(candidate, 'likes') != null)
        ?? ancestors.find((candidate) => (candidate.textContent?.length ?? 0) > 20 && candidate.querySelector('img'))
        ?? link.parentElement
        ?? link;
      const structured = structuredMetadata.get(videoUrl.match(/\/video\/(\d+)/)?.[1] ?? '');
      const hasVerifiedStats = structured?.views != null || structured?.comments != null;
      // The video link owns the large card thumbnail; only fall back to the
      // card wrapper when TikTok renders the image outside that link. This
      // avoids accidentally returning the small author avatar.
      const image = link.querySelector<HTMLImageElement>('img') ?? card?.querySelector<HTMLImageElement>('img');
      const author = link.href.match(/tiktok\.com\/@([^/]+)/)?.[1];
      const authorLink = card
        ? [...card.querySelectorAll<HTMLAnchorElement>('a[href*="/@"]')].find(candidate => !candidate.href.includes('/video/'))
        : undefined;
      const profileUrl = authorLink
        ? new URL(authorLink.href, location.href).href.split('?')[0]
        : author
          ? `https://www.tiktok.com/@${author}`
          : undefined;
      const authorName = authorLink?.textContent?.trim().replace(/\s+/g, ' ')
        || (authorLink?.getAttribute('aria-label') ?? '').replace(/['’]s profile$/i, '').trim()
        || undefined;
      const cardText = card?.textContent?.trim().replace(/\s+/g, ' ').slice(0, 500);
      // TikTok's search cards expose the actual caption (including hashtags)
      // in this dedicated node. Prefer it over the whole card text so likes,
      // comments, and other card metadata never become the video title.
      const caption = card?.querySelector<HTMLElement>('[data-e2e="search-card-video-caption"]');
      const titleFromCaption = caption?.textContent?.trim().replace(/\s+/g, ' ');
      const titleFromCard = [
        link.getAttribute('title'),
        card?.querySelector<HTMLElement>('[data-e2e*="desc" i], [class*="desc" i], [class*="title" i]')?.textContent,
      ].find(value => {
        const normalized = value?.trim();
        return Boolean(normalized && !/^\d[\d.,]*\s*[KMB]?$/i.test(normalized));
      })?.trim();
      const datePattern = /^(?:\d{1,4}[-/]\d{1,2}(?:[-/]\d{1,4})?|\d+\s*(?:d|h|m|w)\s*ago|\d+\s*(?:ngày|giờ|phút|tuần)(?:\s*trước)?)$/i;
      const publishedAt = card
        ? [card, ...card.querySelectorAll<HTMLElement>('*')]
            .map(element => element.textContent?.trim().replace(/\s+/g, ' ') ?? '')
            .filter(value => value.length > 0 && value.length <= 40 && datePattern.test(value))
            .sort((left, right) => left.length - right.length)[0]
        : undefined;
      const domLikes = card ? metric(card, 'likes') : undefined;
      // TikTok also exposes the rendered heart count as the trailing number
      // in the video link's accessible label (for example, `... 2370`). Use
      // this only after the dedicated like node, never by scanning card text.
      const accessibleLikes = domLikes == null
        ? [link.getAttribute('aria-label'), link.getAttribute('title')]
            .map(trailingNumberFromText)
            .find(value => value != null)
        : undefined;
      output.push({
        videoUrl,
        videoId: videoUrl.match(/\/video\/(\d+)/)?.[1],
        title: titleFromCaption ?? structured?.title ?? titleFromCard ?? cardText,
        username: authorName ?? structured?.username ?? (author ? `@${author}` : undefined),
        profileUrl,
        description: cardText,
        thumbnailUrl: image?.src,
        // The visible search-card count is authoritative for this list. Use
        // structured data only when TikTok did not render the dedicated node.
        likes: domLikes ?? accessibleLikes ?? structured?.likes,
        publishedAt,
        // Search cards expose a like count, but do not expose reliable view or
        // comment counts. Never infer either field from the card; only use
        // explicit stats from TikTok's video data.
        views: structured?.views,
        comments: structured?.comments,
        ...(hasVerifiedStats ? { statsSource: 'TIKTOK_VIDEO_STATS' as const } : {}),
      });
    }
    // TikTok's one-column For You layout exposes no `/video/` anchor. Its
    // active item id is embedded in the xgplayer wrapper, while the author,
    // description and metrics live in the sibling anchoring chrome.
    const intersectionArea = (element: Element): number => {
      const rect = element.getBoundingClientRect();
      const width = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
      const height = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
      return width * height;
    };
    const activeFeedVideo = [...document.querySelectorAll<HTMLElement>('[data-e2e="feed-video"]')]
      .map(element => ({ element, area: intersectionArea(element) }))
      .filter(item => item.area > 0)
      .sort((left, right) => right.area - left.area)[0]?.element;
    const playerWrapper = activeFeedVideo?.querySelector<HTMLElement>('[id^="xgwrapper-"]');
    const activeVideoId = playerWrapper?.id.match(/(\d{8,})$/)?.[1];
    const chromeHost = document.querySelector<HTMLElement>('[data-e2e="anchoring-player-column"]') ?? document.body;
    const authorLink = [...chromeHost.querySelectorAll<HTMLAnchorElement>('a[href*="/@"]')]
      .filter(link => intersectionArea(link) > 0)
      .find(link => /^\/@[^/?]+\/?$/i.test(new URL(link.href, location.href).pathname));
    const activeUsername = authorLink?.href.match(/tiktok\.com\/@([^/?]+)/i)?.[1];
    const activeVideoUrl = activeVideoId && activeUsername
      ? `https://www.tiktok.com/@${activeUsername}/video/${activeVideoId}`
      : undefined;
    if (activeVideoUrl && !seen.has(activeVideoUrl)) {
      seen.add(activeVideoUrl);
      const description = chromeHost.querySelector<HTMLElement>('[data-e2e="video-desc"], [data-e2e="multiline-text-content"]')
        ?.textContent?.trim().replace(/\s+/g, ' ');
      const likeText = chromeHost.querySelector<HTMLElement>('[data-e2e="like-count"]')?.textContent?.trim() ?? '';
      output.unshift({
        videoUrl: activeVideoUrl,
        videoId: activeVideoId,
        title: description,
        username: `@${activeUsername}`,
        profileUrl: `https://www.tiktok.com/@${activeUsername}`,
        description,
        likes: numberFromText(likeText),
      });
    }

    // For You cards can be rendered as a player/feed item without an anchor
    // containing `/video/`. TikTok still serializes the item in its hydration
    // payload; use that payload as a fallback so the campaign can discover
    // the video instead of scrolling ten times and reporting zero results.
    for (const [videoId, structured] of structuredMetadata) {
      const videoUrl = structured.videoUrl
        ?? (structured.username ? `https://www.tiktok.com/${structured.username}/video/${videoId}` : undefined);
      if (!videoUrl || seen.has(videoUrl)) continue;
      seen.add(videoUrl);
      const hasVerifiedStats = structured.views != null || structured.comments != null;
      output.push({
        videoUrl,
        videoId,
        title: structured.title,
        username: structured.username,
        profileUrl: structured.profileUrl,
        description: structured.title,
        thumbnailUrl: structured.thumbnailUrl,
        likes: structured.likes,
        publishedAt: structured.publishedAt,
        views: structured.views,
        comments: structured.comments,
        ...(hasVerifiedStats ? { statsSource: 'TIKTOK_VIDEO_STATS' as const } : {}),
      });
    }
    return output;
  });
}

async function scrollSearchResults(page: EvaluatablePage): Promise<{ moved: boolean; top: number; height: number }> {
  if (!page.evaluate) return { moved: false, top: 0, height: 0 };
  try {
    return await page.evaluate(() => {
      const minimumStep = 600;
      const scrollElement = (element: HTMLElement): { moved: boolean; top: number; height: number } => {
        const before = element.scrollTop;
        const step = Math.max(minimumStep, Math.floor(element.clientHeight * 0.95));
        const target = Math.min(element.scrollHeight, before + step);
        if (target <= before + 1) return { moved: false, top: before, height: element.scrollHeight };
        // Keep the browser's native smooth-scroll animation instead of
        // assigning scrollTop directly. TikTok's feed then advances naturally
        // and has time to hydrate the next card without a visible jump.
        element.scrollTo({ top: target, behavior: 'smooth' });
        return { moved: true, top: target, height: element.scrollHeight };
      };
      const feedScroller = document.querySelector<HTMLElement>('#column-list-container');
      if (feedScroller && feedScroller.scrollHeight > feedScroller.clientHeight + 8) {
        return scrollElement(feedScroller);
      }
      const documentScroller = document.scrollingElement;
      const documentCanScroll = Boolean(documentScroller && documentScroller.scrollHeight > documentScroller.clientHeight + 8);

      if (documentCanScroll && documentScroller) {
        return scrollElement(documentScroller as HTMLElement);
      }

      // Some TikTok layouts put the result list in an internal scroll region.
      // Prefer a result-like region and otherwise use the largest scrollable
      // element, without scrolling every nested container at once.
      const candidates = [
        ...Array.from(document.querySelectorAll<HTMLElement>(
          'main, section, [role="main"], [data-e2e*="search"], [class*="search"]',
        )),
        ...Array.from(document.querySelectorAll<HTMLElement>('body *')),
      ];
      const scrollable = candidates
        .filter((element, index, all) => all.indexOf(element) === index)
        .filter((element) => {
          const style = window.getComputedStyle(element);
          return element.scrollHeight > element.clientHeight + 8 && /(auto|scroll|overlay)/i.test(style.overflowY);
        })
        .sort((left, right) => (right.scrollHeight - right.clientHeight) - (left.scrollHeight - left.clientHeight))[0];

      if (!scrollable) return { moved: false, top: 0, height: 0 };
      return scrollElement(scrollable);
    });
  } catch {
    return { moved: false, top: 0, height: 0 };
  }
}

async function firstLocator(page: BrowserPage, selectors: string[]): Promise<LocatorLike | undefined> {
  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    if (await locator.count() > 0) return locator.first ? locator.first() : locator;
  }
  return undefined;
}

async function findLocators(page: BrowserPage, selectors: string[]): Promise<LocatorLike[]> {
  const result: LocatorLike[] = [];
  for (const selector of selectors) {
    const locator = page.locator(selector) as unknown as LocatorLike;
    const count = await locator.count();
    for (let index = 0; index < count; index += 1) {
      result.push(locator.nth ? locator.nth(index) : locator);
    }
    if (result.length > 0) break;
  }
  return result;
}

async function beginExternalAction(session: PlatformSession): Promise<void> {
  if (!session.beforeExternalAction) {
    throw new Error('TikTok external action requires an approved task execution context');
  }
  await session.beforeExternalAction();
}

async function reserveTikTokActionTarget(
  session: PlatformSession,
  action: 'COMMENT' | 'REPLY' | 'LIKE' | 'MESSAGE',
  targetKey: string,
): Promise<boolean> {
  return session.reserveTikTokTarget ? session.reserveTikTokTarget({ action, targetKey }) : true;
}

async function completeTikTokActionTarget(
  session: PlatformSession,
  action: 'COMMENT' | 'REPLY' | 'LIKE' | 'MESSAGE',
  targetKey: string,
): Promise<void> {
  await session.completeTikTokTarget?.({ action, targetKey });
}

async function releaseTikTokActionTarget(
  session: PlatformSession,
  action: 'COMMENT' | 'REPLY' | 'LIKE' | 'MESSAGE',
  targetKey: string,
): Promise<void> {
  await session.releaseTikTokTarget?.({ action, targetKey });
}

async function recordTikTokActionProgress(
  session: PlatformSession,
  entry: Record<string, unknown>,
): Promise<void> {
  // Progress is diagnostic durability, not a reason to fail the browser
  // action. If the worker is already tearing down, the last checkpoint still
  // remains available in TaskRun and the caller will classify the outcome.
  try {
    await session.recordActionProgress?.(entry);
  } catch {
    // Keep the action result authoritative when persistence races browser
    // teardown or a transient database connection loss.
  }
}
