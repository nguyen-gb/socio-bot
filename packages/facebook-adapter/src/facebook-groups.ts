import { MAX_FACEBOOK_CROSS_POST_ADDITIONAL_GROUPS, normalizeFacebookGroupUrl, randomIntervalSeconds, type ActionResult } from '@socio/contracts';
import { gotoPlatformPage, LoginRequiredError, type PlatformMediaFile, type PlatformSession } from '@socio/platform-core';
import type { Locator, Page, Request, Response } from 'playwright';
import { isTaskPostRequest, readPostConfirmation, type FacebookPostConfirmation } from './facebook-post-confirmation';
import { attachFacebookImages } from './facebook-images';
import { scanJoinedFacebookGroups, type GroupSyncTiming } from './facebook-group-sync';

export interface FacebookPostGroupTarget {
  groupUrl: string;
  groupName?: string;
}

export interface FacebookPostGroupOutcome {
  groupUrl: string;
  groupName?: string;
  publicationStatus: 'PUBLISHED' | 'PENDING_APPROVAL' | 'SKIPPED_DUPLICATE' | 'UNKNOWN' | 'FAILED';
  postUrl?: string | null;
  crossPosted?: boolean;
  sideEffectStarted?: boolean;
  reason?: string;
}

export interface FacebookPostOptions {
  groupName?: string;
  additionalGroups?: FacebookPostGroupTarget[];
  intervalSeconds?: number;
  intervalMinSeconds?: number;
  intervalMaxSeconds?: number;
}

