import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import {
  platformActionSchema,
  normalizeFacebookGroupUrl,
  normalizeFacebookPostUrl,
  normalizeFacebookProfileUrl,
  requiresExternalApproval,
  type ActionResult,
  type ExecuteTaskWorkflowInput,
  type MaterializedScheduledTask,
  type MaterializeScheduledTaskInput,
} from '@socio/contracts';
import { isExternalBrowserEngine, withDeadline, type BrowserEngine, type BrowserRuntime, type ManagedBrowserSession, type RuntimeProxy } from '@socio/browser-runtime';
import { Prisma } from '@socio/database';
import { FacebookAdapter } from '@socio/facebook-adapter';
import {
  LoginRequiredError,
  PlatformAdapterRegistry,
  type PlatformAdapter,
  type BrowserPage,
  UnsupportedPlatformActionError,
} from '@socio/platform-core';
import {
  InstagramAdapter,
  TikTokAdapter,
  createTikTokFixtureSearchProvider,
  solveVisibleTikTokRotateCaptcha,
  TikTokSearchAutomationError,
  TikTokVerificationRequiredError,
  type TikTokRotateCaptchaSolver,
  XAdapter,
} from '@socio/web-platform-adapters';
import type { WorkerEnvironment } from '../config/environment';
import { PrismaService } from '../database/prisma.service';
import { ProfileLeaseService } from '../leases/profile-lease.service';
import { BROWSER_RUNTIME } from '../runtime/runtime.providers';
import { ProfileSnapshotsService } from '../storage/profile-snapshots.service';
import { TaskArtifactsService } from '../storage/task-artifacts.service';
import { WorkerRegistryService } from '../worker-registry/worker-registry.service';
import { SecretsService } from '../secrets/secrets.service';
import type { ObjectStorage } from '@socio/object-storage';
import { OBJECT_STORAGE } from '../storage/object-storage.providers';
import { loadTaskImages } from '../storage/task-images';
import { AntiCaptchaService } from '../captcha/anticaptcha.service';
import { initializePlatformSession, isPlatformAuthenticated, isPlatformChallenged, platformHomeUrl, platformSessionStateOrigins, profileExternalBindings, profileFingerprintSettings, profileLoginSettings, proxyLocaleEnvironment, refreshProxyLocaleEnvironment } from './platform-login';
import { installTikTokImAuthBridge } from './tiktok-im-auth-bridge';

const sharedTikTokSearchProfileId = 'search-tiktok-anonymous';

@Injectable()
export class BrowserTaskActivities {
  private readonly adapters: PlatformAdapterRegistry;
  private readonly tiktokCaptchaSolver?: TikTokRotateCaptchaSolver;
  private readonly logger = new Logger(BrowserTaskActivities.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leases: ProfileLeaseService,
    private readonly registry: WorkerRegistryService,
    private readonly snapshots: ProfileSnapshotsService,
    private readonly artifacts: TaskArtifactsService,
    private readonly secrets: SecretsService,
    private readonly config: ConfigService<WorkerEnvironment, true>,
    @Inject(BROWSER_RUNTIME) private readonly runtime: BrowserRuntime,
    @Inject(OBJECT_STORAGE) private readonly objects: ObjectStorage,
    @Optional() private readonly anticaptcha?: AntiCaptchaService,
  ) {
    const facebook = new FacebookAdapter();
    // A few lightweight unit fixtures construct this activity with a partial
    // dependency graph. Keep the production ConfigService path typed while
    // defaulting those fixtures to live mode.
    const configGet = (this.config as unknown as {
      get?: (key: string, options?: { infer?: boolean }) => unknown;
    }).get;
    const tiktokSearchMode = configGet?.call(this.config, 'tiktokSearchMode', { infer: true }) === 'fixture'
      ? 'fixture'
      : 'live';
    const tiktokSearchFixtureScenario = configGet?.call(this.config, 'tiktokSearchFixtureScenario', { infer: true });
    const anticaptchaTimeoutMs = configGet?.call(this.config, 'anticaptchaTimeoutMs', { infer: true });
    this.tiktokCaptchaSolver = this.anticaptcha?.enabled
      ? {
        solveRotate: (imageBase64s, timeoutMs) => this.anticaptcha!.solveTikTokRotate(imageBase64s, timeoutMs),
        // Keep the first TikTok challenge bounded even if an old deployment
        // still exports ANTICAPTCHA_TIMEOUT_MS=120000.
        timeoutMs: typeof anticaptchaTimeoutMs === 'number' ? Math.min(anticaptchaTimeoutMs, 30_000) : 30_000,
        report: (message) => this.logger.warn(`TikTok rotate CAPTCHA: ${message}`),
      }
      : undefined;
    this.adapters = new PlatformAdapterRegistry([
      facebook,
      new InstagramAdapter(),
      new XAdapter(),
      new TikTokAdapter({
        searchProvider: tiktokSearchMode === 'fixture'
          ? createTikTokFixtureSearchProvider(
            tiktokSearchFixtureScenario === 'empty' || tiktokSearchFixtureScenario === 'challenge'
              ? tiktokSearchFixtureScenario
              : 'success',
          )
          : undefined,
        captchaSolver: this.tiktokCaptchaSolver,
      }),
    ]);
  }

  async materializeScheduledTask(
    input: MaterializeScheduledTaskInput,
  ): Promise<MaterializedScheduledTask | null> {
    const schedule = await this.prisma.schedule.findUnique({
      where: { id: input.scheduleId },
      include: { account: true },
    });
    if (!schedule || !schedule.enabled) return null;

    const idempotencyKey = `schedule:${schedule.id}:${input.runKey}`.slice(0, 128);
    const publish = requiresExternalApproval(schedule.action);
    const task = await this.prisma.task.upsert({
      where: {
        organizationId_idempotencyKey: {
          organizationId: schedule.organizationId,
          idempotencyKey,
        },
      },
      create: {
        organizationId: schedule.organizationId,
        accountId: schedule.accountId,
        idempotencyKey,
        workflowId: input.runKey,
        platform: schedule.account.platform,
        action: schedule.action,
        payload: schedule.payload as Prisma.InputJsonValue,
        priority: schedule.priority,
        maxAttempts: publish ? 1 : schedule.maxAttempts,
        status: publish ? 'DRAFT' : 'QUEUED',
        approvalStatus: publish ? 'PENDING' : 'NOT_REQUIRED',
      },
      update: {},
    });
    return { taskId: task.id, dispatch: !publish };
  }

