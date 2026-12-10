import { normalizeFacebookGroupUrl, normalizeFacebookPostUrl, normalizeFacebookProfileUrl, type ActionResult, type PlatformAction } from '@socio/contracts';
import {
  LoginRequiredError,
  gotoPlatformPage,
  type PlatformAdapter,
  type PlatformSession,
  UnsupportedPlatformActionError,
} from '@socio/platform-core';
import { FacebookGroupsAutomation, type FacebookPostGroupOutcome, type FacebookPostGroupTarget } from './facebook-groups';
import { FacebookMessagesAutomation } from './facebook-messages';
import { FacebookCommentsAutomation } from './facebook-comments';

const FACEBOOK_HOME = 'https://www.facebook.com/';

export class FacebookAdapter implements PlatformAdapter {
  readonly platform = 'FACEBOOK' as const;

  async execute(
    action: PlatformAction,
    session: PlatformSession,
  ): Promise<ActionResult> {
    if (action.platform !== this.platform) {
      throw new UnsupportedPlatformActionError(action.platform, action.action);
    }

    switch (action.action) {
      case 'HEALTH_CHECK':
        return this.healthCheck(session);
      case 'GET_PROFILE':
        return this.getProfile(session);
      case 'PUBLISH_POST':
        throw new UnsupportedPlatformActionError(this.platform, action.action);
      case 'SYNC_FACEBOOK_GROUPS':
        return new FacebookGroupsAutomation().sync(session);
      case 'JOIN_FACEBOOK_GROUP':
        return executeFacebookOnce(session, 'JOIN', normalizeFacebookGroupUrl(action.payload.groupUrl),
          () => new FacebookGroupsAutomation().join(session, action.payload.groupUrl),
          { groupUrl: normalizeFacebookGroupUrl(action.payload.groupUrl), membershipStatus: 'SKIPPED_DUPLICATE' });
      case 'POST_FACEBOOK_GROUP': {
        const additionalGroups = action.payload.additionalGroups ?? [];
        if (!additionalGroups.length) {
          return executeFacebookOnce(session, 'POST', facebookPostTargetKey(action.payload.groupUrl, action.payload.text),
            () => new FacebookGroupsAutomation().post(session, action.payload.groupUrl, action.payload.text, action.payload.mediaAssetIds, {
              groupName: action.payload.groupName,
            }),
            { groupUrl: normalizeFacebookGroupUrl(action.payload.groupUrl), publicationStatus: 'SKIPPED_DUPLICATE' });
        }
        return executeFacebookMultiGroupPost(session, action.payload);
      }
      case 'MESSAGE_FACEBOOK_RECIPIENT':
        return action.payload.profileUrl
          ? executeFacebookOnce(session, 'MESSAGE', normalizeFacebookProfileUrl(action.payload.profileUrl),
            () => new FacebookMessagesAutomation().message(session, action.payload.profileUrl!, action.payload.text, action.payload.mediaAssetIds)
              .then(result => ({ ...result, data: { ...result.data, groupUrl: action.payload.groupUrl, profileUrl: action.payload.profileUrl, displayName: action.payload.displayName } })),
            { groupUrl: action.payload.groupUrl, profileUrl: normalizeFacebookProfileUrl(action.payload.profileUrl), displayName: action.payload.displayName, messageStatus: 'SKIPPED_DUPLICATE' })
          : new FacebookMessagesAutomation().messageRandomGroupMember(session, action.payload.groupUrl, action.payload.text, action.payload.mediaAssetIds, action.payload.excludeProfileUrls);
      case 'MESSAGE_FACEBOOK_REACTOR':
        return new FacebookMessagesAutomation().messageRandomPostReactor(session, action.payload.postUrl, action.payload.text, action.payload.mediaAssetIds, action.payload.excludeProfileUrls, action.payload.recipientSource);
      case 'SCAN_FACEBOOK_POST_COMMENTS':
        return new FacebookCommentsAutomation().scanPostComments(session, action.payload.postUrl);
      case 'REPLY_FACEBOOK_POST_COMMENTS':
        return executeFacebookOnce(session, 'REPLY', normalizeFacebookPostUrl(action.payload.postUrl),
          () => new FacebookCommentsAutomation().replyPostComments(session, action.payload.postUrl, action.payload.text, action.payload.maxReplies, action.payload.mediaAssetIds, action.payload),
          { postUrl: normalizeFacebookPostUrl(action.payload.postUrl), repliesRequested: action.payload.maxReplies, repliesSent: 0, replyStatus: 'SKIPPED_DUPLICATE' });
      case 'COMMENT_FACEBOOK_GROUP_POSTS':
        return new FacebookCommentsAutomation().commentGroupPosts(session, action.payload.groupUrl, action.payload.text, action.payload.mediaAssetIds, {
          daysRecent: action.payload.daysRecent,
          minReactions: action.payload.minReactions,
          maxReactions: action.payload.maxReactions,
          minComments: action.payload.minComments,
          maxComments: action.payload.maxComments,
          maxPosts: action.payload.maxPosts,
        }, action.payload);
    }
  }

