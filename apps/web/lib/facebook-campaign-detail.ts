export type DetailStatusFilter = 'ALL' | 'SUCCEEDED' | 'ISSUES' | 'ACTIVE';

export interface MultiGroupPostOutcomeLike {
  groupUrl?: string;
  groupName?: string;
  publicationStatus?: string;
  postUrl?: string | null;
  crossPosted?: boolean;
  reason?: string;
}

export interface FailureScreenshotMeta {
  artifactId: string;
  shared?: boolean;
  errorKey?: string;
  sourceTaskId?: string;
  sourceTarget?: string;
  capturedAt?: string;
}

export interface CampaignJobResultLike {
  sideEffectStarted?: boolean;
  publicationStatus?: string;
  membershipStatus?: string;
  messageStatus?: string;
  commentStatus?: string;
  replyStatus?: string;
  postsFound?: number;
  postsCommented?: number;
  posts?: Array<{ postUrl?: string; commentStatus?: string; postStatus?: string; reason?: string }>;
  commentsScanned?: number;
  phoneCount?: number;
  phoneNumbers?: string[];
  repliesRequested?: number;
  repliesSent?: number;
  commentsAvailable?: number;
  postUrl?: string;
  groupUrl?: string;
  profileUrl?: string;
  displayName?: string;
  groupCount?: number;
  expectedGroupCount?: number;
  complete?: boolean;
  syncSource?: string;
  accountChallenged?: boolean;
  loginRequired?: boolean;
  failureScreenshot?: FailureScreenshotMeta;
  groupsRequested?: number;
  groupsPosted?: number;
  crossPostedCount?: number;
  crossPostSupported?: boolean;
  groups?: MultiGroupPostOutcomeLike[];
}

export interface CampaignJobLike {
  status: string;
  attemptCount?: number;
  lastError?: string;
  runs: Array<{ result?: CampaignJobResultLike }>;
}

export interface LatestJobOutcome<TResult extends CampaignJobResultLike = CampaignJobResultLike> {
  status: string;
  displayTag: string;
  result: TResult | undefined;
  error: string | undefined;
}

const PENDING_FRESH_ATTEMPT_STATUSES = new Set(['DRAFT', 'SCHEDULED', 'QUEUED', 'PAUSED']);
const ISSUE_STATUSES = new Set(['FAILED', 'REQUIRES_ACTION']);
const ACTIVE_STATUSES = new Set(['DRAFT', 'SCHEDULED', 'QUEUED', 'RUNNING', 'PAUSED']);

export function getLatestJobOutcome<TResult extends CampaignJobResultLike>(
  job: Pick<CampaignJobLike, 'status' | 'attemptCount' | 'lastError'> & { runs: Array<{ result?: TResult }> },
): LatestJobOutcome<TResult> {
  if (PENDING_FRESH_ATTEMPT_STATUSES.has(job.status) && (job.attemptCount ?? 0) === 0) {
    return {
      status: job.status,
      displayTag: job.status,
      result: undefined,
      error: undefined,
    };
  }

  const latestResult = job.runs[0]?.result;
  let displayTag = job.status;
  if (job.status === 'SUCCEEDED') {
    displayTag =
      latestResult?.membershipStatus
      ?? latestResult?.publicationStatus
      ?? latestResult?.messageStatus
      ?? latestResult?.commentStatus
      ?? latestResult?.replyStatus
      ?? 'SUCCEEDED';
  } else if (isPartialSyncResult(job.status, latestResult)) {
    displayTag = 'PARTIAL_SYNC';
  }

  return {
    status: job.status,
    displayTag,
    result: latestResult,
    error: job.status === 'SUCCEEDED' ? undefined : job.lastError,
  };
}

function isPartialSyncResult(status: string, result?: CampaignJobResultLike): boolean {
  if (status !== 'REQUIRES_ACTION' || !result) return false;
  const isSyncResult = result.syncSource === 'JOINED_GROUPS_PAGE' || typeof result.groupCount === 'number';
  return isSyncResult
    && result.complete === false
    && typeof result.groupCount === 'number'
    && result.groupCount > 0
    && result.accountChallenged !== true
    && result.loginRequired !== true;
}

export function isPartialSyncJob(
  job: Pick<CampaignJobLike, 'status' | 'attemptCount' | 'lastError' | 'runs'>,
): boolean {
  if (PENDING_FRESH_ATTEMPT_STATUSES.has(job.status) && (job.attemptCount ?? 0) === 0) return false;
  return isPartialSyncResult(job.status, job.runs[0]?.result);
}

export function isMultiGroupPostResult(result?: CampaignJobResultLike): boolean {
  if (!result || result.syncSource === 'JOINED_GROUPS_PAGE' || typeof result.groupCount === 'number') {
    return false;
  }
  return typeof result.groupsRequested === 'number'
    || typeof result.groupsPosted === 'number'
    || Boolean(result.groups?.some(item => typeof item.publicationStatus === 'string'));
}

export function formatSyncCountLabel(result?: Pick<CampaignJobResultLike, 'groupCount' | 'expectedGroupCount'>): string | undefined {
  if (typeof result?.groupCount !== 'number') return undefined;
  if (typeof result.expectedGroupCount === 'number' && result.expectedGroupCount > 0) {
    return `${result.groupCount}/${result.expectedGroupCount}`;
  }
  return `${result.groupCount}`;
}

