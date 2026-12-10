import { normalizeFacebookGroupUrl, type ActionResult } from '@socio/contracts';
import type { Locator, Page } from 'playwright';

export interface GroupSyncTiming {
  syncTimeoutMs?: number;
  syncQuietMs?: number;
  syncPollMs?: number;
  syncGuardIntervalMs?: number;
  /** Maximum number of scan passes before returning an explicit partial result. */
  syncMaxScrolls?: number;
  /** Consecutive passes without a new group before treating the list as stalled. */
  syncNoProgressLimit?: number;
}

/**
 * Facebook exposes the total joined-group inventory in a heading such as
 * `All groups you've joined (243)`. Keep this parser separate so changes to
 * Facebook's punctuation/spacing can be tested without launching a browser.
 */
export function parseJoinedGroupCount(text: string): number | undefined {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const match = /^(?:All groups you(?:'|’)ve joined|Tất cả (?:các )?nhóm bạn đã tham gia)\s*\(\s*([\d,.\s\u00a0]+)\s*\)$/i.exec(normalized);
  if (!match) return undefined;
  const digits = (match[1] ?? '').replace(/\D/g, '');
  if (!digits) return undefined;
  const count = Number(digits);
  return Number.isSafeInteger(count) ? count : undefined;
}

interface EvaluatedGroupEntry {
  url: string;
  name: string;
}

interface EvaluatedSyncSnapshot {
  redirected?: boolean;
  entries: EvaluatedGroupEntry[];
  empty: boolean;
  loading: boolean;
  moved: boolean;
  atBottom: boolean;
  maxScrollHeight: number;
  expectedGroupCount: number | undefined;
  hasLoadMore: boolean;
  firstSeenPath: string | null;
  isVirtualized: boolean;
  newSweptUpTo: number;
  mainBox: { x: number; y: number; width: number; height: number } | null;
}

export async function scanJoinedFacebookGroups(page: Page, check: () => Promise<ActionResult | undefined>, timing: GroupSyncTiming = {}): Promise<ActionResult> {
  const groups = new Map<string, string | null>();
  const deadline = Date.now() + (timing.syncTimeoutMs ?? 4 * 60_000);
  const quietMs = timing.syncQuietMs ?? 6_000;
  const pollMs = timing.syncPollMs ?? 150;
  const hasExplicitNoProgressLimit = timing.syncNoProgressLimit !== undefined;
  const noProgressLimit = hasExplicitNoProgressLimit ? Math.max(1, timing.syncNoProgressLimit!) : Infinity;
  let expectedGroupCount: number | undefined;
  let scanPasses = 0;
  let noProgressPasses = 0;
  let previousMaxScrollHeight = 0;
  let lastGuardAt = 0;
  const guardIntervalMs = timing.syncGuardIntervalMs ?? 2_500;
  const maxScrolls = Math.max(20, timing.syncMaxScrolls ?? 600);
  let quietSince = 0;
  let firstSeenPath: string | null = null;
  let virtualized = false;
  let sweptUpTo = 0;
  let pendingNudge = false;

  const finish = (complete: boolean, reason?: string, extra: Record<string, unknown> = {}): ActionResult => ({
    ok: complete,
    data: {
      ...extra,
      groups: [...groups].map(([groupUrl, groupName]) => ({ groupUrl, groupName })),
      groupCount: groups.size,
      ...(expectedGroupCount !== undefined ? { expectedGroupCount } : {}),
      complete,
      syncSource: 'JOINED_GROUPS_PAGE',
      ...(!complete ? { requiresAction: true, reason: reason ?? 'Facebook chưa tải hết danh sách nhóm. Đã lưu phần đọc được; hãy đồng bộ lại.' } : {}),
    },
  });

  const runGuardIfStale = async (force = false): Promise<ActionResult | undefined> => {
    const now = Date.now();
    if (!force && lastGuardAt && now - lastGuardAt < guardIntervalMs) return undefined;
    const interrupted = await check();
    lastGuardAt = Date.now();
    return interrupted ? finish(false, String(interrupted.data?.reason ?? 'Đồng bộ bị gián đoạn'), interrupted.data) : undefined;
  };

  while (Date.now() < deadline) {
    scanPasses += 1;
    if (scanPasses > maxScrolls) {
      return finish(false, `Đã dừng sau ${maxScrolls} lần quét vì danh sách nhóm không tải thêm. Đã lưu phần đọc được; hãy đồng bộ lại.`);
    }
    const current = new URL(page.url());
    if (!['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(current.hostname) || !/^\/groups\/joins\/?$/.test(current.pathname)) {
      return finish(false, 'Facebook không mở đúng danh sách nhóm đã tham gia; đã dừng đồng bộ.');
    }

    const nudge = pendingNudge;
    pendingNudge = false;

    const snapshot: EvaluatedSyncSnapshot = await page.evaluate(async (args: {
      firstSeenPath: string | null;
      virtualized: boolean;
      sweptUpTo: number;
      nudge: boolean;
    }) => {
      const isJoinedRoute = () => /^\/groups\/joins\/?$/.test(window.location.pathname);
      if (!isJoinedRoute()) {
        return {
          redirected: true,
          entries: [],
          empty: false,
          loading: false,
          moved: false,
          atBottom: false,
          maxScrollHeight: 0,
          expectedGroupCount: undefined,
          hasLoadMore: false,
          firstSeenPath: args.firstSeenPath,
          isVirtualized: args.virtualized,
          newSweptUpTo: args.sweptUpTo,
          mainBox: null,
        };
      }
      const main = document.querySelector<HTMLElement>('[role="main"], main');
      if (!main) {
        return {
          entries: [],
          empty: false,
          loading: true,
          moved: false,
          atBottom: false,
          maxScrollHeight: 0,
          expectedGroupCount: undefined,
          hasLoadMore: false,
          firstSeenPath: args.firstSeenPath,
          isVirtualized: args.virtualized,
          newSweptUpTo: args.sweptUpTo,
          mainBox: null,
        };
      }

      const visible = (element: Element): boolean => {
        if ((element as HTMLElement).hidden || element.getClientRects().length === 0) return false;
        return getComputedStyle(element).visibility !== 'hidden';
      };

      if (!visible(main)) {
        return {
          entries: [],
          empty: false,
          loading: true,
          moved: false,
          atBottom: false,
          maxScrollHeight: 0,
          expectedGroupCount: undefined,
          hasLoadMore: false,
          firstSeenPath: args.firstSeenPath,
          isVirtualized: args.virtualized,
          newSweptUpTo: args.sweptUpTo,
          mainBox: null,
        };
      }

      const headingsSelector = 'h1,h2,h3,h4,[role="heading"]';
      const joinedHeadingPattern = /^(?:All groups you(?:'|’)ve joined|Tất cả (?:các )?nhóm bạn đã tham gia)\s*\(\s*([\d,.\s\u00a0]+)\s*\)$/i;
      const recommendationsPattern = /^(Suggested(?: groups| for you)?|Recommended groups|Groups you may like|Discover(?: groups)?|Nhóm (?:gợi ý|đề xuất|dành cho bạn)|Gợi ý cho bạn|Khám phá nhóm)$/i;
      const pendingRequestsPattern = /^(?:Pending group requests?(?:\s*\(\d+\))?|Requests? to join(?:\s*\(\d+\))?|Yêu cầu tham gia nhóm(?: đang chờ)?(?:\s*\(\d+\))?|Yêu cầu đang chờ(?:\s*\(\d+\))?|Nhóm đang chờ phê duyệt(?:\s*\(\d+\))?)$/i;
      const pendingFastPattern = /Requested to join|Request sent|Đã yêu cầu tham gia|Đã gửi yêu cầu|Yêu cầu tham gia đã gửi/i;
      const pendingStatusPattern = /^(?:Requested to join|Request sent|Đã yêu cầu tham gia|Đã gửi yêu cầu|Yêu cầu tham gia đã gửi)(?:\b|\s|$)/i;
      const joinButtonPattern = /^(Join|Join group|Tham gia|Tham gia nhóm)$/i;
      const genericLinkTextPattern = /^(View group|Visit group|Xem nhóm|Truy cập nhóm)$/i;
      const loadMorePattern = /^(See more|Load more|Show more|Xem thêm|Tải thêm|Hiển thị thêm)$/i;
      const allowedHosts = new Set(['facebook.com', 'www.facebook.com', 'm.facebook.com']);
      const reservedSlugs = new Set(['feed', 'joins', 'discover', 'create']);

      const headingElements = [...main.querySelectorAll(headingsSelector)];
      let joinedHeading: Element | undefined;
      let expectedGroupCount: number | undefined;
      for (const element of headingElements) {
        const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
        const match = joinedHeadingPattern.exec(text);
        if (match) {
          joinedHeading = element;
          const digits = (match[1] ?? '').replace(/\D/g, '');
          const parsed = digits ? Number(digits) : NaN;
          if (Number.isSafeInteger(parsed)) expectedGroupCount = parsed;
          break;
        }
      }

      const excludedSections = new Set<Element>();
      for (const heading of headingElements) {
        const text = (heading.textContent ?? '').replace(/\s+/g, ' ').trim();
        const isRecommendation = recommendationsPattern.test(text);
        const isPendingSection = pendingRequestsPattern.test(text);
        if (!isRecommendation && !isPendingSection) continue;
        const region = heading.closest('section,[role="region"]');
        if (region && main.contains(region) && region !== main && (!joinedHeading || !region.contains(joinedHeading))) {
          if (isRecommendation || region.querySelectorAll(headingsSelector).length === 1) {
            excludedSections.add(region);
            continue;
          }
        }
        let candidate: Element | null = heading.parentElement;
        let chosen: Element | null = null;
        while (candidate && candidate !== main) {
          if (joinedHeading && candidate.contains(joinedHeading)) break;
          if (candidate.querySelectorAll(headingsSelector).length > 1) break;
          chosen = candidate;
          candidate = candidate.parentElement;
        }
        if (chosen) excludedSections.add(chosen);
      }

      const inExcludedCache = new WeakMap<Element, boolean>();
      const isInExcludedSection = (element: Element): boolean => {
        if (excludedSections.size === 0) return false;
        const trail: Element[] = [];
        let cursor: Element | null = element;
        let result = false;
        while (cursor && cursor !== main) {
          const cached = inExcludedCache.get(cursor);
          if (cached !== undefined) {
            result = cached;
            break;
          }
          trail.push(cursor);
          if (excludedSections.has(cursor)) {
            result = true;
            break;
          }
          cursor = cursor.parentElement;
        }
        for (const node of trail) inExcludedCache.set(node, result);
        return result;
      };

      const parseCanonicalGroupPath = (rawHref: string): { path: string; slug: string; url: string } | null => {
        try {
          const parsed = new URL(rawHref, window.location.origin);
          if (parsed.protocol !== 'https:' || !allowedHosts.has(parsed.hostname) || parsed.username || parsed.password || parsed.port) {
            return null;
          }
          const match = /^\/groups\/([a-zA-Z0-9._-]+)\/?$/.exec(parsed.pathname);
          if (!match) return null;
          const slug = match[1]!;
          if (reservedSlugs.has(slug)) return null;
          const path = `/groups/${slug}/`;
          return { path, slug, url: `https://www.facebook.com${path}` };
        } catch {
          return null;
        }
      };

      const uniqueGroupCountCache = new WeakMap<Element, number>();
      const uniqueGroupCountIn = (container: Element): number => {
        const cached = uniqueGroupCountCache.get(container);
        if (cached !== undefined) return cached;
        const paths = new Set<string>();
        for (const link of container.querySelectorAll<HTMLAnchorElement>('a[href*="/groups/"]')) {
          const parsed = parseCanonicalGroupPath(link.href);
          if (parsed) {
            paths.add(parsed.path);
            if (paths.size > 1) break;
          }
        }
        const count = paths.size;
        uniqueGroupCountCache.set(container, count);
        return count;
      };

      const isCardExcluded = (anchor: HTMLAnchorElement): boolean => {
        let card: Element | null = anchor.closest('[role="listitem"],section,[role="region"]');
        if (!card || !main.contains(card) || card === main || uniqueGroupCountIn(card) !== 1) {
          card = null;
          let cursor = anchor.parentElement;
          for (let depth = 0; depth < 5 && cursor && cursor !== main; depth += 1) {
            if (uniqueGroupCountIn(cursor) === 1) {
              card = cursor;
            } else {
              break;
            }
            cursor = cursor.parentElement;
          }
        }
        if (!card) return false;
        const cardText = card.textContent ?? '';
        if (pendingFastPattern.test(cardText)) {
          for (const node of card.querySelectorAll('span,div')) {
            const nodeText = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
            if (pendingStatusPattern.test(nodeText)) return true;
          }
        }
        for (const button of card.querySelectorAll('button,[role="button"]')) {
          if (!visible(button)) continue;
          const label = (button.getAttribute('aria-label') ?? button.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (joinButtonPattern.test(label)) return true;
        }
        return false;
      };

      const extractAnchorName = (anchor: HTMLAnchorElement, slug: string): string => {
        const raw = (anchor.innerText || anchor.getAttribute('aria-label') || anchor.querySelector('img')?.getAttribute('alt') || '')
          .replace(/\s+/g, ' ')
          .trim();
        if (!raw || raw === slug || genericLinkTextPattern.test(raw)) return '';
        return raw;
      };

      const collectEntries = (): {
        entries: Array<{ url: string; name: string }>;
        firstAnchor: HTMLAnchorElement | null;
        lastAnchor: HTMLAnchorElement | null;
        visiblePaths: Set<string>;
      } => {
        const grouped = new Map<string, { url: string; name: string; anchor: HTMLAnchorElement }>();
        const visiblePaths = new Set<string>();
        let firstAnchor: HTMLAnchorElement | null = null;
        let lastAnchor: HTMLAnchorElement | null = null;

        for (const anchor of main.querySelectorAll<HTMLAnchorElement>('a[href*="/groups/"]')) {
          if (!visible(anchor)) continue;
          if (anchor.closest('nav,[role="navigation"],article,[role="article"],[role="feed"]')) continue;
          if (isInExcludedSection(anchor)) continue;
          const parsed = parseCanonicalGroupPath(anchor.href);
          if (!parsed) continue;

          if (!firstAnchor) firstAnchor = anchor;
          lastAnchor = anchor;

          const existing = grouped.get(parsed.path);
          const candidateName = extractAnchorName(anchor, parsed.slug);
          if (existing) {
            if (!existing.name && candidateName) existing.name = candidateName;
            visiblePaths.add(parsed.path);
            continue;
          }
          if (isCardExcluded(anchor)) continue;
          visiblePaths.add(parsed.path);
          grouped.set(parsed.path, { url: parsed.url, name: candidateName, anchor });
        }

        const entries: Array<{ url: string; name: string }> = [];
        for (const item of grouped.values()) {
          entries.push({ url: item.url, name: item.name });
        }
        return { entries, firstAnchor, lastAnchor, visiblePaths };
      };

      const initialScan = collectEntries();
      const seenByUrl = new Map<string, string>();
      for (const entry of initialScan.entries) {
        if (!seenByUrl.has(entry.url) || entry.name) {
          seenByUrl.set(entry.url, entry.name || seenByUrl.get(entry.url) || '');
        }
      }

      let trackedFirstPath = args.firstSeenPath;
      if (!trackedFirstPath) {
        const firstIt = initialScan.visiblePaths.values().next();
        if (!firstIt.done) trackedFirstPath = firstIt.value;
      }

      // Discover scroll containers in O(1) from [main, firstAnchor, lastAnchor].
      const scrollers = new Set<Element>();
      const visitedAncestors = new WeakSet<Element>();
      for (const target of [main, initialScan.firstAnchor, initialScan.lastAnchor]) {
        for (let parent: Element | null = target; parent; parent = parent.parentElement) {
          if (visitedAncestors.has(parent)) break;
          visitedAncestors.add(parent);
          if (parent.matches('nav,[role="navigation"]')) continue;
          if (parent.scrollHeight > parent.clientHeight + 2 && /auto|scroll/.test(getComputedStyle(parent).overflowY)) {
            scrollers.add(parent);
          }
        }
      }
      if (document.scrollingElement) scrollers.add(document.scrollingElement);

      const nextFrame = () => new Promise<void>(resolve => setTimeout(resolve, 0));
      const seek = (element: Element, top: number) => {
        if (element === document.scrollingElement) {
          window.scrollTo({ top, behavior: 'instant' });
          element.scrollTop = top;
        } else {
          element.scrollTop = top;
          element.dispatchEvent(new Event('scroll'));
        }
      };

      const scrollToEnd = (element: Element) => {
        seek(element, element.scrollHeight);
      };

      let moved = false;
      const scrollerList = [...scrollers];
      const previousTops = scrollerList.map(element => element.scrollTop);

      if (args.nudge) {
        for (const element of scrollerList) {
          const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
          const upTop = Math.max(0, maxTop - Math.max(250, Math.floor(element.clientHeight * 0.5)));
          seek(element, upTop);
        }
        await new Promise<void>(resolve => setTimeout(resolve, 60));
      }

      for (const element of scrollerList) {
        scrollToEnd(element);
      }

      if (initialScan.lastAnchor && initialScan.lastAnchor.getBoundingClientRect().bottom > window.innerHeight) {
        initialScan.lastAnchor.scrollIntoView({ block: 'end', behavior: 'instant' });
      }

      await nextFrame();

      for (let i = 0; i < scrollerList.length; i += 1) {
        if (Math.abs(scrollerList[i]!.scrollTop - previousTops[i]!) > 1) {
          moved = true;
          break;
        }
      }

      if (!isJoinedRoute()) {
        return {
          redirected: true,
          entries: [...seenByUrl].map(([url, name]) => ({ url, name })),
          empty: false,
          loading: false,
          moved,
          atBottom: false,
          maxScrollHeight: 0,
          expectedGroupCount,
          hasLoadMore: false,
          firstSeenPath: trackedFirstPath,
          isVirtualized: args.virtualized,
          newSweptUpTo: args.sweptUpTo,
          mainBox: null,
        };
      }
      const postScrollScan = collectEntries();
      for (const entry of postScrollScan.entries) {
        if (!seenByUrl.has(entry.url) || entry.name) {
          seenByUrl.set(entry.url, entry.name || seenByUrl.get(entry.url) || '');
        }
      }

      let isVirtualized = args.virtualized;
      if (!isVirtualized && trackedFirstPath && !postScrollScan.visiblePaths.has(trackedFirstPath)) {
        isVirtualized = true;
      }

      let newSweptUpTo = args.sweptUpTo;
      if (isVirtualized) {
        for (const element of scrollerList) {
          const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
          const step = Math.max(100, Math.floor(element.clientHeight * 0.85));
          const startTop = Math.max(0, Math.min(args.sweptUpTo, maxTop));
          for (let top = startTop; top < maxTop; top += step) {
            seek(element, top);
            await nextFrame();
            if (!isJoinedRoute()) {
              return {
                redirected: true,
                entries: [...seenByUrl].map(([url, name]) => ({ url, name })),
                empty: false,
                loading: false,
                moved,
                atBottom: false,
                maxScrollHeight: 0,
                expectedGroupCount,
                hasLoadMore: false,
                firstSeenPath: trackedFirstPath,
                isVirtualized,
                newSweptUpTo,
                mainBox: null,
              };
            }
            const stepScan = collectEntries();
            for (const entry of stepScan.entries) {
              if (!seenByUrl.has(entry.url) || entry.name) {
                seenByUrl.set(entry.url, entry.name || seenByUrl.get(entry.url) || '');
              }
            }
          }
          scrollToEnd(element);
          await nextFrame();
          if (!isJoinedRoute()) {
            return {
              redirected: true,
              entries: [...seenByUrl].map(([url, name]) => ({ url, name })),
              empty: false,
              loading: false,
              moved,
              atBottom: false,
              maxScrollHeight: 0,
              expectedGroupCount,
              hasLoadMore: false,
              firstSeenPath: trackedFirstPath,
              isVirtualized,
              newSweptUpTo,
              mainBox: null,
            };
          }
          const endScan = collectEntries();
          for (const entry of endScan.entries) {
            if (!seenByUrl.has(entry.url) || entry.name) {
              seenByUrl.set(entry.url, entry.name || seenByUrl.get(entry.url) || '');
            }
          }
          newSweptUpTo = Math.max(newSweptUpTo, maxTop);
        }
      }

      const maxScrollHeight = scrollerList.reduce((max, element) => Math.max(max, element.scrollHeight), 0);
      const atBottom = scrollerList.every(element => element.scrollTop + element.clientHeight >= element.scrollHeight - 3);

      const text = main.innerText;
      const empty = /You (?:haven.t|have not) joined any groups|You.re not (?:in|a member of) any groups|No groups joined|Bạn chưa tham gia nhóm nào|Bạn chưa tham gia bất kỳ nhóm nào/i.test(text);
      let loading = [...main.querySelectorAll('[role="progressbar"],[aria-busy="true"],[role="status"]')]
        .filter(visible)
        .some(element => !element.closest('nav,[role="navigation"]') && (element.getAttribute('role') !== 'status' || /loading|đang tải/i.test(element.textContent ?? '')));

      if (!loading) {
        for (const listItem of main.querySelectorAll('[role="listitem"]')) {
          if (!visible(listItem)) continue;
          if (listItem.closest('nav,[role="navigation"],article,[role="article"],[role="feed"]')) continue;
          if (isInExcludedSection(listItem)) continue;
          if (!listItem.querySelector('a[href*="/groups/"]')) {
            loading = true;
            break;
          }
        }
      }

      let hasLoadMore = false;
      if (atBottom || !moved) {
        for (const button of main.querySelectorAll('button,[role="button"]')) {
          if (!visible(button)) continue;
          if (button.hasAttribute('aria-haspopup')) continue;
          if (button.closest('nav,[role="navigation"],article,[role="article"],[role="feed"]')) continue;
          if (isInExcludedSection(button)) continue;
          const label = (button.getAttribute('aria-label') ?? button.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (loadMorePattern.test(label)) {
            hasLoadMore = true;
            break;
          }
        }
      }

      const rect = main.getBoundingClientRect();
      const mainBox = rect.width > 0 && rect.height > 0
        ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height }
        : null;

      return {
        entries: [...seenByUrl].map(([url, name]) => ({ url, name })),
        empty,
        loading,
        moved,
        atBottom,
        maxScrollHeight,
        expectedGroupCount,
        hasLoadMore,
        firstSeenPath: trackedFirstPath,
        isVirtualized,
        newSweptUpTo,
        mainBox,
      };
    }, { firstSeenPath, virtualized, sweptUpTo, nudge });

    if (snapshot.redirected || !/^\/groups\/joins\/?$/.test(new URL(page.url()).pathname)) {
      return finish(false, 'Facebook không mở đúng danh sách nhóm đã tham gia; đã dừng đồng bộ.');
    }

    firstSeenPath = snapshot.firstSeenPath;
    virtualized = snapshot.isVirtualized;
    sweptUpTo = snapshot.newSweptUpTo;

    const interrupted = await runGuardIfStale(scanPasses === 1);
    if (interrupted) return interrupted;

    if (snapshot.expectedGroupCount !== undefined) expectedGroupCount = snapshot.expectedGroupCount;
    const previousSize = groups.size;
    for (const entry of snapshot.entries) {
      try {
        const groupUrl = normalizeFacebookGroupUrl(entry.url);
        const fallback = new URL(groupUrl).pathname.split('/')[2];
        const name = !entry.name || entry.name === fallback || /^(View group|Visit group|Xem nhóm|Truy cập nhóm)$/i.test(entry.name) ? null : entry.name.slice(0, 255);
        if (!groups.has(groupUrl) || name) groups.set(groupUrl, name ?? groups.get(groupUrl) ?? null);
      } catch { /* Only joined group root links, never posts or external links. */ }
    }

    const heightGrew = snapshot.maxScrollHeight > previousMaxScrollHeight;
    previousMaxScrollHeight = Math.max(previousMaxScrollHeight, snapshot.maxScrollHeight);

    let more: Locator | undefined;
    if (snapshot.hasLoadMore && (snapshot.atBottom || !snapshot.moved)) {
      const controls = page.getByRole('main').first().getByRole('button', { name: /^(See more|Load more|Show more|Xem thêm|Tải thêm|Hiển thị thêm)$/i })
        .and(page.locator(':not([aria-haspopup]):not(nav *, [role="navigation"] *, article *, [role="article"] *, [role="feed"] *)')).filter({ visible: true });
      for (const control of await controls.all()) {
        const recommended = await control.evaluate(element => {
          const section = element.closest('section,[role="region"]');
          return !!section && /^(Suggested(?: groups| for you)?|Recommended groups|Groups you may like|Discover(?: groups)?|Nhóm (?:gợi ý|đề xuất|dành cho bạn)|Gợi ý cho bạn|Khám phá nhóm)$/i.test((section.querySelector('h1,h2,h3,[role="heading"]')?.textContent ?? '').trim());
        });
        if (!recommended) { more = control; break; }
      }
    }
    if (more) {
      if (!snapshot.loading && await more.isEnabled()) {
        try { await more.click({ timeout: 2000 }); }
        catch { return finish(false, 'Không mở được phần nhóm tiếp theo. Đã lưu các nhóm đọc được; hãy đồng bộ lại.'); }
      }
    }

    if (expectedGroupCount !== undefined && groups.size >= expectedGroupCount) {
      const finalCheck = await runGuardIfStale(true);
      if (finalCheck) return finalCheck;
      return finish(true, undefined, { targetReached: true });
    }

    const madeProgress = groups.size !== previousSize || heightGrew || Boolean(more);
    if (madeProgress || snapshot.loading) {
      noProgressPasses = 0;
      quietSince = 0;
    } else if (!snapshot.moved && snapshot.atBottom) {
      noProgressPasses += 1;
      quietSince ||= Date.now();

      if (noProgressPasses === 4 || noProgressPasses === 10 || noProgressPasses === 18) {
        pendingNudge = true;
        if ((noProgressPasses === 10 || noProgressPasses === 18) && snapshot.mainBox && page.mouse) {
          const x = Math.round(snapshot.mainBox.x + Math.min(snapshot.mainBox.width * 0.5, Math.max(40, snapshot.mainBox.width - 40)));
          const y = Math.round(snapshot.mainBox.y + Math.min(snapshot.mainBox.height * 0.5, 300));
          if (x > 0 && y > 0) {
            await page.mouse.move(x, y).catch(() => undefined);
            await page.mouse.wheel(0, 1200).catch(() => undefined);
          }
        }
      }

      if (hasExplicitNoProgressLimit && noProgressPasses >= noProgressLimit) {
        if (expectedGroupCount !== undefined && groups.size < expectedGroupCount) {
          return finish(false, `Đã quét ${groups.size}/${expectedGroupCount} nhóm nhưng danh sách không tải thêm; đã dừng để tránh lặp vô hạn. Hãy đồng bộ lại.`);
        }
        if (!groups.size && !snapshot.empty) {
          return finish(false, 'Danh sách nhóm không tải thêm; đã dừng để tránh lặp vô hạn. Hãy đồng bộ lại.');
        }
      }

      if (Date.now() - quietSince >= quietMs) {
        if (expectedGroupCount !== undefined && groups.size < expectedGroupCount) {
          return finish(false, `Đã quét ${groups.size}/${expectedGroupCount} nhóm nhưng danh sách không tải thêm; đã dừng để tránh lặp vô hạn. Hãy đồng bộ lại.`);
        }
        if (!groups.size && !snapshot.empty) {
          return finish(false);
        }
        const finalCheck = await runGuardIfStale(true);
        if (finalCheck) return finalCheck;
        return finish(true);
      }
    } else {
      quietSince = 0;
    }

    const waitMs = madeProgress || snapshot.moved || !snapshot.atBottom
      ? Math.min(pollMs, 80)
      : pollMs;
    await page.waitForTimeout(waitMs);
  }
  return finish(false);
}