const JOIN = /^(Join group|Join|Request to join(?: group)?|Join again|Tham gia nhóm|Yêu cầu tham gia(?: nhóm)?|Tham gia lại|Accept invitation|Chấp nhận lời mời)$/i;
const JOINED = /^(Joined|Member|You(?:'|’)re a member|Đã tham gia|Bạn là thành viên|Leave group|Rời nhóm)$/i;
const PENDING = /^(Cancel request|Hủy yêu cầu|Request sent|Requested|Membership pending|Pending approval|Đã gửi yêu cầu|Yêu cầu đã gửi|Chờ duyệt|Đang chờ phê duyệt)$/i;
const PENDING_NOTICE = /Your (?:membership |join )?request(?: to join(?: this group)?)? (?:is pending|has been sent)|You(?:'|’)ve requested to join|Your membership is pending|Yêu cầu tham gia của bạn.*(?:chờ|đã.*gửi)|Bạn đã gửi yêu cầu tham gia/i;
const QUESTIONS = /(?:answer|membership|participation) questions|group rules|agree to.*rules|trả lời.*câu hỏi|câu hỏi.*(?:thành viên|tham gia)|quy tắc nhóm|đồng ý.*quy tắc/i;
const QUESTION_PROMPT = /answer (?:membership |participation )?questions|trả lời (?:các )?câu hỏi|agree to (?:the )?group rules|đồng ý (?:với )?quy tắc nhóm/i;
const UNAVAILABLE = /This content (?:isn't|is not|isn’t) available|This group is (?:no longer available|paused|archived)|You can(?:not|'t|’t) (?:join|access) this group|Nội dung này hiện không (?:khả dụng|hiển thị)|Nhóm này (?:không còn|đã bị|đã tạm dừng)|Nhóm đã được lưu trữ|Bạn không thể (?:tham gia|truy cập) nhóm/i;
const GROUP_CONTENT = ':not(article *, [role="article"] *, nav *, [role="navigation"] *)';
const ADMIN_TOOLS = /^(Admin tools|Công cụ quản trị(?: viên)?|Công cụ quản lý)$/i;
const ADMIN_ROUTES = new Set(['admin_assistant', 'pending_posts', 'admin_activities', 'member_reported_content', 'group_quality', 'edit', 'community_roles', 'manage_rules']);
const PENDING_POST = /Your post is pending|Your post has been submitted|Bài viết.*(chờ|đợi).*duyệt|Bài viết của bạn đã được gửi/i;
const COMPOSER = /Write something|Write a post|Bạn viết gì|Viết bài|Bạn đang nghĩ gì/i;
const MENTIONS = /^(Mentions suggestions|Gợi ý nhắc đến|Gợi ý đề cập|Gợi ý gắn thẻ)$/i;
const ADD_GROUPS_TRIGGER = /^(?:Add groups|Thêm nhóm|Thêm vào nhóm|\d+\s+(?:group|groups|nhóm))$/i;
const ADD_GROUPS_COUNT = /^(\d+)\s+(?:group|groups|nhóm)$/i;
const ADD_GROUPS_SEARCH = /^(?:Search groups|Tìm kiếm nhóm|Tìm nhóm)$/i;
const ADD_GROUPS_DONE = /^(?:Done|Xong|Lưu|Save|Xác nhận|Confirm)$/i;
const ADD_GROUPS_BACK = /^(?:Back|Quay lại)$/i;
const COMPOSER_CLOSE = /^(?:Close composer dialogue|Close|Đóng)$/i;
const DISCARD_POST = /^(?:Discard|Bỏ|Rời khỏi|Leave)$/i;
const normalizeText = (text: string) => text.replace(/\s+/g, ' ').trim();
const normalizeGroupName = (name: string) => name.replace(/\s+/g, ' ').trim().toLocaleLowerCase();

export class FacebookGroupsAutomation {
  constructor(private readonly timing: GroupSyncTiming & { mainTimeoutMs?: number; controlTimeoutMs?: number; joinConfirmationTimeoutMs?: number; postConfirmationTimeoutMs?: number; imageUploadTimeoutMs?: number; addGroupsProbeTimeoutMs?: number; fallbackIntervalMs?: number } = {}) {}
  async sync(session: PlatformSession): Promise<ActionResult> {
    const page = automationPage(session);
    if (!isJoinedGroupsPage(page.url())) {
      await gotoPlatformPage(page, 'https://www.facebook.com/groups/joins/', undefined, {
        timeoutMs: 45_000,
      });
    }
    await dismissWelcome(page);
    await page.getByRole('main').first()
      .waitFor({ state: 'visible', timeout: this.timing.mainTimeoutMs ?? 30_000 })
      .catch(() => undefined);
    return scanJoinedFacebookGroups(page, () => guard(page), this.timing);
  }

  async join(session: PlatformSession, inputUrl: string): Promise<ActionResult> {
    const page = automationPage(session);
    const groupUrl = normalizeFacebookGroupUrl(inputUrl);
    const blocked = await openGroupsPage(page, groupUrl, this.timing.mainTimeoutMs, true);
    if (blocked) return blocked;
    if (!isGroupPage(page, groupUrl)) return manual('Facebook không mở đúng trang nhóm đích; không gửi yêu cầu', { groupUrl, membershipStatus: 'UNKNOWN' });
    const groupName = await page.title();
    const data = { groupUrl, groupName };
    const controlsUntil = Date.now() + (this.timing.controlTimeoutMs ?? 15_000);
    let state = await joinState(page, groupUrl, data, true, true);
    while (!state.result && !state.button && Date.now() < controlsUntil) {
      await page.waitForTimeout(150);
      state = await joinState(page, groupUrl, data, true, false);
    }
    if (state.result) return state.result;
    if (!state.button) return manual('Không có nút tham gia khả dụng; nhóm có thể bị hạn chế hoặc giao diện chưa tải đầy đủ.', { ...data, membershipStatus: 'UNKNOWN' });
    await session.beforeExternalAction?.();
    // Recheck after the durable marker: membership/login can change while it is saved.
    state = await joinState(page, groupUrl, data, true, true);
    if (state.result) return state.result;
    if (!state.button) return manual('Nút tham gia đã thay đổi; không gửi yêu cầu.', { ...data, membershipStatus: 'UNKNOWN' });
    try { await state.button.click({ timeout: 15_000 }); }
    catch {
      const interrupted = await guard(page);
      if (interrupted) return interrupted;
      return manual('Thao tác tham gia bị gián đoạn, chưa rõ đã gửi hay chưa. Kiểm tra thủ công, không tự gửi lại.', { ...data, membershipStatus: 'UNKNOWN' });
    }
    const confirmationUntil = Date.now() + (this.timing.joinConfirmationTimeoutMs ?? 15_000);
    let lastCheckedUrl = page.url();
    do {
      const currentUrl = page.url();
      const urlChanged = currentUrl !== lastCheckedUrl;
      lastCheckedUrl = currentUrl;
      state = await joinState(page, groupUrl, data, false, urlChanged);
      if (state.result) return state.result;
      await page.waitForTimeout(150);
    } while (Date.now() < confirmationUntil);
    return manual('Đã bấm tham gia nhưng chưa xác nhận được kết quả. Không tự gửi lại yêu cầu.', { ...data, membershipStatus: 'UNKNOWN' });
  }

  async post(session: PlatformSession, inputUrl: string, text: string, mediaAssetIds: string[] = [], options: FacebookPostOptions = {}): Promise<ActionResult> {
    if (mediaAssetIds.length && !session.resolveMediaAssets) throw new Error('Worker chưa hỗ trợ tải ảnh; chưa gửi bài.');
    const images = mediaAssetIds.length ? await session.resolveMediaAssets!(mediaAssetIds) : [];
    if (images.length !== mediaAssetIds.length) throw new Error('Không tải đủ ảnh của bài viết; chưa gửi bài.');
    const page = automationPage(session);
    const normalizedPrimaryUrl = normalizeFacebookGroupUrl(inputUrl);
    const primaryTarget: FacebookPostGroupTarget = {
      groupUrl: normalizedPrimaryUrl,
      ...(options.groupName?.trim() ? { groupName: options.groupName.trim() } : {}),
    };
    const seenUrls = new Set<string>([normalizedPrimaryUrl]);
    const additionalTargets: FacebookPostGroupTarget[] = [];
    for (const rawTarget of options.additionalGroups ?? []) {
      const normalizedUrl = normalizeFacebookGroupUrl(rawTarget.groupUrl);
      if (seenUrls.has(normalizedUrl)) continue;
      seenUrls.add(normalizedUrl);
      additionalTargets.push({
        groupUrl: normalizedUrl,
        ...(rawTarget.groupName?.trim() ? { groupName: rawTarget.groupName.trim() } : {}),
      });
      if (additionalTargets.length >= MAX_FACEBOOK_CROSS_POST_ADDITIONAL_GROUPS) break;
    }

    if (additionalTargets.length === 0) {
      const single = await this.postSingleGroup(session, page, primaryTarget, text, images);
      return single.result;
    }

    const remaining: FacebookPostGroupTarget[] = [primaryTarget, ...additionalTargets];
    const outcomes: FacebookPostGroupOutcome[] = [];
    let crossPostSupported: boolean | undefined;
    let anySideEffectStarted = false;
    let firstPostUrl: string | undefined;

    const recordOutcome = async (outcome: FacebookPostGroupOutcome) => {
      outcomes.push(outcome);
      if (outcome.sideEffectStarted) anySideEffectStarted = true;
      if (!firstPostUrl && outcome.postUrl) firstPostUrl = outcome.postUrl;
      await session.recordActionProgress?.({
        action: 'POST_FACEBOOK_GROUP',
        groupUrl: outcome.groupUrl,
        ...(outcome.groupName ? { groupName: outcome.groupName } : {}),
        status: outcome.publicationStatus,
        ...(outcome.postUrl ? { postUrl: outcome.postUrl } : {}),
        ...(typeof outcome.crossPosted === 'boolean' ? { crossPosted: outcome.crossPosted } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        completedAt: new Date().toISOString(),
      });
    };

    let firstIteration = true;
    const sessionSignal = (session as PlatformSession & { signal?: AbortSignal }).signal;
    while (remaining.length > 0) {
      if (!firstIteration) {
        const delayMs = this.timing.fallbackIntervalMs ?? randomIntervalSeconds(options) * 1_000;
        await waitWithAbort(delayMs, sessionSignal);
      }
      firstIteration = false;

      const currentTarget = remaining.shift()!;
      const allowCrossPost = crossPostSupported !== false && remaining.length > 0;
      const attempt = await this.postSingleGroup(
        session,
        page,
        currentTarget,
        text,
        images,
        allowCrossPost ? { crossPostCandidates: remaining.slice(0, MAX_FACEBOOK_CROSS_POST_ADDITIONAL_GROUPS) } : {},
      );
      if (attempt.crossPostSupported !== undefined) {
        crossPostSupported = attempt.crossPostSupported;
      }

      const data = attempt.result.data ?? {};
      const status = typeof data.publicationStatus === 'string' ? data.publicationStatus : undefined;
      const postUrl = typeof data.postUrl === 'string' ? data.postUrl : undefined;
      const reason = typeof data.reason === 'string' ? data.reason : undefined;
      const isAccountBlocked = data.accountChallenged === true || data.loginRequired === true;

      if (attempt.result.ok && (status === 'PUBLISHED' || status === 'PENDING_APPROVAL')) {
        await recordOutcome({
          ...currentTarget,
          publicationStatus: status,
          ...(postUrl ? { postUrl } : {}),
          crossPosted: false,
          sideEffectStarted: true,
        });
        if (attempt.selectedAdditional.length > 0) {
          const additionalPostUrls = data.additionalPostUrls && typeof data.additionalPostUrls === 'object' && !Array.isArray(data.additionalPostUrls)
            ? data.additionalPostUrls as Record<string, string>
            : undefined;
          const selectedSet = new Set(attempt.selectedAdditional.map(item => item.groupUrl));
          for (const added of attempt.selectedAdditional) {
            const addedPostUrl = additionalPostUrls?.[added.groupUrl];
            await recordOutcome({
              ...added,
              publicationStatus: status,
              ...(addedPostUrl ? { postUrl: addedPostUrl } : {}),
              crossPosted: true,
              sideEffectStarted: true,
            });
          }
          for (let index = remaining.length - 1; index >= 0; index -= 1) {
            if (selectedSet.has(remaining[index]!.groupUrl)) remaining.splice(index, 1);
          }
        }
        continue;
      }

      const failedStatus = attempt.sideEffectStarted || status === 'UNKNOWN' ? 'UNKNOWN' : 'FAILED';
      await recordOutcome({
        ...currentTarget,
        publicationStatus: failedStatus,
        ...(postUrl ? { postUrl } : {}),
        ...(attempt.selectedAdditional.length ? { crossPosted: false } : {}),
        sideEffectStarted: attempt.sideEffectStarted,
        ...(reason ? { reason } : {}),
      });
      if (attempt.selectedAdditional.length > 0 && (attempt.sideEffectStarted || isAccountBlocked)) {
        const selectedSet = new Set(attempt.selectedAdditional.map(item => item.groupUrl));
        for (const added of attempt.selectedAdditional) {
          await recordOutcome({
            ...added,
            publicationStatus: failedStatus,
            crossPosted: true,
            sideEffectStarted: attempt.sideEffectStarted,
            ...(reason ? { reason } : {}),
          });
        }
        for (let index = remaining.length - 1; index >= 0; index -= 1) {
          if (selectedSet.has(remaining[index]!.groupUrl)) remaining.splice(index, 1);
        }
      }

      if (isAccountBlocked || failedStatus === 'UNKNOWN') {
        for (const unattempted of remaining.splice(0)) {
          await recordOutcome({
            ...unattempted,
            publicationStatus: 'FAILED',
            sideEffectStarted: false,
            reason: reason ?? 'Đã dừng do tác vụ trước đó gặp hạn chế hoặc chưa rõ kết quả',
          });
        }
        return {
          ok: false,
          ...(firstPostUrl ? { externalReference: firstPostUrl } : {}),
          data: buildMultiGroupResultData(normalizedPrimaryUrl, outcomes, crossPostSupported === true, anySideEffectStarted, {
            ...(postUrl ? { postUrl } : {}),
            ...(reason ? { reason } : {}),
            requiresAction: data.requiresAction === true || isAccountBlocked,
            ...(data.accountChallenged === true ? { accountChallenged: true } : {}),
          }),
        };
      }
    }

    const allSucceeded = outcomes.every(item => ['PUBLISHED', 'PENDING_APPROVAL', 'SKIPPED_DUPLICATE'].includes(item.publicationStatus));
    const firstFailure = outcomes.find(item => !['PUBLISHED', 'PENDING_APPROVAL', 'SKIPPED_DUPLICATE'].includes(item.publicationStatus));
    return {
      ok: allSucceeded,
      ...(firstPostUrl ? { externalReference: firstPostUrl } : {}),
      data: buildMultiGroupResultData(normalizedPrimaryUrl, outcomes, crossPostSupported === true, anySideEffectStarted, {
        ...(firstPostUrl ? { postUrl: firstPostUrl } : {}),
        ...(firstFailure?.reason ? { reason: firstFailure.reason } : {}),
        ...(!allSucceeded ? { requiresAction: true } : {}),
      }),
    };
  }

  private async postSingleGroup(
    session: PlatformSession,
    page: Page,
    target: FacebookPostGroupTarget,
    text: string,
    images: PlatformMediaFile[],
    options: { crossPostCandidates?: FacebookPostGroupTarget[] } = {},
  ): Promise<{
    result: ActionResult;
    selectedAdditional: FacebookPostGroupTarget[];
    crossPostSupported?: boolean;
    sideEffectStarted: boolean;
  }> {
    const groupUrl = normalizeFacebookGroupUrl(target.groupUrl);
    const blocked = await openGroupsPage(page, groupUrl, this.timing.mainTimeoutMs);
    if (blocked) return { result: blocked, selectedAdditional: [], sideEffectStarted: false };
    if (!isGroupPage(page, groupUrl)) return { result: manual('Facebook không mở đúng trang nhóm đích; không gửi bài', { groupUrl }), selectedAdditional: [], sideEffectStarted: false };
    const main = page.getByRole('main').first();
    if (!(await main.isVisible())) return { result: manual('Không xác định được nội dung nhóm đích; đã dừng', { groupUrl }), selectedAdditional: [], sideEffectStarted: false };
    // Facebook collapses long posts in the feed, so full-text matching cannot
    // confirm the result of a successful long submission.
    const excerpt = normalizeText(text).slice(0, 160);
    const previousPosts = await page.getByRole('article').filter({ hasText: excerpt, visible: true }).count();
    const pendingBefore = await page.getByText(PENDING_POST).first().isVisible();
    const openComposer = groupButtons(page, COMPOSER).first();
    await openComposer.waitFor({ state: 'visible', timeout: this.timing.controlTimeoutMs ?? 20_000 }).catch(() => undefined);
    const beforeComposer = await guard(page);
    if (beforeComposer) return { result: beforeComposer, selectedAdditional: [], sideEffectStarted: false };
    if (!(await openComposer.isVisible())) return { result: manual('Nhóm không có nút soạn bài hoặc account chưa được phép đăng', { groupUrl }), selectedAdditional: [], sideEffectStarted: false };
    if (!(await openComposer.isEnabled())) return { result: manual('Nút soạn bài đang bị vô hiệu hóa; chưa gửi bài.', { groupUrl }), selectedAdditional: [], sideEffectStarted: false };
    await openComposer.click({ timeout: 15_000 });
    // Facebook nests a header-only dialog inside the actual composer modal.
    // Select the outer dialog; the last dialog can contain no editor at all.
    let dialog = page.getByRole('dialog').filter({ visible: true }).first();
    await dialog.waitFor({ state: 'visible', timeout: this.timing.controlTimeoutMs ?? 20_000 }).catch(() => undefined);
    if (!(await dialog.isVisible())) return { result: manual('Không mở được khung soạn bài', { groupUrl }), selectedAdditional: [], sideEffectStarted: false };
    let textbox = dialog.locator('[role="textbox"][contenteditable="true"], [contenteditable="true"][data-lexical-editor="true"]').filter({ visible: true }).first();
    // The dialog shell is visible before its editor and publishing controls hydrate.
    await textbox.waitFor({ state: 'visible', timeout: this.timing.controlTimeoutMs ?? 30_000 }).catch(() => undefined);
    if (!(await textbox.isVisible())) return { result: manual('Không tìm thấy trường nội dung bài đăng', { groupUrl }), selectedAdditional: [], sideEffectStarted: false };
    await textbox.fill(text);
    if (normalizeText(await textbox.innerText()) !== normalizeText(text)) return { result: manual('Nội dung trong khung soạn chưa khớp; chưa gửi bài', { groupUrl }), selectedAdditional: [], sideEffectStarted: false };
    let imagesReady = images.length ? await attachFacebookImages(page, dialog, images, this.timing.imageUploadTimeoutMs) : async () => true;

    let selectedAdditional: FacebookPostGroupTarget[] = [];
    let crossPostSupported: boolean | undefined;
    if (options.crossPostCandidates?.length) {
      const addGroupsTrigger = dialog.getByRole('button', { name: ADD_GROUPS_TRIGGER }).filter({ visible: true }).first();
      await addGroupsTrigger.waitFor({ state: 'visible', timeout: this.timing.addGroupsProbeTimeoutMs ?? 450 }).catch(() => undefined);
      const triggerReady = await addGroupsTrigger.isVisible().catch(() => false)
        && await addGroupsTrigger.isEnabled().catch(() => false)
        && await addGroupsTrigger.getAttribute('aria-disabled').catch(() => null) !== 'true';
      if (!triggerReady) {
        crossPostSupported = false;
      } else {
        const selection = await selectAdditionalGroupsInComposer(
          page,
          dialog,
          textbox,
          addGroupsTrigger,
          options.crossPostCandidates,
          text,
          this.timing.controlTimeoutMs ?? 15_000,
        );
        crossPostSupported = selection.supported;
        selectedAdditional = selection.selected;
        if (selection.resetComposerRequired || (selectedAdditional.length > 0 && images.length > 0 && !(await imagesReady()))) {
          // Facebook removes Photo/video and can strip media when cross-posting to extra groups.
          // Reset the composer cleanly and repost to the primary group alone with images intact.
          await closeComposerCleanly(page, dialog, this.timing.controlTimeoutMs ?? 15_000);
          const retried = await this.postSingleGroup(session, page, target, text, images, {});
          return { ...retried, crossPostSupported: false };
        }
      }
    }

    const submit = dialog.getByRole('button', { name: /^(Post|Đăng|Submit|Gửi)$/i }).first();
    await submit.waitFor({ state: 'visible', timeout: this.timing.controlTimeoutMs ?? 15_000 }).catch(() => undefined);
    const enabledUntil = Date.now() + (this.timing.controlTimeoutMs ?? 15_000);
    while (await submit.isVisible() && !(await submit.isEnabled()) && Date.now() < enabledUntil) await page.waitForTimeout(250);
    if (!(await submit.isVisible()) || !(await submit.isEnabled())) return { result: manual('Nút đăng chưa sẵn sàng; kiểm tra yêu cầu của nhóm', { groupUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: false };
    // Entering even a plain word can open Facebook's mention typeahead over
    // Post. Escape only that known suggestion UI, never click an option or
    // force-click through it. Trial clicks have no publishing side effect.
    const actionableUntil = Date.now() + (this.timing.controlTimeoutMs ?? 15_000);
    let actionable = false;
    do {
      const suggestions = page.getByRole('listbox', { name: MENTIONS }).filter({ visible: true }).first();
      if (await suggestions.isVisible()) {
        await textbox.press('Escape', { timeout: 2000 }).catch(() => undefined);
        await suggestions.waitFor({ state: 'hidden', timeout: 500 }).catch(() => undefined);
      }
      const interrupted = await guard(page);
      if (interrupted) return { result: interrupted, selectedAdditional, crossPostSupported, sideEffectStarted: false };
      if (!isGroupPage(page, groupUrl) || !(await dialog.isVisible()) || !(await textbox.isVisible())
        || normalizeText(await textbox.innerText()) !== normalizeText(text)) return { result: manual('Khung soạn bài hoặc nội dung đã thay đổi khi xử lý gợi ý; chưa gửi bài.', { groupUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: false };
      try {
        await submit.click({ trial: true, timeout: Math.max(1, Math.min(750, actionableUntil - Date.now())) });
        actionable = true;
      } catch { /* Wait for a transient overlay without attempting to publish. */ }
      if (actionable) break;
      await page.waitForTimeout(100);
    } while (Date.now() < actionableUntil);
    if (!actionable) return { result: manual('Nút Đăng đang bị lớp giao diện che hoặc chưa thể bấm; chưa gửi bài. Mở browser để kiểm tra.', { groupUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: false };
    const beforeSubmit = await guard(page);
    if (beforeSubmit) return { result: beforeSubmit, selectedAdditional, crossPostSupported, sideEffectStarted: false };
    if (!isGroupPage(page, groupUrl)) return { result: manual('Facebook đã chuyển sang nhóm khác; không gửi bài.', { groupUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: false };
    if (!(await imagesReady())) return { result: manual('Ảnh trong khung soạn chưa sẵn sàng hoặc đã thay đổi; chưa gửi bài.', { groupUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: false };
    await session.beforeExternalAction?.();
    const afterMarker = await guard(page);
    if (afterMarker) return { result: afterMarker, selectedAdditional, crossPostSupported, sideEffectStarted: true };
    if (!isGroupPage(page, groupUrl) || !(await dialog.isVisible()) || !(await submit.isVisible()) || !(await submit.isEnabled())
      || normalizeText(await textbox.innerText()) !== normalizeText(text)) return { result: manual('Trang nhóm hoặc khung soạn bài đã thay đổi; chưa gửi bài.', { groupUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: true };
    // Typeahead responses can arrive AFTER a successful pointer trial while
    // the durable marker is saved. Activate the actual Post control using its
    // keyboard interaction, not coordinates that a late suggestion can cover.
    // Focus Post itself (never Enter in the editor/listbox, which selects a tag).
    const lateSuggestions = page.getByRole('listbox', { name: MENTIONS }).filter({ visible: true }).first();
    if (await lateSuggestions.isVisible()) {
      await textbox.press('Escape', { timeout: 2000 }).catch(() => undefined);
      await lateSuggestions.waitFor({ state: 'hidden', timeout: 500 }).catch(() => undefined);
      if (await lateSuggestions.isVisible() || !(await dialog.isVisible()) || !(await textbox.isVisible())) return { result: manual('Gợi ý vừa xuất hiện chưa đóng được hoặc khung soạn đã thay đổi; chưa kích hoạt gửi.', { groupUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: true };
    }
    await submit.focus();
    if (!(await submit.evaluate(element => document.activeElement === element)) || !(await submit.isEnabled())
      || !isGroupPage(page, groupUrl) || !(await dialog.isVisible()) || normalizeText(await textbox.innerText()) !== normalizeText(text)
      || !(await imagesReady())) return { result: manual('Không focus được nút Đăng hoặc nội dung/ảnh đã thay đổi; chưa kích hoạt gửi.', { groupUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: true };
    const actorId = (await page.context().cookies('https://www.facebook.com/')).find(cookie => cookie.name === 'c_user')?.value ?? '';
    let creation: FacebookPostConfirmation | undefined;
    let listening = true;
    let creationObserved = false;
    const isCrossPost = selectedAdditional.length > 0;
    const matchesCreation = (request: Request) => {
      const endpoint = new URL(request.url());
      return endpoint.protocol === 'https:' && ['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(endpoint.hostname)
        && (!endpoint.port || endpoint.port === '443') && /^\/api\/graphql\/?$/.test(endpoint.pathname) && request.method() === 'POST'
        && isTaskPostRequest(request.postData() ?? '', groupUrl, text, actorId, images.length, isCrossPost);
    };
    const additionalUrls = selectedAdditional.map(item => item.groupUrl);
    const observeRequest = (request: Request) => { if (matchesCreation(request)) creationObserved = true; };
    const observeCreation = (response: Response) => {
      const request = response.request();
      if (!matchesCreation(request)) return;
      creationObserved = true;
      if (response.status() >= 400) { creation = { status: 'REJECTED', reason: `Facebook trả lỗi HTTP ${response.status()} khi tạo bài; kiểm tra trước khi thử lại.` }; return; }
      void response.text().then(body => {
        if (listening) creation = readPostConfirmation(body, groupUrl, text, additionalUrls);
      }).catch(() => undefined);
    };
    page.on('request', observeRequest);
    page.on('response', observeCreation);
    try {
      await submit.press('Enter', { timeout: 15_000 });
      const confirmationUntil = Date.now() + (this.timing.postConfirmationTimeoutMs ?? 20_000);
      do {
        const interrupted = await guard(page);
        if (interrupted) return { result: interrupted, selectedAdditional, crossPostSupported, sideEffectStarted: true };
        if (!isGroupPage(page, groupUrl)) return { result: manual('Đã gửi thao tác nhưng Facebook chuyển sang trang khác. Kiểm tra nhóm đích trước khi thử lại.', { groupUrl, publicationStatus: 'UNKNOWN' }), selectedAdditional, crossPostSupported, sideEffectStarted: true };
        if (creation?.status === 'REJECTED') return { result: manual(creation.reason ?? 'Facebook không xác nhận tạo bài.', { groupUrl, publicationStatus: 'UNKNOWN', postUrl: creation.postUrl }), selectedAdditional, crossPostSupported, sideEffectStarted: true };
        if (creation?.status === 'PUBLISHED' || creation?.status === 'PENDING_APPROVAL') return {
          result: {
            ok: true, externalReference: creation.postUrl,
            data: {
              groupUrl,
              publicationStatus: creation.status,
              postUrl: creation.postUrl,
              ...(creation.additionalPostUrls && Object.keys(creation.additionalPostUrls).length ? { additionalPostUrls: creation.additionalPostUrls } : {}),
              confirmationSource: 'CREATION_RESPONSE',
            },
          },
          selectedAdditional,
          crossPostSupported,
          sideEffectStarted: true,
        };
        const pendingNotice = page.getByText(PENDING_POST).first();
        if (!pendingBefore && (!images.length || creationObserved) && await pendingNotice.isVisible()) return {
          result: { ok: true, data: { groupUrl, publicationStatus: 'PENDING_APPROVAL' } },
          selectedAdditional,
          crossPostSupported,
          sideEffectStarted: true,
        };
        const posted = page.getByRole('article').filter({ hasText: excerpt, visible: true });
        if (!images.length && excerpt && !creationObserved && !(await dialog.isVisible()) && await posted.count() > previousPosts) {
          const permalink = posted.last().locator('a[href*="/posts/"],a[href*="permalink"]').first();
          const href = await permalink.count() ? await permalink.getAttribute('href') : null;
          const link = href ? new URL(href, groupUrl).href : null;
          return {
            result: { ok: true, externalReference: link ?? undefined, data: { groupUrl, publicationStatus: 'PUBLISHED', postUrl: link } },
            selectedAdditional,
            crossPostSupported,
            sideEffectStarted: true,
          };
        }
        await page.waitForTimeout(500);
      } while (Date.now() < confirmationUntil);
      return { result: manual('Đã gửi thao tác đăng nhưng chưa xác nhận được kết quả. Kiểm tra nhóm trước khi tạo tác vụ mới để tránh đăng trùng.', { groupUrl, publicationStatus: 'UNKNOWN' }), selectedAdditional, crossPostSupported, sideEffectStarted: true };
    } finally {
      listening = false;
      page.off('request', observeRequest);
      page.off('response', observeCreation);
    }
  }
}

function automationPage(session: PlatformSession): Page {
  if (!('getByRole' in session.page)) throw new Error('Facebook group actions require a Playwright page');
  return session.page as Page;
}

function isJoinedGroupsPage(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:'
      && ['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(url.hostname)
      && /^\/groups\/joins\/?$/.test(url.pathname);
  } catch {
    return false;
  }
}

function isGroupPage(page: Page, expected?: string): boolean {
  try { const url = normalizeFacebookGroupUrl(page.url()); return !expected || url === expected; } catch { return false; }
}

function groupButtons(page: Page, name: RegExp): Locator {
  return page.getByRole('main').first().getByRole('button', { name }).and(page.locator(GROUP_CONTENT)).filter({ visible: true });
}

async function hasGroupManagementTools(page: Page, expected: string): Promise<boolean> {
  // Admins/moderators can have a management sidebar instead of a Joined button.
  // Require two distinct tools in that sidebar for this exact group, not an
  // Admin badge in a post, a notification, or links for another group.
  const tools = page.getByRole('navigation', { name: ADMIN_TOOLS }).filter({ visible: true });
  const links = await tools.locator('a[href]').and(page.locator(':not(article *, [role="article"] *)')).filter({ visible: true })
    .evaluateAll(anchors => anchors.map(anchor => (anchor as HTMLAnchorElement).href));
  const groupPath = new URL(expected).pathname;
  const routes = new Set<string>();
  for (const href of links) {
    try {
      const target = new URL(href);
      if (target.protocol !== 'https:' || !['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(target.hostname)
        || target.username || target.password || !target.pathname.startsWith(groupPath)) continue;
      const route = target.pathname.slice(groupPath.length).replace(/\/$/, '');
      if (ADMIN_ROUTES.has(route)) routes.add(route);
    } catch { /* Ignore malformed or unrelated links. */ }
  }
  return routes.size >= 2;
}

async function joinState(
  page: Page,
  expected: string,
  data: Record<string, unknown>,
  beforeClick: boolean,
  checkCookies = true,
): Promise<{ result?: ActionResult; button?: Locator }> {
  if (typeof (page as { evaluate?: unknown }).evaluate !== 'function') {
    return joinStateViaLocators(page, expected, data, beforeClick);
  }

  let url: URL;
  try {
    url = new URL(page.url());
  } catch {
    return { result: manual('Facebook điều hướng ra ngoài nền tảng; đã dừng') };
  }
  if (!['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(url.hostname)) {
    return { result: manual('Facebook điều hướng ra ngoài nền tảng; đã dừng') };
  }
  if (/checkpoint|challenge|captcha/.test(url.pathname)) {
    return { result: manual('Facebook yêu cầu xác minh/CAPTCHA. Hãy thao tác thủ công.', { accountChallenged: true }) };
  }
  if (url.pathname.includes('/login')) {
    throw new LoginRequiredError();
  }
  if (checkCookies) {
    const cookies = await page.context().cookies('https://www.facebook.com/');
    if (!cookies.some((cookie) => cookie.name === 'c_user' && cookie.value)) {
      throw new LoginRequiredError();
    }
  }
  if (!isGroupPage(page, expected)) {
    return { result: manual('Facebook chuyển sang trang khác; không gửi yêu cầu.', { ...data, membershipStatus: 'UNKNOWN' }) };
  }

  const inspection = await page.evaluate(({ expectedUrl, shouldMarkJoin }) => {
    const visible = (element: Element): boolean => {
      if ((element as HTMLElement).hidden || element.getClientRects().length === 0) return false;
      return getComputedStyle(element).visibility !== 'hidden';
    };

    if (document.querySelector('iframe[src*="captcha"],input[name="captcha_response"]')) {
      return { kind: 'CAPTCHA' as const };
    }
    const emailInputs = [...document.querySelectorAll('input[name="email"]')].some(visible);
    const passInputs = [...document.querySelectorAll('input[name="pass"]')].some(visible);
    if (emailInputs && passInputs) {
      return { kind: 'LOGIN_REQUIRED' as const };
    }

    const collectVisibleText = (root: Element, skipSelector: string): string => {
      const parts: string[] = [];
      const walk = (node: Node) => {
        if (node.nodeType === 3) {
          const text = node.textContent;
          if (text) parts.push(text);
          return;
        }
        if (node.nodeType !== 1) return;
        const el = node as Element;
        if (el.matches(skipSelector) || !visible(el)) return;
        for (let child = el.firstChild; child; child = child.nextSibling) {
          walk(child);
        }
      };
      walk(root);
      return parts.join(' ').replace(/\s+/g, ' ').trim();
    };

    if (document.body) {
      const bodyNonArticleText = collectVisibleText(document.body, 'article, [role="article"], script, style, noscript');
      if (/You.re temporarily blocked|Bạn tạm thời bị chặn|We limit how often|Chúng tôi hạn chế tần suất/i.test(bodyNonArticleText)) {
        return { kind: 'TEMP_BLOCKED' as const };
      }
    }

    const questionsRe = /(?:answer|membership|participation) questions|group rules|agree to.*rules|trả lời.*câu hỏi|câu hỏi.*(?:thành viên|tham gia)|quy tắc nhóm|đồng ý.*quy tắc/i;
    const welcomeRe = /welcome to|chào mừng.*(?:nhóm|đến)|group by/i;
    const closeRe = /^(Close|Đóng)$/i;
    const postJoinMemberRe = /You(?:'|’)re now a member|Bạn (?:hiện |đã )?là thành viên|Participant questions|Câu hỏi dành cho người tham gia/i;
    const postJoinPendingRe = /Your (?:membership |join )?request.*pending|Your membership is pending|Yêu cầu tham gia.*chờ|Tư cách thành viên.*chờ/i;
    const exitWithoutAnsweringRe = /Exit without answering|Thoát mà không trả lời|Leave without answering|Rời khỏi mà không trả lời/i;
    const notNowRe = /^(Not Now|Để sau|Lúc khác|Skip|Bỏ qua)$/i;
    const exitButtonRe = /^(Exit|Thoát|Leave|Rời khỏi)$/i;

    const clickDialogButton = (dialogEl: Element, primaryRe: RegExp, fallbackRe?: RegExp): boolean => {
      const clickMatching = (pattern: RegExp): boolean => {
        for (const btn of dialogEl.querySelectorAll('button, [role="button"]')) {
          if (!visible(btn)) continue;
          const label = (btn.getAttribute('aria-label') ?? btn.textContent ?? '').replace(/\s+/g, ' ').trim();
          const disabled = (btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true';
          if (pattern.test(label) && !disabled) {
            (btn as HTMLElement).click();
            return true;
          }
        }
        return false;
      };
      return clickMatching(primaryRe) || (fallbackRe ? clickMatching(fallbackRe) : false);
    };

    for (const dialogEl of document.querySelectorAll('[role="dialog"]')) {
      if (!visible(dialogEl)) continue;
      const dialogText = (dialogEl.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (welcomeRe.test(dialogText) && !questionsRe.test(dialogText)) {
        clickDialogButton(dialogEl, closeRe);
      }
    }

    if (!shouldMarkJoin) {
      for (const dialogEl of document.querySelectorAll('[role="dialog"]')) {
        if (!visible(dialogEl)) continue;
        const dialogText = (dialogEl.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (postJoinMemberRe.test(dialogText) && clickDialogButton(dialogEl, notNowRe, closeRe)) {
          return { kind: 'DISMISSED_DIALOG' as const };
        }
        if (postJoinPendingRe.test(dialogText) && clickDialogButton(dialogEl, closeRe)) {
          return { kind: 'DISMISSED_DIALOG' as const };
        }
        if (exitWithoutAnsweringRe.test(dialogText) && clickDialogButton(dialogEl, exitButtonRe)) {
          return { kind: 'DISMISSED_DIALOG' as const };
        }
      }
    }

    for (const dialogEl of document.querySelectorAll('[role="dialog"]')) {
      if (!visible(dialogEl)) continue;
      const dialogText = (dialogEl.textContent ?? '').replace(/\s+/g, ' ').trim();
      return { kind: 'DIALOG_BLOCKED' as const, hasQuestions: questionsRe.test(dialogText) };
    }

    const main = document.querySelector('[role="main"], main');
    if (!main || !visible(main)) {
      return { kind: 'MAIN_NOT_VISIBLE' as const };
    }

    const groupText = collectVisibleText(main, 'article, [role="article"], nav, [role="navigation"], script, style, noscript');

    for (const previousMarked of main.querySelectorAll('[data-socio-join-btn]')) {
      previousMarked.removeAttribute('data-socio-join-btn');
    }

    const relatedHeadingRe = /^(Related groups|Suggested groups|Nhóm tương tự|Nhóm liên quan|Nhóm gợi ý)$/i;
    const mainHeading = main.querySelector('h1');
    const recommendedContainers = new Set<Element>();
    for (const heading of main.querySelectorAll('h2, h3, h4, [role="heading"]')) {
      const headingText = (heading.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!relatedHeadingRe.test(headingText)) continue;
      const region = heading.closest('section, [role="region"]');
      if (region && main.contains(region) && region !== main && (!mainHeading || !region.contains(mainHeading))) {
        recommendedContainers.add(region);
        continue;
      }
      let candidate: Element | null = heading.parentElement;
      let chosen: Element | null = null;
      const maxDepth = mainHeading ? 10 : 3;
      for (let depth = 0; depth < maxDepth && candidate && candidate !== main; depth += 1) {
        if (mainHeading && candidate.contains(mainHeading)) break;
        chosen = candidate;
        candidate = candidate.parentElement;
      }
      if (chosen) recommendedContainers.add(chosen);
    }
    const isRecommendedButton = (btn: Element): boolean => {
      if (recommendedContainers.size === 0) return false;
      for (let parent = btn.parentElement; parent && parent !== main; parent = parent.parentElement) {
        if (recommendedContainers.has(parent)) return true;
      }
      return false;
    };

    const joinRe = /^(Join group|Join|Request to join(?: group)?|Join again|Tham gia nhóm|Yêu cầu tham gia(?: nhóm)?|Tham gia lại|Accept invitation|Chấp nhận lời mời)$/i;
    const joinedRe = /^(Joined|Member|You(?:'|’)re a member|Đã tham gia|Bạn là thành viên|Leave group|Rời nhóm)$/i;
    const pendingRe = /^(Cancel request|Hủy yêu cầu|Request sent|Requested|Membership pending|Pending approval|Đã gửi yêu cầu|Yêu cầu đã gửi|Chờ duyệt|Đang chờ phê duyệt)$/i;
    const pendingNoticeRe = /Your (?:membership |join )?request(?: to join(?: this group)?)? (?:is pending|has been sent)|You(?:'|’)ve requested to join|Your membership is pending|Yêu cầu tham gia của bạn.*(?:chờ|đã.*gửi)|Bạn đã gửi yêu cầu tham gia/i;
    const unavailableRe = /This content (?:isn't|is not|isn’t) available|This group is (?:no longer available|paused|archived)|You can(?:not|'t|’t) (?:join|access) this group|Nội dung này hiện không (?:khả dụng|hiển thị)|Nhóm này (?:không còn|đã bị|đã tạm dừng)|Nhóm đã được lưu trữ|Bạn không thể (?:tham gia|truy cập) nhóm/i;
    const adminToolsRe = /^(Admin tools|Công cụ quản trị(?: viên)?|Công cụ quản lý)$/i;
    const adminRouteSet = new Set(['admin_assistant', 'pending_posts', 'admin_activities', 'member_reported_content', 'group_quality', 'edit', 'community_roles', 'manage_rules']);

    let joinedCount = 0;
    let pendingCount = 0;
    const joinButtons: Element[] = [];
    for (const btn of main.querySelectorAll('button, [role="button"]')) {
      if (!visible(btn) || btn.closest('article, [role="article"], nav, [role="navigation"]') || isRecommendedButton(btn)) continue;
      const label = (btn.getAttribute('aria-label') ?? btn.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (joinedRe.test(label)) joinedCount += 1;
      if (pendingRe.test(label)) pendingCount += 1;
      if (joinRe.test(label)) joinButtons.push(btn);
    }

    const limited = /You have limited membership|Bạn (?:có|đang có) tư cách thành viên hạn chế/i.test(groupText);
    const pending = pendingCount > 0 || pendingNoticeRe.test(groupText);
    const joined = joinedCount > 0;

    if ((shouldMarkJoin || (!joined && !pending))
      && /answer (?:membership |participation )?questions|trả lời (?:các )?câu hỏi|agree to (?:the )?group rules|đồng ý (?:với )?quy tắc nhóm/i.test(groupText)) {
      return { kind: 'DIALOG_BLOCKED' as const, hasQuestions: true };
    }

    let management = false;
    if (pending || (!joined && !limited)) {
      const groupPath = new URL(expectedUrl).pathname;
      for (const nav of document.querySelectorAll('nav, [role="navigation"]')) {
        if (!visible(nav) || nav.closest('article, [role="article"]')) continue;
        let navName = nav.getAttribute('aria-label') ?? '';
        if (!navName) {
          const labelledBy = nav.getAttribute('aria-labelledby');
          if (labelledBy) {
            navName = labelledBy.split(/\s+/).map(id => document.getElementById(id)?.textContent ?? '').join(' ');
          }
        }
        if (!adminToolsRe.test(navName.replace(/\s+/g, ' ').trim())) continue;
        const routes = new Set<string>();
        for (const anchor of nav.querySelectorAll('a[href]')) {
          if (!visible(anchor) || anchor.closest('article, [role="article"]')) continue;
          try {
            const target = new URL((anchor as HTMLAnchorElement).href);
            if (target.protocol !== 'https:' || !['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(target.hostname)
              || target.username || target.password || !target.pathname.startsWith(groupPath)) continue;
            const route = target.pathname.slice(groupPath.length).replace(/\/$/, '');
            if (adminRouteSet.has(route)) routes.add(route);
          } catch { /* Ignore malformed links. */ }
        }
        if (routes.size >= 2) {
          management = true;
          break;
        }
      }
    }

    const unavailable = unavailableRe.test(groupText);
    let hasEnabledJoinButton = false;
    if (shouldMarkJoin && !joined && !limited && !pending && !management && !unavailable && joinButtons.length === 1) {
      const targetBtn = joinButtons[0]!;
      const disabled = (targetBtn as HTMLButtonElement).disabled || targetBtn.getAttribute('aria-disabled') === 'true';
      if (!disabled) {
        targetBtn.setAttribute('data-socio-join-btn', '1');
        hasEnabledJoinButton = true;
      }
    }

    return {
      kind: 'OK' as const,
      joined,
      limited,
      pending,
      management,
      unavailable,
      joinButtonCount: joinButtons.length,
      hasEnabledJoinButton,
    };
  }, { expectedUrl: expected, shouldMarkJoin: beforeClick });

  if (inspection.kind === 'DISMISSED_DIALOG') {
    return {};
  }
  if (inspection.kind === 'CAPTCHA') {
    return { result: manual('Facebook yêu cầu xác minh/CAPTCHA. Hãy thao tác thủ công.', { accountChallenged: true }) };
  }
  if (inspection.kind === 'LOGIN_REQUIRED') {
    throw new LoginRequiredError();
  }
  if (inspection.kind === 'TEMP_BLOCKED') {
    return { result: manual('Facebook giới hạn account. Đã dừng, không thử vượt giới hạn.', { accountChallenged: true }) };
  }
  if (inspection.kind === 'MAIN_NOT_VISIBLE') {
    return { result: manual('Không xác định được nội dung nhóm đích; đã dừng', { groupUrl: data.groupUrl }) };
  }
  if (inspection.kind === 'DIALOG_BLOCKED') {
    return {
      result: manual(
        inspection.hasQuestions
          ? 'Nhóm yêu cầu trả lời câu hỏi hoặc xác nhận quy tắc. Hãy thao tác thủ công.'
          : 'Có hộp thoại cần thao tác thủ công; chưa xác nhận tham gia.',
        { ...data, membershipStatus: 'REQUIRES_ACTION' },
      ),
    };
  }

  if ((inspection.joined || inspection.limited) && inspection.pending) {
    return { result: manual('Trạng thái tham gia và chờ duyệt đang mâu thuẫn. Kiểm tra thủ công, không gửi thêm yêu cầu.', { ...data, membershipStatus: 'UNKNOWN' }) };
  }
  if (inspection.joined) {
    return { result: { ok: true, data: { ...data, membershipStatus: 'JOINED', ...(beforeClick ? { alreadyJoined: true } : {}) } } };
  }
  if (inspection.limited) {
    return { result: { ok: true, data: { ...data, membershipStatus: 'JOINED', limitedMembership: true, ...(beforeClick ? { alreadyJoined: true } : {}) } } };
  }
  if (inspection.pending) {
    if (inspection.management) {
      return { result: manual('Trạng thái tham gia và chờ duyệt đang mâu thuẫn. Kiểm tra thủ công, không gửi thêm yêu cầu.', { ...data, membershipStatus: 'UNKNOWN' }) };
    }
    return { result: { ok: true, data: { ...data, membershipStatus: 'PENDING', ...(beforeClick ? { requestAlreadyPending: true } : {}) } } };
  }
  if (inspection.management) {
    return { result: { ok: true, data: { ...data, membershipStatus: 'JOINED', groupRole: 'ADMIN_OR_MODERATOR', ...(beforeClick ? { alreadyJoined: true } : {}) } } };
  }
  if (inspection.unavailable) {
    return { result: manual('Nhóm không khả dụng, đã tạm dừng/lưu trữ hoặc không cho phép tham gia.', { ...data, membershipStatus: 'UNKNOWN', groupUnavailable: true }) };
  }
  if (beforeClick && inspection.joinButtonCount > 1) {
    return { result: manual('Có nhiều nút tham gia khác nhau; không xác định được thao tác đúng.', { ...data, membershipStatus: 'UNKNOWN' }) };
  }
  if (beforeClick && inspection.hasEnabledJoinButton) {
    return { button: page.locator('[data-socio-join-btn="1"]').first() };
  }
  return {};
}

async function joinStateViaLocators(page: Page, expected: string, data: Record<string, unknown>, beforeClick: boolean): Promise<{ result?: ActionResult; button?: Locator }> {
  const blocked = await guard(page);
  if (blocked) return { result: blocked };
  if (!isGroupPage(page, expected)) return { result: manual('Facebook chuyển sang trang khác; không gửi yêu cầu.', { ...data, membershipStatus: 'UNKNOWN' }) };
  await dismissWelcome(page);
  const main = page.getByRole('main').first();
  if (!(await main.isVisible())) return { result: manual('Không xác định được nội dung nhóm đích; đã dừng', { groupUrl: data.groupUrl }) };
  const dialog = page.getByRole('dialog').filter({ visible: true }).first();
  const questions = main.getByText(QUESTION_PROMPT).and(page.locator(GROUP_CONTENT)).filter({ visible: true }).first();
  if (await dialog.isVisible() || await questions.isVisible()) return { result: manual(
    await questions.isVisible() || await dialog.filter({ hasText: QUESTIONS }).isVisible()
      ? 'Nhóm yêu cầu trả lời câu hỏi hoặc xác nhận quy tắc. Hãy thao tác thủ công.' : 'Có hộp thoại cần thao tác thủ công; chưa xác nhận tham gia.',
    { ...data, membershipStatus: 'REQUIRES_ACTION' }) };
  const joined = await groupButtons(page, JOINED).count() > 0;
  const limited = await main.getByText(/You have limited membership|Bạn (?:có|đang có) tư cách thành viên hạn chế/i).and(page.locator(GROUP_CONTENT)).filter({ visible: true }).first().isVisible();
  const pending = await groupButtons(page, PENDING).count() > 0
    || await main.getByText(PENDING_NOTICE).and(page.locator(GROUP_CONTENT)).filter({ visible: true }).first().isVisible();
  if ((joined || limited) && pending) return { result: manual('Trạng thái tham gia và chờ duyệt đang mâu thuẫn. Kiểm tra thủ công, không gửi thêm yêu cầu.', { ...data, membershipStatus: 'UNKNOWN' }) };
  if (joined) return { result: { ok: true, data: { ...data, membershipStatus: 'JOINED', ...(beforeClick ? { alreadyJoined: true } : {}) } } };
  if (limited) return { result: { ok: true, data: { ...data, membershipStatus: 'JOINED', limitedMembership: true, ...(beforeClick ? { alreadyJoined: true } : {}) } } };
  if (pending) {
    const management = await hasGroupManagementTools(page, expected);
    if (management) return { result: manual('Trạng thái tham gia và chờ duyệt đang mâu thuẫn. Kiểm tra thủ công, không gửi thêm yêu cầu.', { ...data, membershipStatus: 'UNKNOWN' }) };
    return { result: { ok: true, data: { ...data, membershipStatus: 'PENDING', ...(beforeClick ? { requestAlreadyPending: true } : {}) } } };
  }
  const management = await hasGroupManagementTools(page, expected);
  if (management) return { result: { ok: true, data: { ...data, membershipStatus: 'JOINED', groupRole: 'ADMIN_OR_MODERATOR', ...(beforeClick ? { alreadyJoined: true } : {}) } } };
  if (await main.getByText(UNAVAILABLE).and(page.locator(GROUP_CONTENT)).filter({ visible: true }).first().isVisible()) {
    return { result: manual('Nhóm không khả dụng, đã tạm dừng/lưu trữ hoặc không cho phép tham gia.', { ...data, membershipStatus: 'UNKNOWN', groupUnavailable: true }) };
  }
  const buttons = groupButtons(page, JOIN);
  if (beforeClick && await buttons.count() > 1) return { result: manual('Có nhiều nút tham gia khác nhau; không xác định được thao tác đúng.', { ...data, membershipStatus: 'UNKNOWN' }) };
  if (beforeClick && await buttons.count() === 1 && await buttons.first().isEnabled()) return { button: buttons.first() };
  return {};
}

async function openGroupsPage(page: Page, url: string, mainTimeoutMs = 30_000, fastGroupReady = false): Promise<ActionResult | undefined> {
  // Keep navigation's hard timeout independent from the shorter content
  // readiness window below; a slow proxy must not abort the document before
  // the group's <main> has had a chance to hydrate.
  await gotoPlatformPage(page, url, undefined, {
    timeoutMs: 45_000,
    ...(fastGroupReady ? { acceptInteractiveAfterMs: 4_000, settleMinMs: 350, settleMaxMs: 800 } : {}),
  });
  if (fastGroupReady) {
    if (typeof (page as { evaluate?: unknown }).evaluate === 'function') {
      await page.locator('[role="main"]:visible, main:visible, input[name="email"]:visible, iframe[src*="captcha"], input[name="captcha_response"]')
        .first()
        .waitFor({ state: 'visible', timeout: mainTimeoutMs })
        .catch(() => undefined);
    } else {
      await page.getByRole('main').first().waitFor({ state: 'visible', timeout: mainTimeoutMs }).catch(() => undefined);
    }
    return undefined;
  }
  const blocked = await guard(page);
  if (blocked) return blocked;
  // A welcome overlay hides the group's main from the accessibility tree.
  // Only dismiss the welcome UI; never accept rules, questions or challenges.
  await dismissWelcome(page);
  // DOMContentLoaded is not proof that Facebook's dynamically-rendered controls
  // are ready. In particular a slow proxy may leave an empty shell for a while.
  const main = page.getByRole('main').first();
  await main.waitFor({ state: 'visible', timeout: mainTimeoutMs }).catch(() => undefined);
  // Authentication/challenge state can change while the group is loading.
  return guard(page);
}

async function dismissWelcome(page: Page): Promise<void> {
  const welcome = page.getByRole('dialog').filter({ hasText: /welcome to|chào mừng.*(?:nhóm|đến)|group by/i }).filter({ visible: true }).first();
  if (await welcome.isVisible()) {
    if (await welcome.filter({ hasText: QUESTIONS }).isVisible()) return;
    const close = welcome.getByRole('button', { name: /^(Close|Đóng)$/i }).first();
    if (await close.isVisible() && await close.isEnabled()) await close.click({ timeout: 5000 });
  }
}

async function guard(page: Page): Promise<ActionResult | undefined> {
  const url = new URL(page.url());
  if (!['facebook.com', 'www.facebook.com', 'm.facebook.com'].includes(url.hostname)) return manual('Facebook điều hướng ra ngoài nền tảng; đã dừng');
  if (/checkpoint|challenge|captcha/.test(url.pathname) || await page.locator('iframe[src*="captcha"],input[name="captcha_response"]').count() > 0) {
    return manual('Facebook yêu cầu xác minh/CAPTCHA. Hãy thao tác thủ công.', { accountChallenged: true });
  }
  const cookies = await page.context().cookies('https://www.facebook.com/');
  if (url.pathname.includes('/login') || !cookies.some((cookie) => cookie.name === 'c_user' && cookie.value)
    || await page.locator('input[name="email"]').filter({ visible: true }).count() > 0 && await page.locator('input[name="pass"]').filter({ visible: true }).count() > 0) throw new LoginRequiredError();
  if (typeof (page as { evaluate?: unknown }).evaluate === 'function') {
    const tempBlocked = await page.evaluate(() => {
      const pattern = /You.re temporarily blocked|Bạn tạm thời bị chặn|We limit how often|Chúng tôi hạn chế tần suất/i;
      const visible = (el: Element): boolean => !(el as HTMLElement).hidden && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
      const parts: string[] = [];
      const walk = (node: Node): void => {
        if (node.nodeType === 3) {
          if (node.textContent) parts.push(node.textContent);
          return;
        }
        if (node.nodeType !== 1) return;
        const el = node as Element;
        if (el.matches('article, [role="article"], script, style, noscript') || !visible(el)) return;
        for (let child = el.firstChild; child; child = child.nextSibling) walk(child);
      };
      if (document.body) walk(document.body);
      return pattern.test(parts.join(' ').replace(/\s+/g, ' ').trim());
    }).catch(() => false);
    if (tempBlocked) {
      return manual('Facebook giới hạn account. Đã dừng, không thử vượt giới hạn.', { accountChallenged: true });
    }
  } else if (await page.getByText(/You.re temporarily blocked|Bạn tạm thời bị chặn|We limit how often|Chúng tôi hạn chế tần suất/i).and(page.locator(':not(article *, [role="article"] *)')).first().isVisible()) {
    return manual('Facebook giới hạn account. Đã dừng, không thử vượt giới hạn.', { accountChallenged: true });
  }
  return undefined;
}

function manual(reason: string, data: Record<string, unknown> = {}): ActionResult {
  return { ok: false, data: { ...data, requiresAction: true, reason } };
}

function buildMultiGroupResultData(
  primaryUrl: string,
  outcomes: FacebookPostGroupOutcome[],
  crossPostSupported: boolean,
  sideEffectStarted: boolean,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const posted = outcomes.filter(item => item.publicationStatus === 'PUBLISHED' || item.publicationStatus === 'PENDING_APPROVAL');
  const crossPostedCount = posted.filter(item => item.crossPosted).length;
  const primaryOutcome = outcomes.find(item => item.groupUrl === primaryUrl) ?? outcomes[0];
  const anyPending = posted.some(item => item.publicationStatus === 'PENDING_APPROVAL');
  const anyPublished = posted.some(item => item.publicationStatus === 'PUBLISHED');
  const allSucceeded = outcomes.every(item => ['PUBLISHED', 'PENDING_APPROVAL', 'SKIPPED_DUPLICATE'].includes(item.publicationStatus));
  const aggregateStatus = primaryOutcome && ['PUBLISHED', 'PENDING_APPROVAL', 'UNKNOWN', 'SKIPPED_DUPLICATE'].includes(primaryOutcome.publicationStatus)
    ? primaryOutcome.publicationStatus
    : allSucceeded
      ? (anyPending && !anyPublished ? 'PENDING_APPROVAL' : 'PUBLISHED')
      : outcomes.some(item => item.publicationStatus === 'UNKNOWN') ? 'UNKNOWN' : 'FAILED';
  return {
    groupUrl: primaryUrl,
    publicationStatus: aggregateStatus,
    crossPostSupported,
    crossPostedCount,
    groupsRequested: outcomes.length,
    groupsPosted: posted.length,
    groups: outcomes,
    sideEffectStarted,
    ...extra,
  };
}

async function selectAdditionalGroupsInComposer(
  page: Page,
  composerDialog: Locator,
  textbox: Locator,
  addGroupsTrigger: Locator,
  candidates: FacebookPostGroupTarget[],
  expectedText: string,
  controlTimeoutMs: number,
): Promise<{ supported: boolean; selected: FacebookPostGroupTarget[]; resetComposerRequired?: boolean }> {
  await addGroupsTrigger.click({ timeout: 10_000 }).catch(() => undefined);
  const searchWaitMs = Math.min(3_000, controlTimeoutMs);
  const combobox = page.getByRole('combobox', { name: ADD_GROUPS_SEARCH }).filter({ visible: true }).first();
  const fallbackSearch = page.getByRole('dialog').locator('input[type="search"]').filter({ visible: true }).first();
  await Promise.race([
    combobox.waitFor({ state: 'visible', timeout: searchWaitMs }).catch(() => undefined),
    fallbackSearch.waitFor({ state: 'visible', timeout: searchWaitMs }).catch(() => undefined),
  ]);
  const searchInput = (await combobox.isVisible().catch(() => false)) ? combobox : fallbackSearch;
  if (!(await searchInput.isVisible().catch(() => false))) {
    const back = page.getByRole('dialog').getByRole('button', { name: ADD_GROUPS_BACK }).filter({ visible: true }).first();
    if (await back.isVisible().catch(() => false)) {
      await back.click({ timeout: 3_000 }).catch(() => undefined);
    }
    return { supported: false, selected: [] };
  }

  const pickerDialog = page.locator('[role="dialog"]').filter({ visible: true, has: searchInput }).last();
  const selected: FacebookPostGroupTarget[] = [];

  for (const candidate of candidates) {
    if (selected.length >= MAX_FACEBOOK_CROSS_POST_ADDITIONAL_GROUPS) break;
    const rawName = candidate.groupName?.trim();
    if (!rawName) continue;
    const targetNorm = normalizeGroupName(rawName);
    await searchInput.fill(rawName);

    const matchTimeoutMs = Math.min(1_200, controlTimeoutMs);
    const matchUntil = Date.now() + matchTimeoutMs;
    let matchedState: { kind: 'FOUND'; alreadyChecked: boolean; disabled: boolean } | { kind: 'NONE' | 'AMBIGUOUS' } = { kind: 'NONE' };

    do {
      matchedState = await pickerDialog.evaluate((root, targetNormalized) => {
        const isVisible = (el: Element): boolean => !(el as HTMLElement).hidden && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
        for (const old of root.querySelectorAll('[data-socio-add-group-row]')) {
          old.removeAttribute('data-socio-add-group-row');
        }
        const checkboxes = [...root.querySelectorAll('input[type="checkbox"], [role="checkbox"]')].filter(isVisible);
        const exactRows: Array<{ row: Element; checked: boolean; disabled: boolean }> = [];
        const seenRows = new Set<Element>();
        for (const cb of checkboxes) {
          const row = cb.closest('[role="button"]') ?? cb.closest('label, li') ?? cb.parentElement;
          if (!row || row === root || !root.contains(row) || seenRows.has(row)) continue;
          seenRows.add(row);
          const rawLines = ((row as HTMLElement).innerText ?? row.textContent ?? '')
            .split(/\r?\n+/)
            .map(line => line.replace(/\s+/g, ' ').trim())
            .filter(Boolean);
          const groupTitle = rawLines[0] ?? '';
          if (groupTitle.toLocaleLowerCase() !== targetNormalized) continue;
          const disabled = (cb as HTMLInputElement).disabled
            || cb.getAttribute('aria-disabled') === 'true'
            || row.getAttribute('aria-disabled') === 'true'
            || row.getAttribute('tabindex') === '-1';
          const checked = Boolean((cb as HTMLInputElement).checked) || cb.getAttribute('aria-checked') === 'true';
          exactRows.push({ row, checked, disabled });
        }
        if (exactRows.length === 0) return { kind: 'NONE' as const };
        if (exactRows.length > 1) return { kind: 'AMBIGUOUS' as const };
        const match = exactRows[0]!;
        if (!match.disabled && !match.checked) {
          match.row.setAttribute('data-socio-add-group-row', '1');
        }
        return { kind: 'FOUND' as const, alreadyChecked: match.checked, disabled: match.disabled };
      }, targetNorm).catch(() => ({ kind: 'NONE' as const }));

      if (matchedState.kind === 'FOUND' || matchedState.kind === 'AMBIGUOUS') break;
      await page.waitForTimeout(80);
    } while (Date.now() < matchUntil);

    if (matchedState.kind !== 'FOUND' || matchedState.disabled) continue;
    if (matchedState.alreadyChecked) {
      selected.push(candidate);
      continue;
    }

    const rowLocator = pickerDialog.locator('[data-socio-add-group-row="1"]').first();
    if (!(await rowLocator.isVisible().catch(() => false))) continue;
    await rowLocator.click({ timeout: 5_000 }).catch(() => undefined);

    const checkUntil = Date.now() + Math.min(1_200, controlTimeoutMs);
    let confirmedChecked = false;
    while (Date.now() < checkUntil) {
      confirmedChecked = await pickerDialog.evaluate((root, targetNormalized) => {
        const isVisible = (el: Element): boolean => !(el as HTMLElement).hidden && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
        for (const cb of root.querySelectorAll('input[type="checkbox"], [role="checkbox"]')) {
          if (!isVisible(cb)) continue;
          const row = cb.closest('[role="button"]') ?? cb.closest('label, li') ?? cb.parentElement;
          if (!row || row === root || !root.contains(row)) continue;
          const title = (((row as HTMLElement).innerText ?? row.textContent ?? '').split(/\r?\n+/).map(l => l.replace(/\s+/g, ' ').trim()).find(Boolean) ?? '').toLocaleLowerCase();
          if (title !== targetNormalized) continue;
          return Boolean((cb as HTMLInputElement).checked) || cb.getAttribute('aria-checked') === 'true';
        }
        return false;
      }, targetNorm).catch(() => false);
      if (confirmedChecked) break;
      await page.waitForTimeout(60);
    }
    if (confirmedChecked) selected.push(candidate);
  }

  const finishButton = selected.length > 0
    ? pickerDialog.getByRole('button', { name: ADD_GROUPS_DONE }).filter({ visible: true }).first()
    : pickerDialog.getByRole('button', { name: ADD_GROUPS_BACK }).filter({ visible: true }).first();
  if (await finishButton.isVisible().catch(() => false)) {
    await finishButton.click({ timeout: 5_000 }).catch(() => undefined);
  } else {
    const fallbackBack = pickerDialog.getByRole('button', { name: ADD_GROUPS_BACK }).filter({ visible: true }).first();
    await fallbackBack.click({ timeout: 5_000 }).catch(() => undefined);
  }

  await textbox.waitFor({ state: 'visible', timeout: Math.min(5_000, controlTimeoutMs) }).catch(() => undefined);
  if (!(await textbox.isVisible().catch(() => false)) || normalizeText(await textbox.innerText().catch(() => '')) !== normalizeText(expectedText)) {
    return { supported: true, selected: [], resetComposerRequired: true };
  }
  if (selected.length > 0) {
    const pillText = (await composerDialog.getByRole('button', { name: ADD_GROUPS_TRIGGER }).filter({ visible: true }).first().innerText().catch(() => '')).trim();
    const match = ADD_GROUPS_COUNT.exec(pillText);
    if (pillText && (!match || Number(match[1]) === 0)) {
      return { supported: true, selected: [] };
    }
  }
  return { supported: true, selected };
}

async function closeComposerCleanly(page: Page, dialog: Locator, controlTimeoutMs: number): Promise<void> {
  const close = dialog.getByRole('button', { name: COMPOSER_CLOSE }).filter({ visible: true }).first();
  if (await close.isVisible().catch(() => false)) {
    await close.click({ timeout: 5_000 }).catch(() => undefined);
  } else {
    await page.keyboard.press('Escape').catch(() => undefined);
  }
  const discard = page.getByRole('dialog').getByRole('button', { name: DISCARD_POST }).filter({ visible: true }).first();
  if (await discard.isVisible().catch(() => false)) {
    await discard.click({ timeout: 3_000 }).catch(() => undefined);
  }
  await dialog.waitFor({ state: 'hidden', timeout: Math.min(5_000, controlTimeoutMs) }).catch(() => undefined);
}

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return;
  }
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Tác vụ đã bị hủy'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