export interface CampaignTaskSummary {
  total: number;
  succeededCount: number;
  partialSyncCount: number;
  hardIssueCount: number;
  activeCount: number;
  syncedGroups: number;
  expectedGroups: number | undefined;
}

export function summarizeCampaignTasks(
  tasks: ReadonlyArray<Pick<CampaignJobLike, 'status' | 'attemptCount' | 'lastError' | 'runs'>>,
): CampaignTaskSummary {
  let succeededCount = 0;
  let partialSyncCount = 0;
  let hardIssueCount = 0;
  let activeCount = 0;
  let syncedGroups = 0;
  let expectedGroupsSum = 0;
  let hasExpectedGroups = false;

  for (const job of tasks) {
    if (job.status === 'SUCCEEDED') succeededCount += 1;
    else if (isPartialSyncJob(job)) partialSyncCount += 1;
    else if (matchesDetailStatusFilter(job.status, 'ISSUES')) hardIssueCount += 1;

    if (matchesDetailStatusFilter(job.status, 'ACTIVE')) activeCount += 1;

    const result = getLatestJobOutcome(job).result;
    if (typeof result?.groupCount === 'number') {
      syncedGroups += result.groupCount;
      if (typeof result.expectedGroupCount === 'number' && result.expectedGroupCount > 0) {
        hasExpectedGroups = true;
        expectedGroupsSum += result.expectedGroupCount;
      } else {
        expectedGroupsSum += result.groupCount;
      }
    }
  }

  return {
    total: tasks.length,
    succeededCount,
    partialSyncCount,
    hardIssueCount,
    activeCount,
    syncedGroups,
    expectedGroups: hasExpectedGroups ? expectedGroupsSum : undefined,
  };
}

export function matchesDetailStatusFilter(status: string, filter: DetailStatusFilter): boolean {
  if (filter === 'ALL') return true;
  if (filter === 'SUCCEEDED') return status === 'SUCCEEDED';
  if (filter === 'ISSUES') return ISSUE_STATUSES.has(status);
  return ACTIVE_STATUSES.has(status);
}

export function getTaskGroupUrls(
  job: Pick<CampaignJobLike, 'status' | 'attemptCount' | 'lastError' | 'runs'> & {
    payload?: { groupUrl?: string; additionalGroups?: Array<{ groupUrl?: string; groupName?: string }> };
  },
): string[] {
  const outcome = getLatestJobOutcome(job);
  const urls = new Set<string>();
  const primaryUrl = outcome.result?.groupUrl ?? job.payload?.groupUrl;
  if (primaryUrl) urls.add(primaryUrl);
  for (const extra of job.payload?.additionalGroups ?? []) {
    if (extra.groupUrl) urls.add(extra.groupUrl);
  }
  for (const item of outcome.result?.groups ?? []) {
    if (item.groupUrl) urls.add(item.groupUrl);
  }
  return [...urls];
}

export function collectCampaignPhoneNumbers(
  tasks: ReadonlyArray<Pick<CampaignJobLike, 'status' | 'attemptCount' | 'lastError' | 'runs'>>,
): string[] {
  const phones = new Set<string>();
  for (const job of tasks) {
    const outcome = getLatestJobOutcome(job);
    for (const phone of outcome.result?.phoneNumbers ?? []) {
      if (phone) phones.add(phone);
    }
  }
  return [...phones];
}

function facebookGroupSegment(rawUrl?: string | null): string | undefined {
  if (!rawUrl) return undefined;
  try {
    const match = /^\/groups\/([a-zA-Z0-9._-]+)(?:\/|$)/.exec(new URL(rawUrl).pathname);
    return match?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

export function extractFailureScreenshot(result: unknown): FailureScreenshotMeta | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const raw = (result as { failureScreenshot?: unknown }).failureScreenshot;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.artifactId !== 'string' || !record.artifactId.trim()) return undefined;
  return {
    artifactId: record.artifactId,
    ...(typeof record.shared === 'boolean' ? { shared: record.shared } : {}),
    ...(typeof record.errorKey === 'string' ? { errorKey: record.errorKey } : {}),
    ...(typeof record.sourceTaskId === 'string' ? { sourceTaskId: record.sourceTaskId } : {}),
    ...(typeof record.sourceTarget === 'string' ? { sourceTarget: record.sourceTarget } : {}),
    ...(typeof record.capturedAt === 'string' ? { capturedAt: record.capturedAt } : {}),
  };
}

export function getGroupPostLink(item: {
  groupUrl?: string;
  postUrl?: string | null;
  crossPosted?: boolean;
}): string | undefined {
  if (!item.postUrl) return undefined;
  const targetGroup = facebookGroupSegment(item.groupUrl);
  const postGroup = facebookGroupSegment(item.postUrl);
  if (targetGroup && postGroup && targetGroup !== postGroup) return undefined;
  if (item.crossPosted && (!targetGroup || postGroup !== targetGroup)) return undefined;
  return item.postUrl;
}