  private async healthCheck(session: PlatformSession): Promise<ActionResult> {
    await gotoPlatformPage(session.page, session.platformHomeUrl ?? FACEBOOK_HOME);

    const loginRequired = await this.isLoginRequired(session);
    return {
      ok: !loginRequired,
      data: {
        loginRequired,
        url: session.page.url(),
        title: await session.page.title(),
      },
    };
  }

  private async getProfile(session: PlatformSession): Promise<ActionResult> {
    const health = await this.healthCheck(session);
    if (health.data?.loginRequired === true) throw new LoginRequiredError();

    return {
      ok: true,
      data: {
        url: session.page.url(),
        title: await session.page.title(),
      },
    };
  }

  private async isLoginRequired(session: PlatformSession): Promise<boolean> {
    const url = session.page.url();
    if (url.includes('/login') || url.includes('/checkpoint')) return true;

    const emailInputs = await session.page.locator('input[name="email"]').count();
    const passwordInputs = await session.page.locator('input[name="pass"]').count();
    return emailInputs > 0 && passwordInputs > 0;
  }
}

function facebookPostTargetKey(groupUrl: string, text: string): string {
  return `${normalizeFacebookGroupUrl(groupUrl)}|${text.replace(/\s+/g, ' ').trim()}`;
}

async function executeFacebookOnce(
  session: PlatformSession,
  action: 'JOIN' | 'POST' | 'REPLY' | 'MESSAGE',
  targetKey: string,
  execute: () => Promise<ActionResult>,
  duplicateData: Record<string, unknown>,
): Promise<ActionResult> {
  if (await session.reserveFacebookTarget?.({ action, targetKey }) === false) {
    return { ok: true, data: { ...duplicateData, deduplicated: true, actionStatus: 'SKIPPED' } };
  }
  try {
    const result = await execute();
    if (result.ok) await session.completeFacebookTarget?.({ action, targetKey });
    else if (!facebookResultMayHaveSideEffect(result)) await session.releaseFacebookTarget?.({ action, targetKey });
    return result;
  } catch (error) {
    // A thrown error can occur after the worker's durable before-action
    // marker. Keep the reservation so a later campaign cannot send twice.
    throw error;
  }
}

function facebookResultMayHaveSideEffect(result: ActionResult): boolean {
  return result.data?.sideEffectStarted === true
    || result.data?.publicationStatus === 'UNKNOWN'
    || result.data?.replyStatus === 'UNKNOWN'
    || (typeof result.data?.repliesSent === 'number' && result.data.repliesSent > 0);
}