  async executeBrowserTask(
    input: ExecuteTaskWorkflowInput,
  ): Promise<ActionResult> {
    Context.current().heartbeat({ stage: 'loading_task' });
    const task = await this.prisma.task.findUnique({
      where: { id: input.taskId },
      include: {
        campaign: true,
        account: {
          include: {
            browserProfile: true,
            proxyBinding: { include: { proxy: true } },
          },
        },
        runs: {
          orderBy: { startedAt: 'desc' },
          take: 1,
          select: { status: true, result: true },
        },
      },
    });
    if (!task) throw ApplicationFailure.nonRetryable('Task not found', 'NOT_FOUND');
    const workflowId = input.workflowId ?? Context.current().info.workflowExecution?.workflowId;
    if (workflowId && task.workflowId !== workflowId) return { ok: false, data: { skipped: true, reason: 'stale_workflow' } };
    const profile = task.account.browserProfile;
    if (task.status === 'CANCELLED' || task.cancelledAt) return { ok: false, data: { cancelled: true } };
    if (task.status === 'SUCCEEDED') return { ok: true, data: { alreadyCompleted: true } };
    if (task.status === 'PAUSED' || task.pausedAt || task.status !== 'RUNNING' && (task.campaign?.pausedAt || task.campaign?.cancelledAt)) return { ok: false, data: { paused: true } };
    const externalAction = requiresExternalApproval(task.action);
    const previousTaskReport = extractTaskReport(task.runs?.[0]?.result);
    if (externalAction && task.approvalStatus !== 'APPROVED') {
      return { ok: false, data: { requiresAction: true, reason: 'External action has not been approved' } };
    }
    const latestRunResult = task.runs?.[0]?.result;
    const latestRunSideEffectStarted = latestRunResult && typeof latestRunResult === 'object' && !Array.isArray(latestRunResult)
      ? (latestRunResult as { sideEffectStarted?: unknown }).sideEffectStarted === true
      : undefined;
    // A timed-out TikTok run that durably recorded `sideEffectStarted:false`
    // never armed the send/click callback and is safe to retry. A RUNNING task
    // or a run without that durable marker remains uncertain and needs manual
    // verification to prevent duplicate messages/comments.
    const uncertainExternalRetry = externalAction && (
      task.status === 'RUNNING'
      || (task.attemptCount > 0 && latestRunSideEffectStarted !== false)
    );
    if (uncertainExternalRetry) {
      const markUncertain = async () => {
        const marked = await this.prisma.task.updateMany({ where: { id: task.id, ...(task.workflowId ? { workflowId: task.workflowId } : {}), status: { notIn: ['SUCCEEDED', 'CANCELLED'] } }, data: { status: 'REQUIRES_ACTION', lastError: 'Kết quả lần chạy trước chưa chắc chắn; kiểm tra Facebook trước khi gửi lại.' } });
        if (marked.count !== 1) return;
        await this.prisma.platformAccount.updateMany({ where: { id: task.accountId, status: 'RUNNING' }, data: { status: 'ERROR' } });
        if (profile) await this.prisma.browserProfile.updateMany({ where: { id: profile.id, status: 'LEASED' }, data: { status: 'AVAILABLE' } });
      };
      // Only release stale database state after acquiring the actual profile lease.
      if (profile) await this.leases.withLease(profile.id, markUncertain);
      else await markUncertain();
      return { ok: false, data: { requiresAction: true, reason: 'Uncertain previous attempt; automatic retry disabled' } };
    }
    if (!externalAction && Context.current().info.attempt > task.maxAttempts) {
      const message = `Tác vụ vượt quá giới hạn ${task.maxAttempts.toString()} lần thử.`;
      await this.prisma.task.updateMany({
        where: { id: task.id, status: { in: ['QUEUED', 'SCHEDULED', 'RUNNING'] } },
        data: { status: 'FAILED', lastError: message },
      });
      throw ApplicationFailure.nonRetryable(
        message,
        'MAX_ATTEMPTS_EXCEEDED',
      );
    }

    if (!profile) {
      throw ApplicationFailure.nonRetryable(
        'Account has no browser profile',
        'PROFILE_NOT_FOUND',
      );
    }

    const action = platformActionSchema.parse({
      platform: task.platform,
      accountId: task.accountId,
      action: task.action,
      payload: task.payload,
    });
    const adapter = this.adapters.get(action.platform);
    if (!adapter) {
      throw ApplicationFailure.nonRetryable(
        `No adapter registered for ${action.platform}`,
        'ADAPTER_NOT_FOUND',
      );
    }

    const tiktokSearchAction = action.action === 'SEARCH_TIKTOK_VIDEOS';
    // Search uses its own anonymous browser data, separate from the account's
    // logged-in profile, but that data is intentionally stable across tasks.
    // Lease the derived profile itself so two campaigns cannot open the same
    // persistent Chromium directory concurrently.
    const searchRuntimeProfileId = sharedTikTokSearchProfileId;
    const profileLeaseId = tiktokSearchAction ? searchRuntimeProfileId : profile.id;
    return this.leases.withLease(profileLeaseId, async () => {
    const current = await this.prisma.task.findUniqueOrThrow({ where: { id: task.id }, include: { campaign: true, account: { include: { proxyBinding: { include: { proxy: true } }, browserProfile: { include: { sessions: { where: { status: { in: ['STARTING', 'RUNNING', 'AUTHENTICATED', 'IDLE', 'CLOSING'] } }, take: 1 } } } } } } });
    if (workflowId && current.workflowId !== workflowId) return { ok: false, data: { skipped: true, reason: 'stale_workflow' } };
    if (current.status === 'CANCELLED' || current.cancelledAt) return { ok: false, data: { cancelled: true } };
    if (current.status === 'PAUSED' || current.pausedAt || current.campaign?.pausedAt || current.campaign?.cancelledAt) return { ok: false, data: { paused: true } };
    const facebookBrowserAction = ['SYNC_FACEBOOK_GROUPS', 'JOIN_FACEBOOK_GROUP', 'POST_FACEBOOK_GROUP', 'MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR', 'SCAN_FACEBOOK_POST_COMMENTS', 'REPLY_FACEBOOK_POST_COMMENTS', 'COMMENT_FACEBOOK_GROUP_POSTS'].includes(action.action);
    const tiktokBrowserAction = ['SEARCH_TIKTOK_VIDEOS', 'AUTO_COMMENT_TIKTOK_HOME', 'COMMENT_TIKTOK_VIDEOS', 'REPLY_TIKTOK_COMMENTS', 'LIKE_TIKTOK_COMMENTS', 'MESSAGE_TIKTOK_FOLLOWERS'].includes(action.action);
    const authenticatedBrowserAction = facebookBrowserAction || (tiktokBrowserAction && !tiktokSearchAction);
    const browserReuseKey = current.campaignId
      ? `campaign/${current.campaignId}/account/${current.accountId}`
      : current.batchId
        ? `batch/${current.batchId}/account/${current.accountId}`
        : undefined;
    const activeProfileSession = current.account.browserProfile?.sessions?.[0];
    const reusableProfileSession = Boolean(browserReuseKey
      && activeProfileSession?.mode === 'AUTOMATION'
      && activeProfileSession.workflowId === browserReuseKey
      && activeProfileSession.workerId === this.registry.workerId);
    if (authenticatedBrowserAction && current.account.status !== 'READY' && !(current.account.status === 'RUNNING' && reusableProfileSession)) {
      await this.prisma.task.update({ where: { id: task.id }, data: { status: 'REQUIRES_ACTION', lastError: 'Account không ở trạng thái READY; hãy đăng nhập hoặc xử lý xác minh trước.' } });
      return { ok: false, data: { requiresAction: true, reason: 'Account is not READY' } };
    }
    const hasActiveProfileSession = Boolean(current.account.browserProfile?.sessions?.length) && !reusableProfileSession;
    const hasUnhealthyProxy = current.account.proxyBinding?.proxy.status !== 'HEALTHY' && Boolean(current.account.proxyBinding);
    if ((authenticatedBrowserAction && (hasActiveProfileSession || hasUnhealthyProxy)) || (tiktokSearchAction && hasUnhealthyProxy)) {
      const reason = tiktokSearchAction
        ? 'Proxy chưa HEALTHY. Hãy kiểm tra proxy trước khi chạy Search.'
        : 'Browser đang mở hoặc proxy chưa HEALTHY. Đóng browser và kiểm tra proxy trước khi chạy.';
      await this.prisma.task.update({ where: { id: task.id }, data: { status: 'REQUIRES_ACTION', lastError: reason } });
      return { ok: false, data: { requiresAction: true, reason } };
    }
    const run = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.task.updateMany({
        where: { id: task.id, ...(task.workflowId ? { workflowId: task.workflowId } : {}), status: { in: externalAction ? ['QUEUED', 'SCHEDULED'] : ['QUEUED', 'SCHEDULED', 'FAILED', 'RUNNING'] }, pausedAt: null, cancelledAt: null, ...(externalAction ? { approvalStatus: 'APPROVED', attemptCount: 0 } : {}) },
        data: { status: 'RUNNING', attemptCount: { increment: 1 } },
      });
      if (claim.count !== 1) return null;
      await tx.platformAccount.update({
        where: { id: task.accountId },
        data: { status: 'RUNNING' },
      });
      if (!tiktokSearchAction) {
        await tx.browserProfile.update({
          where: { id: profile.id },
          data: { status: 'LEASED' },
        });
      }
      return tx.taskRun.create({ data: { taskId: task.id, workerId: this.registry.workerId, status: 'RUNNING', result: { sideEffectStarted: false, ...(previousTaskReport ? { report: previousTaskReport } : {}) } as Prisma.InputJsonValue } });
    });
    if (!run) return { ok: false, data: { cancelled: true, reason: 'Task state changed before execution' } };
    const activityContext = Context.current();
    let browserSessionId: string | undefined;
    const heartbeat = setInterval(() => {
      activityContext.heartbeat({ stage: 'processing_task', taskId: task.id });
      if (browserSessionId) {
        void this.prisma.browserSession.updateMany({
          where: { id: browserSessionId, status: { in: ['STARTING', 'RUNNING', 'AUTHENTICATED', 'IDLE', 'CLOSING'] } },
          data: { lastActiveAt: new Date() },
        }).catch(() => undefined);
      }
    }, 10_000);
    let sideEffectStarted = false;
    let failureScreenshot: FailureScreenshotMeta | undefined;
    let authenticated = false;
    let runtimeProfileId = profile.id;
    let browserCloseWaitCompleted = false;
    let browserRetainedForBatch = false;
    const rawEngineConfig = this.config.get('browserEngine', { infer: true });
    const resolvedEngine: BrowserEngine = tiktokSearchAction
      ? 'chrome'
      : rawEngineConfig === 'fingerprint-chromium' || rawEngineConfig === 'morelogin' || rawEngineConfig === 'adspower'
        ? rawEngineConfig
        : 'chrome';
    const isExternalEngine = isExternalBrowserEngine(resolvedEngine);
    const actionProgressEntries: Array<Record<string, unknown>> = [];
    const waitForBrowserClose = async () => {
      if (browserCloseWaitCompleted) return;
      if (action.action === 'SYNC_FACEBOOK_GROUPS') {
        browserCloseWaitCompleted = true;
        return;
      }
      const delayMs = this.config.get('browserCloseDelayMs', { infer: true });
      if (delayMs > 0) await new Promise<void>(resolve => setTimeout(resolve, delayMs));
      browserCloseWaitCompleted = true;
    };
    try {
      const sessionExpiresAt = new Date(Date.now() + (this.config.get('browserTaskTimeoutMs', { infer: true }) ?? 15 * 60_000) + 2 * 60_000);
      const existingReusableSession = browserReuseKey
        ? await this.prisma.browserSession.findUnique({ where: { workflowId: browserReuseKey } })
        : undefined;
      const reuseOpenBrowser = Boolean(existingReusableSession
        && ['STARTING', 'RUNNING', 'AUTHENTICATED', 'IDLE'].includes(existingReusableSession.status)
        && existingReusableSession.workerId === this.registry.workerId);
      if (reuseOpenBrowser) {
        this.logger.log(`Reusing browser for ${browserReuseKey} on task ${task.id}`);
      }
      const browserSession = existingReusableSession
        ? await this.prisma.browserSession.update({
          where: { id: existingReusableSession.id },
          data: {
            workerId: this.registry.workerId,
            mode: 'AUTOMATION',
            status: 'STARTING',
            expiresAt: sessionExpiresAt,
            lastActiveAt: new Date(),
            closedAt: null,
            lastError: null,
            forceCloseRequestedAt: null,
            ...(!reuseOpenBrowser ? { processId: null } : {}),
          },
        })
        : await this.prisma.browserSession.create({ data: {
          profileId: profile.id, workerId: this.registry.workerId, workflowId: browserReuseKey, mode: 'AUTOMATION', status: 'STARTING',
          // The session lease must outlive the browser action deadline. The
          // previous fixed six-minute expiry could terminate a valid campaign
          // long before BROWSER_TASK_TIMEOUT_MS and leave it looking stuck.
          expiresAt: sessionExpiresAt,
        } });
      browserSessionId = browserSession.id;
      if (!tiktokSearchAction && !reuseOpenBrowser && !isExternalEngine) {
        Context.current().heartbeat({ stage: 'restoring_profile_snapshot' });
        await this.snapshots.restore(current.account.browserProfile ?? profile);
      }
      Context.current().heartbeat({ stage: 'opening_browser' });
      let result: ActionResult;
      const harPath = await this.artifacts.temporaryPath('.har');
      try {
        runtimeProfileId = tiktokSearchAction ? searchRuntimeProfileId : profile.id;
        const emulateFingerprint = this.config.get('browserFingerprintEmulation', { infer: true });
        const profileFingerprint = emulateFingerprint && !tiktokSearchAction
          ? profileFingerprintSettings(current.account.browserProfile?.metadata)
          : undefined;
        const profileControlsBrowser = Boolean(profileFingerprint);
        // Search uses a dedicated anonymous profile and must stay native. The
        // previous condition enabled the global auto bundle whenever no
        // account fingerprint was present, which made search inconsistent with
        // the demo/browser-native path.
        const useFingerprint = Boolean(emulateFingerprint && !tiktokSearchAction && (!profileControlsBrowser || profileFingerprint?.mode !== 'native'));
        const autoLocale = profileFingerprint?.localeMode === 'auto';
        const profileLocale = profileFingerprint?.localeMode === 'native' ? undefined : profileFingerprint?.locale;
        const assignedProxy = current.account.proxyBinding?.proxy;
        const savedLocaleEnvironment = proxyLocaleEnvironment(assignedProxy);
        const runtimeProxy = await toRuntimeProxy(assignedProxy, this.secrets);
        const { environment: localeEnvironment, intelligence } = reuseOpenBrowser
          ? { environment: savedLocaleEnvironment, intelligence: undefined }
          : await refreshProxyLocaleEnvironment(runtimeProxy, savedLocaleEnvironment);
        if (assignedProxy && intelligence && (
          intelligence.timezoneId !== assignedProxy.timezoneId
          || intelligence.locale !== assignedProxy.locale
          || (intelligence.ip && intelligence.ip !== assignedProxy.exitIp)
          || intelligence.latitude !== assignedProxy.latitude
          || intelligence.longitude !== assignedProxy.longitude
          || intelligence.ipType !== assignedProxy.ipType
        )) {
          void this.prisma.proxy.update({
            where: { id: assignedProxy.id },
            data: {
              locale: intelligence.locale,
              languages: intelligence.languages,
              timezoneId: intelligence.timezoneId,
              exitIp: intelligence.ip ?? assignedProxy.exitIp,
              countryCode: intelligence.countryCode,
              city: intelligence.city ?? null,
              latitude: intelligence.latitude ?? null,
              longitude: intelligence.longitude ?? null,
              isp: intelligence.isp ?? null,
              asn: intelligence.asn ?? null,
              ipType: intelligence.ipType,
            },
          }).catch(() => undefined);
        }
        if (assignedProxy && (assignedProxy.ipType === 'datacenter' || assignedProxy.dnsLeak === true)) {
          this.logger.warn(`Proxy ${assignedProxy.name} network advisory for task ${task.id}: ipType=${assignedProxy.ipType ?? 'unknown'}, dnsLeak=${String(assignedProxy.dnsLeak ?? false)}`);
        }
        const rawExecutablePath = this.config.get('browserExecutablePath', { infer: true });
        const executablePath = typeof rawExecutablePath === 'string' ? rawExecutablePath : undefined;
        const rawDisableSpoofing = this.config.get('browserFingerprintDisableSpoofing', { infer: true });
        const fingerprintDisableSpoofing = typeof rawDisableSpoofing === 'string' ? rawDisableSpoofing : undefined;
        const activeProfileMetadata = current.account.browserProfile?.metadata ?? profile.metadata;
        const externalBindings = profileExternalBindings(activeProfileMetadata);
        const profileName = current.account.username?.trim()
          ? `${current.account.platform}-${current.account.username.trim()}`
          : `socio-${profile.id.slice(0, 8)}`;
        result = await this.runtime.withProfile(
          {
            profileId: runtimeProfileId,
            ownerId: browserReuseKey ?? browserSession.id,
            proxy: runtimeProxy,
            headless: this.config.get('browserHeadless', { infer: true }),
            engine: resolvedEngine,
            profileName,
            externalProfileId: isExternalBrowserEngine(resolvedEngine) ? externalBindings[resolvedEngine] : undefined,
            onExternalProfileBound: async (provider, externalProfileId) => {
              const currentMetadata = activeProfileMetadata && typeof activeProfileMetadata === 'object' && !Array.isArray(activeProfileMetadata)
                ? (activeProfileMetadata as Record<string, unknown>)
                : {};
              const nextExternal = {
                ...(currentMetadata.externalProfiles && typeof currentMetadata.externalProfiles === 'object' && !Array.isArray(currentMetadata.externalProfiles)
                  ? (currentMetadata.externalProfiles as Record<string, unknown>)
                  : {}),
                [provider]: externalProfileId,
              };
              await this.prisma.browserProfile.update({
                where: { id: profile.id },
                data: { metadata: { ...currentMetadata, externalProfiles: nextExternal } as Prisma.InputJsonObject },
              });
            },
            executablePath,
            fingerprintSeed: tiktokSearchAction ? undefined : (current.account.browserProfile?.fingerprintSeed ?? profile.fingerprintSeed ?? undefined),
            fingerprintDisableSpoofing,
            channel: this.config.get('browserChannel', { infer: true }),
            locale: undefined,
            timezoneId: undefined,
            localeEnvironment,
            colorScheme: profileControlsBrowser ? undefined : this.config.get('browserColorScheme', { infer: true }),
            viewport: profileControlsBrowser ? undefined : this.config.get('browserViewport', { infer: true }),
            emulateFingerprint: useFingerprint,
            fingerprint: profileFingerprint,
            executionTimeoutMs: this.config.get('browserTaskTimeoutMs', { infer: true }),
            sessionStateOrigins: platformSessionStateOrigins(action.platform),
            recordHarPath: harPath,
            // Keep the browser alive until the action result and task run have
            // been durably persisted. Closing inside withProfile() can abort
            // a still-settling Facebook UI action while the task is RUNNING.
            closeOnComplete: false,
            // Search runs in a dedicated anonymous profile. Keep the browser
            // identity and request headers native; privacyMode must not add
            // synthetic headers that differ from ordinary Chrome.
            privacyMode: tiktokSearchAction,
          },
          async (session) => {
            const opened = await this.prisma.browserSession.updateMany({ where: { id: browserSession.id, status: 'STARTING' }, data: { status: 'RUNNING', processId: session.processId, lastActiveAt: new Date() } });
            if (opened.count !== 1) throw new Error('Browser đã được yêu cầu đóng');
            Context.current().heartbeat({
              stage: 'executing_action',
              slot: session.slot,
            });
            const consoleLines: string[] = [];
            const recordConsole = (message: { type(): string; text(): string }) => {
              if (consoleLines.length >= 2_000) return;
              consoleLines.push(
                `${new Date().toISOString()} ${message.type()} ${redactLog(message.text())}`,
              );
            };
            session.page.on('console', recordConsole);
            const captureTestScreenshots = this.shouldCaptureStepScreenshots(task);
            const enableTracing = (!isExternalBrowserEngine(resolvedEngine) && !['SYNC_FACEBOOK_GROUPS', 'JOIN_FACEBOOK_GROUP'].includes(action.action)) || captureTestScreenshots;
            let tracingStarted = false;
            if (enableTracing) {
              await withDeadline(session.context.tracing.start({
                screenshots: captureTestScreenshots,
                snapshots: true,
                sources: true,
              }), 10_000, 'Trace startup timed out');
              tracingStarted = true;
            }
            let retainTrace = false;
            if (captureTestScreenshots) {
              await this.artifacts
                .captureScreenshot(task.id, run.id, session.page, 'BEFORE_SCREENSHOT')
                .catch(() => undefined);
            }
            try {
              const effectiveLocale = session.locale ?? (autoLocale ? undefined : profileLocale);
              let blocked: ActionResult | undefined;
              if (action.platform === 'FACEBOOK' && facebookBrowserAction) {
                const alreadyAuthenticated = reuseOpenBrowser && await isPlatformAuthenticated(session, 'FACEBOOK');
                if (!alreadyAuthenticated) {
                  const loginSettings = profileLoginSettings(current.account.browserProfile?.metadata);
                  const credentials = loginSettings.credentialsRef ? await this.secrets.profileCredentials(loginSettings.credentialsRef) : undefined;
                  await initializePlatformSession(session, 'FACEBOOK', credentials, {
                    locale: effectiveLocale,
                    entryUrl: action.action === 'SYNC_FACEBOOK_GROUPS'
                      ? 'https://www.facebook.com/groups/joins/'
                      : platformHomeUrl('FACEBOOK', effectiveLocale),
                    ...(action.action === 'SYNC_FACEBOOK_GROUPS'
                      ? { allowLoginFallback: true, allowPasswordLogin: true }
                      : {}),
                  });
                }
                let challenged = await isPlatformChallenged(session, 'FACEBOOK');
                if (challenged) {
                  await this.anticaptcha?.trySolveVisibleRecaptcha(session.page);
                  challenged = await isPlatformChallenged(session, 'FACEBOOK');
                }
                if (challenged) {
                  blocked = { ok: false, data: { requiresAction: true, accountChallenged: true, reason: 'Facebook yêu cầu xác minh/CAPTCHA. Hãy thao tác thủ công.' } };
                }
                if (!blocked && !alreadyAuthenticated && !(await isPlatformAuthenticated(session, 'FACEBOOK'))) {
                  throw new LoginRequiredError('Không xác nhận được phiên đăng nhập Facebook. Hãy mở browser để đăng nhập hoặc kiểm tra cookie.');
                }
                authenticated = !blocked;
              }
              if (action.platform === 'TIKTOK' && tiktokBrowserAction && !tiktokSearchAction) {
                if (action.action === 'MESSAGE_TIKTOK_FOLLOWERS') {
                  await installTikTokImAuthBridge(session.context);
                }
                const loginSettings = profileLoginSettings(current.account.browserProfile?.metadata);
                const credentials = loginSettings.credentialsRef ? await this.secrets.profileCredentials(loginSettings.credentialsRef) : undefined;
                // Every TikTok action starts from the ordinary root. Surface
                // navigation (profile/video/search) belongs to the action
                // after the shared session/authentication step.
                await initializePlatformSession(session, 'TIKTOK', credentials, {
                  locale: effectiveLocale,
                  entryUrl: platformHomeUrl('TIKTOK', effectiveLocale),
                });
                if (await isPlatformChallenged(session, 'TIKTOK')) {
                  const rotateCaptcha = await solveVisibleTikTokRotateCaptcha(session.page, this.tiktokCaptchaSolver);
                  if (!rotateCaptcha.solved) {
                    if (rotateCaptcha.reason && rotateCaptcha.reason !== 'disabled') this.logger.warn(`TikTok rotate CAPTCHA chưa giải được: ${rotateCaptcha.reason}`);
                    await this.anticaptcha?.trySolveVisibleRecaptcha(session.page);
                  }
                }
                if (await isPlatformChallenged(session, 'TIKTOK')) {
                  blocked = { ok: false, data: { requiresAction: true, accountChallenged: true, reason: 'TikTok yêu cầu xác minh/CAPTCHA. Hãy thao tác thủ công.' } };
                }
                if (!blocked && !(await isPlatformAuthenticated(session, 'TIKTOK'))) {
                  await this.logTikTokAuthenticationDiagnostics(session);
                  throw new LoginRequiredError('Không xác nhận được phiên đăng nhập TikTok. Hãy mở browser để đăng nhập hoặc kiểm tra cookie.');
                }
                authenticated = !blocked;
              }
              const actionSession = {
                ...session,
                accountUsername: current.account.username ?? undefined,
                accountExternalId: current.account.externalId ?? undefined,
                platformHomeUrl: platformHomeUrl(action.platform, effectiveLocale),
                captureStepScreenshot: captureTestScreenshots
                  ? async (step: string) => {
                    await this.artifacts
                      .captureStepScreenshot(task.id, run.id, session.page, step)
                      .catch(() => undefined);
                  }
                  : undefined,
                openPage: async () => session.context.newPage(),
                replacePage: (page: BrowserPage) => { session.page = page as typeof session.page; },
                recordActionProgress: async (entry: Record<string, unknown>) => {
                  const key = actionProgressTargetKey(entry);
                  const inProgressIndex = key
                    ? actionProgressEntries.findIndex(current => current.status === 'IN_PROGRESS' && actionProgressTargetKey(current) === key)
                    : -1;
                  if (inProgressIndex >= 0 && entry.status !== 'IN_PROGRESS') actionProgressEntries[inProgressIndex] = entry;
                  else actionProgressEntries.push(entry);
                  // Checkpoint each target so a browser deadline still leaves
                  // a durable report even when the adapter never returns.
                  await this.prisma.taskRun.update({
                    where: { id: run.id },
                    data: {
                      result: {
                        sideEffectStarted,
                        report: { action: previousTaskReport?.action ?? action.action, entries: [...(Array.isArray(previousTaskReport?.entries) ? previousTaskReport.entries : []), ...actionProgressEntries] },
                      } as Prisma.InputJsonValue,
                    },
                  });
                },
                reserveMessageRecipient: ['MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR'].includes(action.action)
                  ? async (recipient: { groupUrl: string; profileUrl: string; displayName?: string }) => this.reserveMessageRecipient({
                    organizationId: current.organizationId,
                    accountId: current.accountId,
                    taskId: current.id,
                    ...recipient,
                  })
                  : undefined,
                releaseMessageRecipient: ['MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR'].includes(action.action)
                  ? async (recipient: { groupUrl: string; profileUrl: string }) => this.releaseMessageRecipient({
                    organizationId: current.organizationId,
                    taskId: current.id,
                    ...recipient,
                  })
                  : undefined,
                reserveFacebookTarget: ['JOIN_FACEBOOK_GROUP', 'POST_FACEBOOK_GROUP', 'MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR', 'REPLY_FACEBOOK_POST_COMMENTS', 'COMMENT_FACEBOOK_GROUP_POSTS'].includes(action.action)
                  ? async (target: { action: 'JOIN' | 'POST' | 'COMMENT' | 'REPLY' | 'MESSAGE'; targetKey: string }) => this.reserveFacebookTarget({ organizationId: current.organizationId, accountId: current.accountId, taskId: current.id, ...target })
                  : undefined,
                completeFacebookTarget: ['JOIN_FACEBOOK_GROUP', 'POST_FACEBOOK_GROUP', 'MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR', 'REPLY_FACEBOOK_POST_COMMENTS', 'COMMENT_FACEBOOK_GROUP_POSTS'].includes(action.action)
                  ? async (target: { action: 'JOIN' | 'POST' | 'COMMENT' | 'REPLY' | 'MESSAGE'; targetKey: string }) => this.completeFacebookTarget({ organizationId: current.organizationId, accountId: current.accountId, taskId: current.id, ...target })
                  : undefined,
                releaseFacebookTarget: ['JOIN_FACEBOOK_GROUP', 'POST_FACEBOOK_GROUP', 'MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR', 'REPLY_FACEBOOK_POST_COMMENTS', 'COMMENT_FACEBOOK_GROUP_POSTS'].includes(action.action)
                  ? async (target: { action: 'JOIN' | 'POST' | 'COMMENT' | 'REPLY' | 'MESSAGE'; targetKey: string }) => this.releaseFacebookTarget({ organizationId: current.organizationId, accountId: current.accountId, taskId: current.id, ...target })
                  : undefined,
                reserveTikTokTarget: ['AUTO_COMMENT_TIKTOK_HOME', 'COMMENT_TIKTOK_VIDEOS', 'REPLY_TIKTOK_COMMENTS', 'LIKE_TIKTOK_COMMENTS', 'MESSAGE_TIKTOK_FOLLOWERS'].includes(action.action)
                  ? async (target: { action: 'COMMENT' | 'REPLY' | 'LIKE' | 'MESSAGE'; targetKey: string }) => this.reserveTikTokTarget({
                    organizationId: current.organizationId,
                    accountId: current.accountId,
                    taskId: current.id,
                    ...target,
                  })
                  : undefined,
                completeTikTokTarget: ['AUTO_COMMENT_TIKTOK_HOME', 'COMMENT_TIKTOK_VIDEOS', 'REPLY_TIKTOK_COMMENTS', 'LIKE_TIKTOK_COMMENTS', 'MESSAGE_TIKTOK_FOLLOWERS'].includes(action.action)
                  ? async (target: { action: 'COMMENT' | 'REPLY' | 'LIKE' | 'MESSAGE'; targetKey: string }) => this.completeTikTokTarget({
                    organizationId: current.organizationId,
                    accountId: current.accountId,
                    taskId: current.id,
                    ...target,
                  })
                  : undefined,
                releaseTikTokTarget: ['AUTO_COMMENT_TIKTOK_HOME', 'COMMENT_TIKTOK_VIDEOS', 'REPLY_TIKTOK_COMMENTS', 'LIKE_TIKTOK_COMMENTS', 'MESSAGE_TIKTOK_FOLLOWERS'].includes(action.action)
                  ? async (target: { action: 'COMMENT' | 'REPLY' | 'LIKE' | 'MESSAGE'; targetKey: string }) => this.releaseTikTokTarget({
                    organizationId: current.organizationId,
                    accountId: current.accountId,
                    taskId: current.id,
                    ...target,
                  })
                  : undefined,
                resolveMediaAssets: async (ids: string[]) => {
                  const approvedMediaIds = 'mediaAssetIds' in action.payload ? action.payload.mediaAssetIds : [];
                  if (!['POST_FACEBOOK_GROUP', 'MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR', 'REPLY_FACEBOOK_POST_COMMENTS', 'COMMENT_FACEBOOK_GROUP_POSTS', 'MESSAGE_TIKTOK_FOLLOWERS'].includes(action.action) || ids.some((id: string) => !approvedMediaIds.includes(id))) {
                    throw new Error('Ảnh không thuộc nội dung tác vụ đã duyệt');
                  }
                  return loadTaskImages(this.prisma, this.objects, task.organizationId, ids);
                },
                beforeExternalAction: async () => {
                session.signal?.throwIfAborted();
                const state = await this.prisma.browserSession.findUnique({ where: { id: browserSession.id }, select: { status: true } });
                if (state?.status !== 'RUNNING') throw new Error('Browser đã được yêu cầu đóng; dừng trước khi gửi');
                // Persist BEFORE clicking: even a crash during the click is uncertain.
                sideEffectStarted = true;
                await this.prisma.taskRun.update({ where: { id: run.id }, data: { result: { sideEffectStarted: true, ...(previousTaskReport || actionProgressEntries.length > 0 ? { report: { action: previousTaskReport?.action ?? action.action, entries: [...(Array.isArray(previousTaskReport?.entries) ? previousTaskReport.entries : []), ...actionProgressEntries] } } : {}) } as Prisma.InputJsonValue } });
                  session.signal?.throwIfAborted();
                },
              };
              let actionResult = blocked ?? await adapter.execute(action, actionSession);
              // An adapter can finish on a new verification screen without
              // throwing (for example a challenge appears after navigation).
              // Do not record that as an ordinary success or retry the action.
              if (!blocked && !tiktokSearchAction && await isPlatformChallenged(session, action.platform)) {
                const rotateCaptcha = action.platform === 'TIKTOK'
                  ? await solveVisibleTikTokRotateCaptcha(session.page, this.tiktokCaptchaSolver)
                  : { attempted: false, solved: false };
                if (action.platform === 'TIKTOK' && rotateCaptcha.reason && rotateCaptcha.reason !== 'disabled' && !rotateCaptcha.solved) {
                  this.logger.warn(`TikTok rotate CAPTCHA chưa giải được: ${rotateCaptcha.reason}`);
                }
                const captcha = rotateCaptcha.solved
                  ? { solved: true }
                  : await this.anticaptcha?.trySolveVisibleRecaptcha(session.page);
                if (captcha?.solved) await session.page.waitForTimeout?.(750);
                if (!captcha?.solved || await isPlatformChallenged(session, action.platform)) {
                actionResult = {
                  ok: false,
                  data: {
                    ...actionResult.data,
                    requiresAction: true,
                    accountChallenged: true,
                    reason: `${action.platform} yêu cầu xác minh. Hãy hoàn tất CAPTCHA/xác minh thủ công trên browser trước khi tiếp tục.`,
                  },
                };
                }
              }
              if (!actionResult.ok) {
                retainTrace = true;
                const failureReason = typeof actionResult.data?.reason === 'string'
                  ? actionResult.data.reason
                  : action.action === 'SYNC_FACEBOOK_GROUPS' && actionResult.data?.complete === false
                    ? 'Đồng bộ chưa đọc hết danh sách nhóm'
                    : undefined;
                failureScreenshot = await this.resolveOrCaptureFailureScreenshot({
                  taskId: task.id,
                  taskRunId: run.id,
                  campaignId: current.campaignId,
                  batchId: current.batchId,
                  reason: failureReason,
                  page: session.page,
                  fullPage: captureTestScreenshots,
                });
              }
              return actionResult;
            } catch (error) {
              retainTrace = true;
              failureScreenshot = await this.resolveOrCaptureFailureScreenshot({
                taskId: task.id,
                taskRunId: run.id,
                campaignId: current.campaignId,
                batchId: current.batchId,
                reason: error instanceof Error ? error.message : String(error),
                page: session.page,
                fullPage: captureTestScreenshots,
              });
              throw error;
            } finally {
              if (captureTestScreenshots) {
                await this.artifacts
                  .captureScreenshot(task.id, run.id, session.page, 'AFTER_SCREENSHOT')
                  .catch(() => undefined);
              }
              if (tracingStarted) {
                if (retainTrace) {
                  await this.artifacts
                    .captureTrace(task.id, run.id, session.context)
                    .catch(() => undefined);
                } else {
                  await withDeadline(session.context.tracing.stop(), 5_000, 'Trace cleanup timed out').catch(() => undefined);
                }
              }
              session.page.off('console', recordConsole);
              await this.artifacts
                .captureConsoleLog(task.id, run.id, consoleLines)
                .catch(() => undefined);
            }
          },
        );
        if (browserReuseKey && result.data?.loginRequired !== true && result.data?.accountChallenged !== true) {
          const followingTask = await this.prisma.task.findFirst({
            where: {
              id: { not: task.id },
              accountId: task.accountId,
              ...(current.campaignId ? { campaignId: current.campaignId } : { batchId: current.batchId }),
              status: { in: ['QUEUED', 'SCHEDULED'] },
              cancelledAt: null,
              pausedAt: null,
            },
            orderBy: [{ scheduledAt: 'asc' }, { createdAt: 'asc' }],
            select: { scheduledAt: true },
          });
          browserRetainedForBatch = Boolean(followingTask);
          if (followingTask && browserSessionId) {
            const nextAt = followingTask.scheduledAt?.getTime() ?? Date.now();
            this.logger.log(`Keeping browser open for ${browserReuseKey}; another task is pending`);
            await this.prisma.browserSession.update({
              where: { id: browserSessionId },
              data: {
                status: 'IDLE',
                lastActiveAt: new Date(),
                expiresAt: new Date(Math.max(Date.now() + 2 * 60_000, nextAt + 2 * 60_000)),
              },
            });
          }
        }
      } finally {
        await this.artifacts
          .captureHar(task.id, run.id, harPath)
          .catch(() => undefined);
        // The action has returned at this point, so release Chromium before
        // archiving the profile. Keeping the browser open while tar/lstat
        // reads the profile lets Windows hold profile.tar.gz handles and can
        // make the task appear stuck or fail with ENOTEMPTY/EPERM.
        if (!browserRetainedForBatch && browserSessionId && this.runtime.closeProfile) {
          await waitForBrowserClose();
          await this.runtime.closeProfile(runtimeProfileId, browserReuseKey ?? browserSessionId).catch(() => undefined);
        }
        if (!tiktokSearchAction && !browserRetainedForBatch && !isExternalEngine) {
          Context.current().heartbeat({ stage: 'saving_profile_snapshot' });
          try {
            await this.snapshots.capture(profile.id);
          } catch (snapshotError) {
            // Snapshot cleanup/antivirus races on Windows must not overwrite the
            // actual Facebook action result. The browser session is already
            // closed here; make the profile available for a retry and preserve
            // the task outcome instead of turning a successful/verified action
            // into a misleading REQUIRES_ACTION failure.
            await this.prisma.browserProfile.update({
              where: { id: profile.id },
              data: { status: 'AVAILABLE' },
            }).catch(() => undefined);
            this.logger.warn(`Profile snapshot skipped for ${profile.id}: ${snapshotError instanceof Error ? snapshotError.message : String(snapshotError)}`);
          }
        }
      }
      if (!tiktokSearchAction && result.data?.loginRequired === true) throw new LoginRequiredError();
      await this.persistFacebookResult(task, result);
      const requiresAction = result.data?.requiresAction === true;
      const control = await this.prisma.task.findUnique({ where: { id: task.id }, select: { status: true, pausedAt: true, cancelledAt: true } });
      const cancellationRequested = control?.status === 'CANCELLED' || Boolean(control?.cancelledAt);
      const pauseRequested = !cancellationRequested && (control?.status === 'PAUSED' || Boolean(control?.pausedAt));
      // A running adapter finishes its current atomic action safely. Queued
      // work is paused before claim; a successful in-flight action is kept
      // completed exactly once to avoid duplicating side effects on resume.
      const finalTaskStatus = cancellationRequested
        ? 'CANCELLED'
        : pauseRequested && !result.ok && !requiresAction
          ? 'PAUSED'
          : requiresAction
            ? 'REQUIRES_ACTION'
            : result.ok ? 'SUCCEEDED' : 'FAILED';
      const reason = typeof result.data?.reason === 'string' ? result.data.reason : task.action === 'SYNC_FACEBOOK_GROUPS' && result.data?.complete === false ? 'Đồng bộ chưa đọc hết danh sách nhóm; hãy kiểm tra browser hoặc đồng bộ lại trước khi chọn tất cả nhóm.' : null;
      // A TikTok action may fail before the Post control is armed (for
      // example while the comment editor or CAPTCHA is still hydrating). In
      // that case no external side effect started and the authenticated
      // profile is still safe to retry. Keep it READY instead of forcing a
      // manual re-login after every selector/CAPTCHA recovery iteration.
      const retryableTikTokFailure = task.platform === 'TIKTOK'
        && current.account.status === 'READY'
        && !sideEffectStarted;
      const persistedReport = mergeTaskReports(
        extractTaskReport(task.runs?.[0]?.result),
        buildTaskReport(task, result, { runId: run.id }),
      );

      await this.prisma.$transaction([
        this.prisma.task.update({
          where: { id: task.id },
          data: { status: finalTaskStatus, lastError: cancellationRequested || (pauseRequested && result.ok) ? null : reason },
        }),
        this.prisma.taskRun.update({
          where: { id: run.id },
          data: {
            status: cancellationRequested ? 'CANCELLED' : result.ok ? 'SUCCEEDED' : 'FAILED',
            errorCode: result.data?.accountChallenged === true && task.platform === 'TIKTOK' ? 'TIKTOK_VERIFICATION_REQUIRED' : undefined,
            result: {
              ...(result.data ?? {}),
              ...(persistedReport ? { report: persistedReport } : {}),
              ...(failureScreenshot ? { failureScreenshot } : {}),
              sideEffectStarted,
              ...(cancellationRequested ? { cancellationRequested: true } : {}),
              ...(pauseRequested ? { pauseRequested: true } : {}),
            } as Prisma.InputJsonValue,
            finishedAt: new Date(),
          },
        }),
        this.prisma.platformAccount.update({
          where: { id: task.accountId },
          // Reaching this branch means the adapter completed normally. A
          // partial TikTok campaign is a task-level failure, not a broken
          // login/profile; keep the account available so the remaining
          // checkpointed work can be continued immediately.
          data: { status: browserRetainedForBatch ? 'RUNNING' : tiktokSearchAction ? current.account.status : result.data?.accountChallenged === true ? 'CHALLENGED' : task.platform === 'TIKTOK' || result.ok || requiresAction || retryableTikTokFailure ? 'READY' : 'ERROR' },
        }),
        ...(tiktokSearchAction ? [] : [this.prisma.browserProfile.update({
          where: { id: profile.id },
          data: { status: browserRetainedForBatch ? 'LEASED' : 'AVAILABLE' },
        })]),
      ]);
      return result;
    } catch (error) {
      const loginRequired = error instanceof LoginRequiredError;
      const unsupported = error instanceof UnsupportedPlatformActionError;
      const tiktokSearchAutomation = error instanceof TikTokSearchAutomationError;
      const tiktokVerificationRequired = error instanceof TikTokVerificationRequiredError;
      const message = error instanceof Error ? error.message : String(error);
      // A TikTok browser launch/selector failure can happen before the
      // adapter has armed any external action. Do not turn a previously READY
      // account into ERROR (or force a manual re-login) just because Chrome
      // could not be spawned or the page surface was still hydrating. The
      // task remains retryable and sideEffectStarted is still false.
      const retryableTikTokPreSideEffectFailure = task.platform === 'TIKTOK'
        && current.account.status === 'READY'
        && !sideEffectStarted
        && !loginRequired
        && !tiktokVerificationRequired
        && !unsupported;
      const requiresManualAction = loginRequired || tiktokVerificationRequired || (externalAction && !retryableTikTokPreSideEffectFailure);
      const control = await this.prisma.task.findUnique({ where: { id: task.id }, select: { status: true, pausedAt: true, cancelledAt: true } });
      const cancellationRequested = control?.status === 'CANCELLED' || Boolean(control?.cancelledAt);
      const pauseRequested = !cancellationRequested && (control?.status === 'PAUSED' || Boolean(control?.pausedAt));
      const failureReport = actionProgressEntries.length > 0
        ? {
          action: typeof actionProgressEntries[0]?.action === 'string' ? actionProgressEntries[0].action : task.action,
          entries: actionProgressEntries,
        }
        : buildTaskReport(
          task,
          { ok: false, data: { sideEffectStarted, reason: message } },
          { runId: run.id },
        );
      const persistedFailureReport = mergeTaskReports(
        extractTaskReport(task.runs?.[0]?.result),
        failureReport,
      );

      await this.prisma.$transaction([
        this.prisma.task.update({
          where: { id: task.id },
          data: {
            status: cancellationRequested ? 'CANCELLED' : pauseRequested && !loginRequired && !tiktokVerificationRequired && !requiresManualAction ? 'PAUSED' : requiresManualAction ? 'REQUIRES_ACTION' : 'FAILED',
            lastError: cancellationRequested || pauseRequested ? null : message,
          },
        }),
        this.prisma.taskRun.update({
          where: { id: run.id },
          data: {
            status: cancellationRequested ? 'CANCELLED' : 'FAILED',
            error: cancellationRequested || pauseRequested ? undefined : message,
            result: {
              sideEffectStarted,
              ...(actionProgressEntries.some(entry => entry.status === 'IN_PROGRESS') ? { checkpointUncertain: true } : {}),
              ...(persistedFailureReport ? { report: persistedFailureReport } : {}),
              ...(failureScreenshot ? { failureScreenshot } : {}),
              ...(cancellationRequested ? { cancellationRequested: true } : {}),
              ...(pauseRequested ? { pauseRequested: true } : {}),
            } as Prisma.InputJsonValue,
            errorCode: loginRequired
              ? 'LOGIN_REQUIRED'
              : tiktokVerificationRequired
                ? 'TIKTOK_VERIFICATION_REQUIRED'
              : tiktokSearchAutomation
                ? 'TIKTOK_SEARCH_UI_ERROR'
              : unsupported
                ? 'UNSUPPORTED_ACTION'
                : 'EXECUTION_ERROR',
            finishedAt: new Date(),
          },
        }),
        this.prisma.platformAccount.update({
          where: { id: task.accountId },
          data: { status: tiktokSearchAction ? current.account.status : loginRequired ? 'LOGIN_REQUIRED' : tiktokVerificationRequired ? 'CHALLENGED' : authenticated || retryableTikTokPreSideEffectFailure ? 'READY' : 'ERROR' },
        }),
        ...(tiktokSearchAction ? [] : [this.prisma.browserProfile.update({
          where: { id: profile.id },
          data: { status: 'AVAILABLE' },
        })]),
      ]);

      if (tiktokSearchAutomation) {
        return { ok: false, data: { reason: message } };
      }
      if (retryableTikTokPreSideEffectFailure) {
        return { ok: false, data: { reason: message } };
      }
      if (loginRequired || tiktokVerificationRequired || unsupported || externalAction) {
        return { ok: false, data: { reason: message, requiresAction: true, ...(tiktokVerificationRequired ? { accountChallenged: true } : {}) } };
      }
      throw error;
    } finally {
      clearInterval(heartbeat);
      if (browserSessionId && !browserRetainedForBatch) {
        // withProfile() is configured to defer closing for campaign work so
        // persistence and confirmation finish before Chromium is torn down.
        if (this.runtime.closeProfile) {
          await waitForBrowserClose();
          await this.runtime.closeProfile(runtimeProfileId, browserReuseKey ?? browserSessionId).catch(() => undefined);
        }
        await this.prisma.browserSession.update({ where: { id: browserSessionId }, data: { status: 'CLOSED', closedAt: new Date() } });
      }
    }
    }, {
      waitTimeoutMs: 10 * 60_000,
      onWait: () => Context.current().heartbeat({ stage: 'waiting_profile', taskId: task.id }),
      // Search uses a shared runtime profile but records its browser session
      // against the account profile. Probe the DB row that actually owns the
      // running browser, not the derived Redis key.
      isActive: () => this.leases.hasLiveProfileSession(profile.id),
    });
  }

  private async logTikTokAuthenticationDiagnostics(session: ManagedBrowserSession): Promise<void> {
    try {
      const cookies = await session.context.cookies('https://www.tiktok.com');
      const pageState = await session.page.evaluate(() => ({
        url: window.location.href,
        title: document.title,
        body: (document.body?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 300),
        hasNavigation: Boolean(document.querySelector('[data-e2e="nav-messages"], [data-e2e="nav-profile"], [role="navigation"]')),
      }));
      this.logger.warn(`TikTok authentication check failed: ${JSON.stringify({
        ...pageState,
        cookieNames: cookies.map((cookie: { name: string }) => cookie.name).sort(),
      })}`);
    } catch (error) {
      this.logger.warn(`TikTok authentication diagnostics unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private shouldCaptureStepScreenshots(task: { payload: unknown }): boolean {
    if (this.config.get('nodeEnv', { infer: true }) === 'production') return false;
    const payload = task.payload;
    if (!payload || typeof payload !== 'object') return false;
    const name = 'name' in payload && typeof payload.name === 'string' ? payload.name : '';
    const markedAsTest = 'test' in payload && payload.test === true;
    return markedAsTest || name.toLowerCase().startsWith('test-');
  }

  private async persistFacebookResult(
    task: { id: string; organizationId: string; accountId: string; action: string; payload: unknown },
    result: ActionResult,
  ) {
    const data = result.data ?? {};
    if (task.action === 'SYNC_FACEBOOK_GROUPS' && (result.ok || data.syncSource === 'JOINED_GROUPS_PAGE') && Array.isArray(data.groups)) {
      const normalizedGroups = new Map<string, string | null>();
      for (const group of data.groups as Array<{ groupUrl: string; groupName: string | null }>) {
        const groupUrl = normalizeFacebookGroupUrl(group.groupUrl);
        const existingName = normalizedGroups.get(groupUrl);
        normalizedGroups.set(groupUrl, group.groupName || existingName || null);
      }
      const rows = [...normalizedGroups.entries()];
      if (rows.length) {
        const syncedAt = new Date();
        await this.prisma.$transaction(async (tx) => {
          // A dynamically-loaded list is not proof that an unobserved group was left.
          // Check composer availability on the target page before posting instead.
          if (rows.length > 1 && typeof (tx as unknown as { $executeRaw?: unknown }).$executeRaw === 'function') {
            const chunkSize = 200;
            for (let offset = 0; offset < rows.length; offset += chunkSize) {
              const chunk = rows.slice(offset, offset + chunkSize);
              const values = Prisma.join(
                chunk.map(([groupUrl, groupName]) => Prisma.sql`(
                  ${randomUUID()}::uuid,
                  ${task.organizationId}::uuid,
                  ${task.accountId}::uuid,
                  ${groupUrl},
                  ${groupName},
                  'JOINED',
                  ${syncedAt}
                )`),
              );
              await tx.$executeRaw(Prisma.sql`
                INSERT INTO "FacebookGroupMembership" (
                  "id", "organizationId", "accountId", "groupUrl", "groupName", "status", "lastSyncedAt"
                )
                VALUES ${values}
                ON CONFLICT ("accountId", "groupUrl") DO UPDATE SET
                  "groupName" = COALESCE(EXCLUDED."groupName", "FacebookGroupMembership"."groupName"),
                  "status" = 'JOINED',
                  "lastSyncedAt" = EXCLUDED."lastSyncedAt"
              `);
            }
            return;
          }
          for (const [groupUrl, groupName] of rows) {
            await tx.facebookGroupMembership.upsert({
              where: { accountId_groupUrl: { accountId: task.accountId, groupUrl } },
              create: { organizationId: task.organizationId, accountId: task.accountId, groupUrl, groupName, status: 'JOINED' },
              update: { ...(groupName ? { groupName } : {}), status: 'JOINED', lastSyncedAt: syncedAt },
            });
          }
        }, { timeout: 60_000 });
      }
    }
    const payload = task.payload as Record<string, unknown>;
    if (['JOIN_FACEBOOK_GROUP', 'POST_FACEBOOK_GROUP'].includes(task.action) && typeof data.membershipStatus === 'string' && typeof payload.groupUrl === 'string') {
      const groupUrl = normalizeFacebookGroupUrl(payload.groupUrl);
      await this.prisma.facebookGroupMembership.upsert({
        where: { accountId_groupUrl: { accountId: task.accountId, groupUrl } },
        create: { organizationId: task.organizationId, accountId: task.accountId, groupUrl, groupName: typeof data.groupName === 'string' ? data.groupName : null, status: data.membershipStatus },
        update: { status: data.membershipStatus, lastSyncedAt: new Date() },
      });
    }
    if (task.action === 'POST_FACEBOOK_GROUP') {
      const postedGroupUrls = new Set<string>();
      if (Array.isArray(data.groups)) {
        for (const group of data.groups) {
          if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
          const record = group as Record<string, unknown>;
          if ((record.publicationStatus === 'PUBLISHED' || record.publicationStatus === 'PENDING_APPROVAL')
            && typeof record.groupUrl === 'string') {
            postedGroupUrls.add(normalizeFacebookGroupUrl(record.groupUrl));
          }
        }
      } else if (result.ok && typeof payload.groupUrl === 'string') {
        postedGroupUrls.add(normalizeFacebookGroupUrl(payload.groupUrl));
      }
      if (postedGroupUrls.size > 0) {
        const urls = [...postedGroupUrls];
        await this.prisma.facebookGroupMembership.updateMany({
          where: {
            accountId: task.accountId,
            organizationId: task.organizationId,
            groupUrl: urls.length === 1 ? urls[0]! : { in: urls },
          },
          data: { lastPostAt: new Date() },
        });
      }
    }
    if (['MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR'].includes(task.action) && result.ok && data.messageStatus === 'SENT' && typeof data.profileUrl === 'string') {
      const model = (this.prisma as PrismaService & { facebookMessageRecipient?: any }).facebookMessageRecipient;
      if (model) {
        const groupUrl = this.normalizeMessageScopeUrl(typeof payload.groupUrl === 'string' ? payload.groupUrl : typeof payload.postUrl === 'string' ? payload.postUrl : typeof data.postUrl === 'string' ? data.postUrl : '');
        const profileUrl = normalizeFacebookProfileUrl(data.profileUrl);
        await model.upsert({
          where: { organizationId_groupUrl_profileUrl: { organizationId: task.organizationId, groupUrl, profileUrl } },
          create: { organizationId: task.organizationId, accountId: task.accountId, taskId: task.id, groupUrl, profileUrl, displayName: typeof data.displayName === 'string' ? data.displayName : null, status: 'SENT', sentAt: new Date() },
          update: { accountId: task.accountId, taskId: task.id, displayName: typeof data.displayName === 'string' ? data.displayName : undefined, status: 'SENT', sentAt: new Date() },
        });
      }
    }
  }

  private async reserveMessageRecipient(input: { organizationId: string; accountId: string; taskId: string; groupUrl: string; profileUrl: string; displayName?: string }): Promise<boolean> {
    const model = (this.prisma as PrismaService & { facebookMessageRecipient?: any }).facebookMessageRecipient;
    if (!model) return true;
    const groupUrl = this.normalizeMessageScopeUrl(input.groupUrl);
    const profileUrl = normalizeFacebookProfileUrl(input.profileUrl);
    const existing = await model.findUnique({ where: { organizationId_groupUrl_profileUrl: { organizationId: input.organizationId, groupUrl, profileUrl } } });
    if (existing) {
      if (existing.taskId === input.taskId && existing.status === 'RESERVED') return true;
      // A reservation left behind by a crashed worker is reclaimable after an
      // hour; SENT rows are permanent and always excluded.
      if (existing.status === 'RESERVED' && Date.now() - new Date(existing.reservedAt).getTime() > 60 * 60 * 1000) {
        const claimed = await model.updateMany({ where: { id: existing.id, status: 'RESERVED', reservedAt: existing.reservedAt }, data: { accountId: input.accountId, taskId: input.taskId, displayName: input.displayName, reservedAt: new Date() } });
        return claimed.count === 1;
      }
      return false;
    }
    try {
      await model.create({ data: { organizationId: input.organizationId, accountId: input.accountId, taskId: input.taskId, groupUrl, profileUrl, displayName: input.displayName, status: 'RESERVED' } });
      return true;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false;
      throw error;
    }
  }

  private async releaseMessageRecipient(input: { organizationId: string; taskId: string; groupUrl: string; profileUrl: string }): Promise<void> {
    const model = (this.prisma as PrismaService & { facebookMessageRecipient?: any }).facebookMessageRecipient;
    if (!model) return;
    await model.deleteMany({ where: { organizationId: input.organizationId, taskId: input.taskId, groupUrl: this.normalizeMessageScopeUrl(input.groupUrl), profileUrl: normalizeFacebookProfileUrl(input.profileUrl), status: 'RESERVED' } });
  }

  private async reserveTikTokTarget(input: { organizationId: string; accountId: string; taskId: string; action: string; targetKey: string }): Promise<boolean> {
    const model = (this.prisma as PrismaService & { tikTokActionTarget?: any }).tikTokActionTarget;
    const targetKey = normalizeTikTokActionTarget(input.action, input.targetKey);
    if (!model) {
      const existing = await this.prisma.$queryRaw<Array<{ taskId: string | null; status: string }>>(Prisma.sql`
        SELECT "taskId", "status" FROM "TikTokActionTarget"
        WHERE "organizationId" = ${input.organizationId}::uuid
          AND "accountId" = ${input.accountId}::uuid
          AND "action" = ${input.action}
          AND "targetKey" = ${targetKey}
        LIMIT 1
      `);
      if (existing[0]) return existing[0].taskId === input.taskId && existing[0].status === 'RESERVED';
      const inserted = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO "TikTokActionTarget" (
          "id", "organizationId", "accountId", "taskId", "action", "targetKey", "status", "reservedAt", "createdAt", "updatedAt"
        ) VALUES (
          ${randomUUID()}::uuid, ${input.organizationId}::uuid, ${input.accountId}::uuid, ${input.taskId}::uuid,
          ${input.action}, ${targetKey}, 'RESERVED', NOW(), NOW(), NOW()
        )
        ON CONFLICT ("organizationId", "accountId", "action", "targetKey") DO NOTHING
        RETURNING "id"
      `);
      return inserted.length === 1;
    }
    const where = {
      organizationId_accountId_action_targetKey: {
        organizationId: input.organizationId,
        accountId: input.accountId,
        action: input.action,
        targetKey,
      },
    };
    const existing = await model.findUnique({ where });
    if (existing) return existing.taskId === input.taskId && existing.status === 'RESERVED';
    try {
      await model.create({ data: { ...input, targetKey, status: 'RESERVED' } });
      return true;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false;
      throw error;
    }
  }

  private async reserveFacebookTarget(input: { organizationId: string; accountId: string; taskId: string; action: string; targetKey: string }): Promise<boolean> {
    const model = (this.prisma as PrismaService & { facebookActionTarget?: any }).facebookActionTarget;
    const targetKey = normalizeFacebookActionTarget(input.action, input.targetKey);
    if (!model) {
      if (typeof (this.prisma as PrismaService & { $queryRaw?: unknown }).$queryRaw !== 'function') return true;
      const existing = await this.prisma.$queryRaw<Array<{ taskId: string | null; status: string }>>(Prisma.sql`
        SELECT "taskId", "status" FROM "FacebookActionTarget"
        WHERE "organizationId" = ${input.organizationId}::uuid AND "accountId" = ${input.accountId}::uuid
          AND "action" = ${input.action} AND "targetKey" = ${targetKey} LIMIT 1
      `);
      if (existing[0]) return existing[0].taskId === input.taskId && existing[0].status === 'RESERVED';
      const inserted = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        INSERT INTO "FacebookActionTarget" ("id", "organizationId", "accountId", "taskId", "action", "targetKey", "status", "reservedAt", "createdAt", "updatedAt")
        VALUES (${randomUUID()}::uuid, ${input.organizationId}::uuid, ${input.accountId}::uuid, ${input.taskId}::uuid, ${input.action}, ${targetKey}, 'RESERVED', NOW(), NOW(), NOW())
        ON CONFLICT ("organizationId", "accountId", "action", "targetKey") DO NOTHING RETURNING "id"
      `);
      return inserted.length === 1;
    }
    const where = { organizationId_accountId_action_targetKey: { organizationId: input.organizationId, accountId: input.accountId, action: input.action, targetKey } };
    const existing = await model.findUnique({ where });
    if (existing) return existing.taskId === input.taskId && existing.status === 'RESERVED';
    try {
      await model.create({ data: { ...input, targetKey, status: 'RESERVED' } });
      return true;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') return false;
      throw error;
    }
  }

  private async completeFacebookTarget(input: { organizationId: string; accountId: string; taskId: string; action: string; targetKey: string }): Promise<void> {
    const model = (this.prisma as PrismaService & { facebookActionTarget?: any }).facebookActionTarget;
    const targetKey = normalizeFacebookActionTarget(input.action, input.targetKey);
    if (!model) {
      if (typeof (this.prisma as PrismaService & { $executeRaw?: unknown }).$executeRaw !== 'function') return;
      await this.prisma.$executeRaw(Prisma.sql`
        UPDATE "FacebookActionTarget" SET "status" = 'COMPLETED', "completedAt" = NOW(), "updatedAt" = NOW()
        WHERE "organizationId" = ${input.organizationId}::uuid AND "accountId" = ${input.accountId}::uuid
          AND "taskId" = ${input.taskId}::uuid AND "action" = ${input.action} AND "targetKey" = ${targetKey} AND "status" = 'RESERVED'
      `);
      return;
    }
    await model.updateMany({ where: { organizationId: input.organizationId, accountId: input.accountId, taskId: input.taskId, action: input.action, targetKey, status: 'RESERVED' }, data: { status: 'COMPLETED', completedAt: new Date() } });
  }

  private async releaseFacebookTarget(input: { organizationId: string; accountId: string; taskId: string; action: string; targetKey: string }): Promise<void> {
    const model = (this.prisma as PrismaService & { facebookActionTarget?: any }).facebookActionTarget;
    const targetKey = normalizeFacebookActionTarget(input.action, input.targetKey);
    if (!model) {
      if (typeof (this.prisma as PrismaService & { $executeRaw?: unknown }).$executeRaw !== 'function') return;
      await this.prisma.$executeRaw(Prisma.sql`
        DELETE FROM "FacebookActionTarget"
        WHERE "organizationId" = ${input.organizationId}::uuid AND "accountId" = ${input.accountId}::uuid
          AND "taskId" = ${input.taskId}::uuid AND "action" = ${input.action} AND "targetKey" = ${targetKey} AND "status" = 'RESERVED'
      `);
      return;
    }
    await model.deleteMany({ where: { organizationId: input.organizationId, accountId: input.accountId, taskId: input.taskId, action: input.action, targetKey, status: 'RESERVED' } });
  }

  private async completeTikTokTarget(input: { organizationId: string; accountId: string; taskId: string; action: string; targetKey: string }): Promise<void> {
    const model = (this.prisma as PrismaService & { tikTokActionTarget?: any }).tikTokActionTarget;
    if (!model) {
      await this.prisma.$executeRaw(Prisma.sql`
        UPDATE "TikTokActionTarget" SET "status" = 'COMPLETED', "completedAt" = NOW(), "updatedAt" = NOW()
        WHERE "organizationId" = ${input.organizationId}::uuid
          AND "accountId" = ${input.accountId}::uuid
          AND "taskId" = ${input.taskId}::uuid
          AND "action" = ${input.action}
          AND "targetKey" = ${normalizeTikTokActionTarget(input.action, input.targetKey)}
          AND "status" = 'RESERVED'
      `);
      return;
    }
    await model.updateMany({
      where: {
        organizationId: input.organizationId,
        accountId: input.accountId,
        taskId: input.taskId,
        action: input.action,
        targetKey: normalizeTikTokActionTarget(input.action, input.targetKey),
        status: 'RESERVED',
      },
      data: { status: 'COMPLETED', completedAt: new Date() },
    });
  }

  private async releaseTikTokTarget(input: { organizationId: string; accountId: string; taskId: string; action: string; targetKey: string }): Promise<void> {
    const model = (this.prisma as PrismaService & { tikTokActionTarget?: any }).tikTokActionTarget;
    if (!model) {
      await this.prisma.$executeRaw(Prisma.sql`
        DELETE FROM "TikTokActionTarget"
        WHERE "organizationId" = ${input.organizationId}::uuid
          AND "accountId" = ${input.accountId}::uuid
          AND "taskId" = ${input.taskId}::uuid
          AND "action" = ${input.action}
          AND "targetKey" = ${normalizeTikTokActionTarget(input.action, input.targetKey)}
          AND "status" = 'RESERVED'
      `);
      return;
    }
    await model.deleteMany({
      where: {
        organizationId: input.organizationId,
        accountId: input.accountId,
        taskId: input.taskId,
        action: input.action,
        targetKey: normalizeTikTokActionTarget(input.action, input.targetKey),
        status: 'RESERVED',
      },
    });
  }

  private async resolveOrCaptureFailureScreenshot(input: {
    taskId: string;
    taskRunId: string;
    campaignId?: string | null;
    batchId?: string | null;
    reason?: string | null;
    page: ManagedBrowserSession['page'];
    fullPage?: boolean;
  }): Promise<FailureScreenshotMeta | undefined> {
    const errorKey = normalizeFailureErrorKey(input.reason);
    const artifactDelegate = (this.prisma as PrismaService & {
      artifact?: { findMany?: (args: unknown) => Promise<Array<{ id: string; taskId: string; createdAt: Date; task?: { payload?: unknown } | null; taskRun?: { result?: unknown } | null }>> };
    }).artifact;

    if ((input.campaignId || input.batchId) && typeof artifactDelegate?.findMany === 'function') {
      try {
        const existing = await artifactDelegate.findMany({
          where: {
            type: 'FAILURE_SCREENSHOT',
            task: input.campaignId ? { campaignId: input.campaignId } : { batchId: input.batchId! },
          },
          orderBy: { createdAt: 'asc' },
          take: 50,
          select: {
            id: true,
            taskId: true,
            createdAt: true,
            task: { select: { payload: true } },
            taskRun: { select: { result: true } },
          },
        });
        for (const item of existing) {
          const runResult = item.taskRun?.result;
          if (!runResult || typeof runResult !== 'object' || Array.isArray(runResult)) continue;
          const meta = (runResult as { failureScreenshot?: unknown }).failureScreenshot;
          if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
          const metaRecord = meta as Record<string, unknown>;
          if (metaRecord.shared !== true && metaRecord.errorKey === errorKey) {
            return {
              artifactId: item.id,
              shared: true,
              errorKey,
              sourceTaskId: item.taskId,
              ...(extractFailureTargetLabel(item.task?.payload) ? { sourceTarget: extractFailureTargetLabel(item.task?.payload) } : {}),
              capturedAt: (item.createdAt instanceof Date ? item.createdAt : new Date()).toISOString(),
            };
          }
        }
      } catch {
        // Fall through to direct capture if deduplication lookup fails.
      }
    }

    const captureFailure = (this.artifacts as {
      captureFailure?: (
        taskId: string,
        taskRunId: string,
        page: ManagedBrowserSession['page'],
        options?: { fullPage?: boolean; format?: 'png' | 'jpeg'; quality?: number },
      ) => Promise<{ id: string; storageUri: string; createdAt: Date } | void>;
    } | undefined)?.captureFailure;
    if (typeof captureFailure !== 'function') return undefined;

    const captured = await captureFailure.call(
      this.artifacts,
      input.taskId,
      input.taskRunId,
      input.page,
      input.fullPage ? { fullPage: true, format: 'png' } : { fullPage: false, format: 'jpeg', quality: 70 },
    ).catch(() => undefined);
    if (!captured || typeof captured !== 'object' || typeof captured.id !== 'string') return undefined;
    return {
      artifactId: captured.id,
      shared: false,
      errorKey,
      capturedAt: (captured.createdAt instanceof Date ? captured.createdAt : new Date()).toISOString(),
    };
  }

  private normalizeMessageScopeUrl(value: string): string {
    try { return normalizeFacebookGroupUrl(value); }
    catch { return normalizeFacebookPostUrl(value); }
  }
}

export type FailureScreenshotMeta = {
  artifactId: string;
  shared: boolean;
  errorKey: string;
  sourceTaskId?: string;
  sourceTarget?: string;
  capturedAt: string;
};

export function normalizeFailureErrorKey(reason?: string | null): string {
  const normalized = (reason ?? '')
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase()
    .slice(0, 240);
  return normalized || 'unknown_error';
}

export function extractFailureTargetLabel(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const record = payload as Record<string, unknown>;
  for (const field of ['groupName', 'groupUrl', 'postUrl', 'profileUrl', 'username', 'query']) {
    if (typeof record[field] === 'string' && record[field].trim()) return record[field].trim();
  }
  if (Array.isArray(record.videoUrls) && typeof record.videoUrls[0] === 'string' && record.videoUrls[0].trim()) {
    return record.videoUrls[0].trim();
  }
  return undefined;
}

function normalizeTikTokActionTarget(action: string, value: string): string {
  if (action === 'MESSAGE') return value.trim().replace(/^@/, '').toLocaleLowerCase();
  try {
    const url = new URL(value);
    url.hash = '';
    url.search = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return value.trim();
  }
}

function normalizeFacebookActionTarget(action: string, value: string): string {
  if (action === 'MESSAGE') {
    try { return normalizeFacebookProfileUrl(value); }
    catch { return value.trim().toLocaleLowerCase(); }
  }
  if (action === 'POST') {
    const separator = value.indexOf('|');
    const group = separator >= 0 ? value.slice(0, separator) : value;
    const content = separator >= 0 ? value.slice(separator + 1).replace(/\s+/g, ' ').trim() : '';
    try { return `${normalizeFacebookGroupUrl(group)}|${content}`; }
    catch { return `${group.trim()}|${content}`; }
  }
  try {
    return action === 'JOIN' ? normalizeFacebookGroupUrl(value) : normalizeFacebookPostUrl(value);
  } catch {
    return value.trim();
  }
}

function buildTaskReport(
  task: { action: string; payload: unknown },
  result: ActionResult,
  options: { runId?: string } = {},
): Record<string, unknown> | undefined {
  const data = result.data ?? {};
  const existing = data.report;
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) return existing as Record<string, unknown>;
  const payload = task.payload && typeof task.payload === 'object' && !Array.isArray(task.payload)
    ? task.payload as Record<string, unknown>
    : {};
  const completedAt = new Date().toISOString();
  const status = result.ok ? 'SUCCEEDED' : data.sideEffectStarted === true ? 'UNKNOWN' : 'FAILED';
  const entry = (extra: Record<string, unknown> = {}) => ({
    action: task.action,
    status,
    completedAt,
    ...(options.runId ? { runId: options.runId } : {}),
    ...(typeof data.reason === 'string' ? { reason: data.reason } : {}),
    ...extra,
  });

  if (['MESSAGE_FACEBOOK_RECIPIENT', 'MESSAGE_FACEBOOK_REACTOR'].includes(task.action)) {
    const profileUrl = typeof data.profileUrl === 'string' ? data.profileUrl : undefined;
    if (!profileUrl) return undefined;
    return { action: 'MESSAGE', entries: [entry({ profileUrl, ...(typeof data.displayName === 'string' ? { displayName: data.displayName } : {}), ...(typeof data.groupUrl === 'string' ? { groupUrl: data.groupUrl } : {}), ...(typeof data.postUrl === 'string' ? { postUrl: data.postUrl } : {}) })] };
  }
  if (task.action === 'POST_FACEBOOK_GROUP' && Array.isArray(data.groups) && data.groups.length > 0) {
    return {
      action: 'POST',
      entries: data.groups
        .filter((group): group is Record<string, unknown> => Boolean(group && typeof group === 'object' && !Array.isArray(group)))
        .map(group => entry({
          ...(typeof group.groupUrl === 'string' ? { groupUrl: group.groupUrl } : {}),
          ...(typeof group.groupName === 'string' ? { groupName: group.groupName } : {}),
          ...(typeof group.postUrl === 'string' ? { postUrl: group.postUrl } : {}),
          ...(typeof group.publicationStatus === 'string' ? { status: group.publicationStatus } : {}),
          ...(typeof group.crossPosted === 'boolean' ? { crossPosted: group.crossPosted } : {}),
          ...(typeof group.reason === 'string' ? { reason: group.reason } : {}),
        })),
    };
  }
  if (task.action === 'POST_FACEBOOK_GROUP' && typeof data.groupUrl === 'string') {
    return { action: 'POST', entries: [entry({ groupUrl: data.groupUrl, ...(typeof data.postUrl === 'string' ? { postUrl: data.postUrl } : {}), ...(typeof data.publicationStatus === 'string' ? { status: data.publicationStatus } : {}) })] };
  }
  if (task.action === 'JOIN_FACEBOOK_GROUP' && typeof (payload.groupUrl ?? data.groupUrl) === 'string') {
    return { action: 'JOIN', entries: [entry({ groupUrl: (payload.groupUrl ?? data.groupUrl) as string, ...(typeof data.membershipStatus === 'string' ? { status: data.membershipStatus } : {}) })] };
  }
  if (['COMMENT_FACEBOOK_GROUP_POSTS', 'SCAN_FACEBOOK_POST_COMMENTS'].includes(task.action) && Array.isArray(data.posts)) {
    return { action: task.action, entries: data.posts.filter((post): post is Record<string, unknown> => Boolean(post && typeof post === 'object' && !Array.isArray(post))).map(post => entry({ ...post, ...(typeof post.commentStatus === 'string' ? { status: post.commentStatus } : typeof post.postStatus === 'string' ? { status: post.postStatus } : {}) })) };
  }
  if (['COMMENT_FACEBOOK_GROUP_POSTS', 'SCAN_FACEBOOK_POST_COMMENTS', 'REPLY_FACEBOOK_POST_COMMENTS'].includes(task.action) && typeof data.postUrl === 'string') {
    return { action: task.action, entries: [entry({ postUrl: data.postUrl })] };
  }
  if (task.action === 'SYNC_FACEBOOK_GROUPS' && Array.isArray(data.groups)) {
    return { action: 'SYNC', entries: data.groups.filter((group): group is Record<string, unknown> => Boolean(group && typeof group === 'object' && !Array.isArray(group))).map(group => entry({ ...group })) };
  }
  if (task.action === 'MESSAGE_TIKTOK_FOLLOWERS' && typeof payload.username === 'string') {
    return { action: 'MESSAGE', entries: [entry({ username: payload.username })] };
  }
  if (['AUTO_COMMENT_TIKTOK_HOME', 'COMMENT_TIKTOK_VIDEOS', 'REPLY_TIKTOK_COMMENTS', 'LIKE_TIKTOK_COMMENTS'].includes(task.action)) {
    const videoUrls = Array.isArray(payload.videoUrls)
      ? payload.videoUrls.filter((videoUrl): videoUrl is string => typeof videoUrl === 'string')
      : [];
    // AUTO_COMMENT can fail during entry/bootstrap before a concrete video is
    // selected. Still persist one row for this run so retries remain visible
    // instead of leaving the first historical failure as the only detail.
    return { action: task.action, entries: videoUrls.length > 0 ? videoUrls.map(videoUrl => entry({ videoUrl })) : [entry()] };
  }
  return undefined;
}

function extractTaskReport(result: Prisma.JsonValue | null | undefined): Record<string, unknown> | undefined {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return undefined;
  const report = (result as Record<string, unknown>).report;
  return report && typeof report === 'object' && !Array.isArray(report)
    ? report as Record<string, unknown>
    : undefined;
}

function mergeTaskReports(
  previous: Record<string, unknown> | undefined,
  current: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!previous) return current;
  if (!current) return previous;
  const previousEntries = Array.isArray(previous.entries) ? previous.entries : [];
  const currentEntries = Array.isArray(current.entries) ? current.entries : [];
  return {
    action: current.action ?? previous.action,
    entries: [...previousEntries, ...currentEntries],
  };
}

function actionProgressTargetKey(entry: Record<string, unknown>): string | undefined {
  for (const field of ['username', 'videoUrl', 'profileUrl', 'postUrl', 'groupUrl']) {
    if (typeof entry[field] === 'string' && entry[field]) return `${field}:${entry[field]}`;
  }
  return undefined;
}

function redactLog(value: string): string {
  return value
    .slice(0, 4_000)
    .replace(/(authorization|cookie|token|password|secret)(["'\s:=]+)[^\s,;]+/gi, '$1$2[REDACTED]');
}

async function toRuntimeProxy(
  proxy:
    | {
        protocol: 'HTTP' | 'HTTPS' | 'SOCKS5';
        host: string;
        port: number;
        credentialsRef: string | null;
      }
    | null
    | undefined,
  secrets: SecretsService,
): Promise<RuntimeProxy | undefined> {
  if (!proxy) return undefined;
  const credentials = proxy.credentialsRef
    ? await secrets.proxyCredentials(proxy.credentialsRef)
    : undefined;
  return {
    server: `${proxy.protocol.toLowerCase()}://${proxy.host}:${proxy.port.toString()}`,
    username: credentials?.username,
    password: credentials?.password,
  };
}