async function executeFacebookMultiGroupPost(
  session: PlatformSession,
  payload: {
    groupUrl: string;
    groupName?: string;
    additionalGroups?: Array<{ groupUrl: string; groupName?: string }>;
    text: string;
    mediaAssetIds: string[];
    intervalSeconds?: number;
    intervalMinSeconds?: number;
    intervalMaxSeconds?: number;
  },
): Promise<ActionResult> {
  const seen = new Set<string>();
  const allTargets: FacebookPostGroupTarget[] = [];
  for (const candidate of [{ groupUrl: payload.groupUrl, groupName: payload.groupName }, ...(payload.additionalGroups ?? [])]) {
    const normalizedUrl = normalizeFacebookGroupUrl(candidate.groupUrl);
    if (seen.has(normalizedUrl)) continue;
    seen.add(normalizedUrl);
    const groupName = candidate.groupName?.trim();
    allTargets.push({ groupUrl: normalizedUrl, ...(groupName ? { groupName } : {}) });
  }

  const skippedByUrl = new Map<string, FacebookPostGroupOutcome>();
  const reservedTargets: Array<FacebookPostGroupTarget & { targetKey: string }> = [];
  for (const target of allTargets) {
    const targetKey = facebookPostTargetKey(target.groupUrl, payload.text);
    if (await session.reserveFacebookTarget?.({ action: 'POST', targetKey }) === false) {
      skippedByUrl.set(target.groupUrl, {
        ...target,
        publicationStatus: 'SKIPPED_DUPLICATE',
        sideEffectStarted: false,
      });
    } else {
      reservedTargets.push({ ...target, targetKey });
    }
  }

  if (!reservedTargets.length) {
    const skippedOutcomes = allTargets.map(target => skippedByUrl.get(target.groupUrl)!);
    return {
      ok: true,
      data: {
        groupUrl: allTargets[0]!.groupUrl,
        publicationStatus: 'SKIPPED_DUPLICATE',
        deduplicated: true,
        actionStatus: 'SKIPPED',
        groupsRequested: allTargets.length,
        groupsPosted: 0,
        crossPostedCount: 0,
        groups: skippedOutcomes,
      },
    };
  }

  const activePrimary = reservedTargets[0]!;
  const activeAdditional = reservedTargets.slice(1).map(({ groupUrl, groupName }) => ({
    groupUrl,
    ...(groupName ? { groupName } : {}),
  }));
  const result = await new FacebookGroupsAutomation().post(
    session,
    activePrimary.groupUrl,
    payload.text,
    payload.mediaAssetIds,
    {
      groupName: activePrimary.groupName,
      additionalGroups: activeAdditional,
      intervalSeconds: payload.intervalSeconds,
      intervalMinSeconds: payload.intervalMinSeconds,
      intervalMaxSeconds: payload.intervalMaxSeconds,
    },
  );

  const rawOutcomes = Array.isArray(result.data?.groups)
    ? (result.data.groups as FacebookPostGroupOutcome[])
    : [{
      ...activePrimary,
      publicationStatus: (typeof result.data?.publicationStatus === 'string'
        ? result.data.publicationStatus
        : result.ok ? 'PUBLISHED' : 'FAILED') as FacebookPostGroupOutcome['publicationStatus'],
      postUrl: typeof result.data?.postUrl === 'string' ? result.data.postUrl : undefined,
      crossPosted: false,
      sideEffectStarted: result.data?.sideEffectStarted === true || result.ok,
      ...(typeof result.data?.reason === 'string' ? { reason: result.data.reason } : {}),
    }];

  const executedByUrl = new Map<string, FacebookPostGroupOutcome>();
  for (const outcome of rawOutcomes) {
    executedByUrl.set(normalizeFacebookGroupUrl(outcome.groupUrl), outcome);
  }

  for (const reserved of reservedTargets) {
    const outcome = executedByUrl.get(reserved.groupUrl);
    if (outcome?.publicationStatus === 'PUBLISHED' || outcome?.publicationStatus === 'PENDING_APPROVAL') {
      await session.completeFacebookTarget?.({ action: 'POST', targetKey: reserved.targetKey });
    } else if (outcome ? outcome.sideEffectStarted !== true && outcome.publicationStatus !== 'UNKNOWN' : !facebookResultMayHaveSideEffect(result)) {
      await session.releaseFacebookTarget?.({ action: 'POST', targetKey: reserved.targetKey });
    }
  }

  const mergedOutcomes = allTargets.map(target => skippedByUrl.get(target.groupUrl) ?? executedByUrl.get(target.groupUrl) ?? {
    ...target,
    publicationStatus: 'FAILED' as const,
    sideEffectStarted: false,
  });

  return {
    ...result,
    data: {
      ...(result.data ?? {}),
      groupsRequested: allTargets.length,
      groups: mergedOutcomes,
    },
  };
}
