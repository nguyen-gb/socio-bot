import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  LoginSessionResult,
  LoginSessionWorkflowInput,
} from '@socio/contracts';
import { isExternalBrowserEngine, withDeadline, type BrowserEngine, type BrowserRuntime, type ManagedBrowserSession } from '@socio/browser-runtime';
import type { Prisma } from '@socio/database';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import type { WorkerEnvironment } from '../config/environment';
import { PrismaService } from '../database/prisma.service';
import { ProfileLeaseService } from '../leases/profile-lease.service';
import { RemoteSessionGateway } from '../remote-session/remote-session.gateway';
import { BROWSER_RUNTIME } from '../runtime/runtime.providers';
import { ProfileSnapshotsService } from '../storage/profile-snapshots.service';
import { WorkerRegistryService } from '../worker-registry/worker-registry.service';
import { SecretsService } from '../secrets/secrets.service';
import { AntiCaptchaService } from '../captcha/anticaptcha.service';
import { initializePlatformSession, isPlatformAuthenticated, isPlatformChallenged, platformHomeUrl, platformSessionStateOrigins, profileExternalBindings, profileFingerprintSettings, profileLoginSettings, proxyLocaleEnvironment, refreshProxyLocaleEnvironment, PLATFORM_LOGIN, type SupportedPlatform } from './platform-login';
export { parseCookieInput } from './platform-login';

@Injectable()
export class LoginSessionActivities {
  private readonly logger = new Logger(LoginSessionActivities.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly leases: ProfileLeaseService,
    private readonly registry: WorkerRegistryService,
    private readonly gateway: RemoteSessionGateway,
    private readonly snapshots: ProfileSnapshotsService,
    private readonly secrets: SecretsService,
    private readonly config: ConfigService<WorkerEnvironment, true>,
    @Inject(BROWSER_RUNTIME) private readonly runtime: BrowserRuntime,
    @Optional() private readonly anticaptcha?: AntiCaptchaService,
  ) {}

  async runInteractiveLoginSession(
    input: LoginSessionWorkflowInput,
  ): Promise<LoginSessionResult> {
    const requestedSession = await this.prisma.browserSession.findUnique({
      where: { id: input.sessionId },
      include: {
        profile: {
          include: {
            account: { include: { proxyBinding: { include: { proxy: true } } } },
          },
        },
      },
    });
    if (!requestedSession || requestedSession.mode !== 'LOGIN') {
      throw ApplicationFailure.nonRetryable(
        'Interactive login session not found',
        'SESSION_NOT_FOUND',
      );
    }

    return this.leases.withLease(requestedSession.profileId, async () => {
      let managed: ManagedBrowserSession | undefined;
      let slotId: string | undefined;
      let completion: LoginSessionResult['status'] | undefined;
      let isExternalEngine = false;
      const complete = (status: LoginSessionResult['status']): LoginSessionResult => { completion = status; return { status }; };
      const activityContext = Context.current();
      const heartbeat = setInterval(() => {
        activityContext.heartbeat({ stage: 'interactive_login', sessionId: input.sessionId });
        void this.prisma.browserSession.updateMany({
          where: { id: input.sessionId, status: { in: ['STARTING', 'RUNNING', 'AUTHENTICATED', 'IDLE', 'CLOSING'] } },
          data: { lastActiveAt: new Date() },
        }).catch(() => undefined);
      }, 10_000);
      try {
        const initial = await this.prisma.browserSession.findUnique({ where: { id: requestedSession.id } });
        if (!initial || initial.status === 'CLOSING' || ['CLOSED', 'CRASHED', 'EXPIRED'].includes(initial.status)) return complete('CLOSED');
        const claimed = await this.prisma.browserSession.updateMany({ where: { id: requestedSession.id, status: 'STARTING' }, data: { workerId: this.registry.workerId } });
        if (claimed.count !== 1) return complete('CLOSED');
        const platform = requestedSession.profile.account.platform as SupportedPlatform;
        const emulateFingerprint = this.config.get('browserFingerprintEmulation', { infer: true });
        const profileFingerprint = emulateFingerprint ? profileFingerprintSettings(requestedSession.profile.metadata) : undefined;
        const profileControlsBrowser = Boolean(profileFingerprint);
        const useFingerprint = Boolean(emulateFingerprint && (!profileControlsBrowser || profileFingerprint?.mode !== 'native'));
        const autoLocale = profileFingerprint?.localeMode === 'auto';
        const profileLocale = profileFingerprint?.localeMode === 'native' ? undefined : profileFingerprint?.locale;
        const assignedProxy = requestedSession.profile.account.proxyBinding?.proxy;
        const savedLocaleEnvironment = proxyLocaleEnvironment(assignedProxy);
        const runtimeProxy = await toRuntimeProxy(assignedProxy, this.secrets);
        const { environment: localeEnvironment, intelligence } = await refreshProxyLocaleEnvironment(runtimeProxy, savedLocaleEnvironment);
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
          this.logger.warn(`Proxy ${assignedProxy.name} network advisory for profile ${requestedSession.profileId}: ipType=${assignedProxy.ipType ?? 'unknown'}, dnsLeak=${String(assignedProxy.dnsLeak ?? false)}`);
        }
        const rawEngine = this.config.get('browserEngine', { infer: true });
        const engine: BrowserEngine = rawEngine === 'fingerprint-chromium' || rawEngine === 'morelogin' || rawEngine === 'adspower'
          ? rawEngine
          : 'chrome';
        isExternalEngine = isExternalBrowserEngine(engine);
        const rawExecutablePath = this.config.get('browserExecutablePath', { infer: true });
        const executablePath = typeof rawExecutablePath === 'string' ? rawExecutablePath : undefined;
        const rawDisableSpoofing = this.config.get('browserFingerprintDisableSpoofing', { infer: true });
        const fingerprintDisableSpoofing = typeof rawDisableSpoofing === 'string' ? rawDisableSpoofing : undefined;
        const externalBindings = profileExternalBindings(requestedSession.profile.metadata);
        const profileName = requestedSession.profile.account.username?.trim()
          ? `${requestedSession.profile.account.platform}-${requestedSession.profile.account.username.trim()}`
          : `socio-${requestedSession.profileId.slice(0, 8)}`;
        if (!isExternalEngine) {
          Context.current().heartbeat({ stage: 'restoring_profile_snapshot' });
          await this.snapshots.restore(requestedSession.profile);
        }
        Context.current().heartbeat({ stage: 'opening_login_browser' });
        managed = await this.runtime.openProfile({
          profileId: requestedSession.profileId,
          ownerId: requestedSession.id,
          proxy: runtimeProxy,
          // The web view is rendered from the remote CDP screencast, so a
          // server does not need a real desktop/X server for manual login.
          // Keep development headed for local debugging, while production
          // uses the same headless policy as campaign execution.
          headless: this.config.get('browserHeadless', { infer: true }),
          engine,
          profileName,
          externalProfileId: isExternalBrowserEngine(engine) ? externalBindings[engine] : undefined,
          onExternalProfileBound: async (provider, externalProfileId) => {
            const currentMetadata = requestedSession.profile.metadata && typeof requestedSession.profile.metadata === 'object' && !Array.isArray(requestedSession.profile.metadata)
              ? (requestedSession.profile.metadata as Record<string, unknown>)
              : {};
            const nextExternal = {
              ...(currentMetadata.externalProfiles && typeof currentMetadata.externalProfiles === 'object' && !Array.isArray(currentMetadata.externalProfiles)
                ? (currentMetadata.externalProfiles as Record<string, unknown>)
                : {}),
              [provider]: externalProfileId,
            };
            await this.prisma.browserProfile.update({
              where: { id: requestedSession.profileId },
              data: { metadata: { ...currentMetadata, externalProfiles: nextExternal } as Prisma.InputJsonObject },
            });
          },
          fingerprintSeed: requestedSession.profile.fingerprintSeed ?? undefined,
          fingerprintDisableSpoofing,
          executablePath,
          channel: this.config.get('browserChannel', { infer: true }),
          // Direct connections use Chrome/server-native locale and timezone.
          locale: undefined,
          timezoneId: undefined,
          localeEnvironment,
          colorScheme: profileControlsBrowser ? undefined : this.config.get('browserColorScheme', { infer: true }),
          viewport: profileControlsBrowser ? undefined : this.config.get('browserViewport', { infer: true }),
          emulateFingerprint: useFingerprint,
          // Keep localeMode available even when the desktop bundle is off so
          // automatic proxy-IP locale still applies to native browser mode.
          fingerprint: profileFingerprint,
          sessionStateOrigins: platformSessionStateOrigins(platform),
        });
        const loginSettings = profileLoginSettings(
          requestedSession.profile.metadata,
        );
        const credentials = loginSettings.credentialsRef
          ? await this.secrets.profileCredentials(loginSettings.credentialsRef)
          : undefined;
        const slot = await this.prisma.workerSlot.findUnique({
          where: {
            workerId_slotIndex: {
              workerId: this.registry.workerId,
              slotIndex: managed.slot,
            },
          },
        });
        if (!slot) {
          throw new Error(`Worker slot ${managed.slot.toString()} is not registered`);
        }
        slotId = slot.id;

        const publicUrl = this.config
          .get('remoteSessionPublicUrl', { infer: true })
          .replace(/\/$/, '');
        await this.prisma.$transaction([
          this.prisma.browserSession.updateMany({
            where: { id: requestedSession.id, status: 'STARTING' },
            data: {
              workerId: this.registry.workerId,
              slotId,
              status: 'RUNNING',
              debugEndpoint: `${publicUrl}/sessions/${requestedSession.id}`,
              lastActiveAt: new Date(),
              lastError: null,
              processId: managed.processId,
            },
          }),
          this.prisma.workerSlot.update({
            where: { id: slotId },
            data: { status: 'RUNNING' },
          }),
          this.prisma.browserProfile.update({
            where: { id: requestedSession.profileId },
            data: { status: 'LEASED' },
          }),
        ]);

        const openedState = await this.prisma.browserSession.findUnique({ where: { id: requestedSession.id } });
        if (openedState?.status !== 'RUNNING') return complete('CLOSED');
        await withDeadline(this.gateway.register(requestedSession.id, managed.page), 10_000, 'Remote browser startup timed out');
        const effectiveLocale = managed.locale ?? (autoLocale ? undefined : profileLocale);
        const localizedHomeUrl = platformHomeUrl(platform, effectiveLocale);
        await withDeadline(initializePlatformSession(managed, platform, credentials, {
          locale: effectiveLocale,
          entryUrl: localizedHomeUrl,
        }), 150_000, 'Login browser initialization timed out');
        if (await isPlatformChallenged(managed, platform)) {
          const captcha = await this.anticaptcha?.trySolveVisibleRecaptcha(managed.page);
          if (captcha?.solved) await cancellableDelay(750);
        }

        await cancellableDelay(1_500);
        let iteration = 0;
        let lastAuthCheckAt = 0;
        let lastCheckedUrl = '';
        let reportedStatus = requestedSession.profile.account.status;
        while (true) {
          Context.current().heartbeat({
            stage: 'waiting_for_interactive_login',
            sessionId: requestedSession.id,
          });

          const state = await this.prisma.browserSession.findUnique({
            where: { id: requestedSession.id },
            select: { status: true, expiresAt: true },
          });
          if (!state || state.status === 'CLOSING' || managed.signal?.aborted) return complete('CLOSED');
          // Closing the original tab or browsing another site must not crash the
          // session or falsely mark a logged-in account as LOGIN_REQUIRED.
          const platformPage = this.gateway.getPlatformPage(requestedSession.id, localizedHomeUrl);
          let status = reportedStatus;
          if (platformPage) {
            const currentUrl = typeof platformPage.url === 'function' ? platformPage.url() : '';
            const now = Date.now();
            const authCheckIntervalMs = currentUrl !== lastCheckedUrl ? 0 : reportedStatus === 'READY' ? 10_000 : 2_000;
            if (iteration === 0 || now - lastAuthCheckAt >= authCheckIntervalMs) {
              lastAuthCheckAt = now;
              lastCheckedUrl = currentUrl;
              const checking = { ...managed, page: platformPage };
              try {
                const authenticated = await withDeadline(isPlatformAuthenticated(checking, platform), 10_000, 'Browser login check timed out');
                if (!authenticated && platform === 'TIKTOK') await this.logTikTokAuthenticationDiagnostics(checking);
                status = authenticated ? 'READY' : await withDeadline(isPlatformChallenged(checking, platform), 5_000, 'Browser challenge check timed out') ? 'CHALLENGED' : 'LOGIN_REQUIRED';
              } catch (error) {
                if (!platformPage.isClosed() && !managed.signal?.aborted) {
                  const message = error instanceof Error ? error.message : String(error);
                  this.logger.warn(`Interactive login status check skipped during navigation: ${message}`);
                }
              }
            }
          }
          if (status !== reportedStatus) {
            await this.prisma.platformAccount.update({
              where: { id: requestedSession.profile.accountId },
              data: { status },
            });
            reportedStatus = status;
          }

          if (state.expiresAt.getTime() <= Date.now()) {
            // Authentication checks above can take seconds; a user may have
            // renewed the session since the earlier read.
            const current = await this.prisma.browserSession.findUnique({
              where: { id: requestedSession.id }, select: { expiresAt: true, status: true },
            });
            if (!current || current.status === 'CLOSING') return complete('CLOSED');
            if (current.expiresAt.getTime() <= Date.now()) return complete('EXPIRED');
          }

          iteration += 1;
          if (iteration % 5 === 0) {
            await this.prisma.browserSession.update({
              where: { id: requestedSession.id },
              data: { lastActiveAt: new Date() },
            });
          }
          await cancellableDelay(1_000);
        }
      } catch (error) {
        const state = await this.prisma.browserSession.findUnique({ where: { id: requestedSession.id } });
        if (['CLOSING', 'CLOSED'].includes(state?.status ?? '')) return complete('CLOSED');
        if (state && state.expiresAt.getTime() <= Date.now()) return complete('EXPIRED');
        const message = error instanceof Error ? error.message : String(error);
        await this.prisma.$transaction([
          this.prisma.browserSession.update({
            where: { id: requestedSession.id },
            data: { status: 'CRASHED', lastError: message, closedAt: new Date() },
          }),
          this.prisma.platformAccount.update({
            where: { id: requestedSession.profile.accountId },
            data: { status: 'ERROR' },
          }),
        ]);
        throw error;
      } finally {
        try {
          await withDeadline(this.gateway.unregister(requestedSession.id), 5_000, 'Remote browser cleanup timed out').catch(() => undefined);
          try {
            await managed?.close();
            if (managed && !isExternalEngine) {
              Context.current().heartbeat({ stage: 'saving_profile_snapshot' });
              await this.snapshots.capture(requestedSession.profileId);
            } else {
              await this.prisma.browserProfile.update({
                where: { id: requestedSession.profileId },
                data: { status: 'AVAILABLE' },
              });
            }
            if (completion) await this.prisma.browserSession.update({ where: { id: requestedSession.id }, data: { status: completion, closedAt: new Date(), lastActiveAt: new Date() } });
          } catch (snapshotError) {
            const message = snapshotError instanceof Error
              ? snapshotError.message
              : String(snapshotError);
            await this.prisma.$transaction([
              this.prisma.browserProfile.update({
                where: { id: requestedSession.profileId },
                data: { status: 'ERROR' },
              }),
              this.prisma.browserSession.update({
                where: { id: requestedSession.id },
                data: { status: 'CRASHED', lastError: `Profile persistence failed: ${message}` },
              }),
              this.prisma.platformAccount.update({
                where: { id: requestedSession.profile.accountId },
                data: { status: 'ERROR' },
              }),
            ]);
            throw snapshotError;
          } finally {
          if (slotId) {
            await this.prisma.workerSlot.update({
              where: { id: slotId },
              data: { status: 'AVAILABLE' },
            });
          }
          }
        } finally {
          clearInterval(heartbeat);
        }
      }
    }, {
      // Opening a login session while a task is finishing is a normal race.
      // Wait for the current owner instead of failing the Temporal workflow in
      // the same millisecond that the Redis lease is observed as busy.
      waitTimeoutMs: requestedSession.expiresAt instanceof Date
        ? Math.max(30_000, requestedSession.expiresAt.getTime() - Date.now())
        : 10 * 60_000,
      onWait: () => Context.current().heartbeat({ stage: 'waiting_profile', sessionId: input.sessionId }),
      isActive: () => this.leases.hasLiveProfileSession(requestedSession.profileId),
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
      this.logger.warn(`TikTok interactive auth check failed: ${JSON.stringify({
        ...pageState,
        cookieNames: cookies.map((cookie: { name: string }) => cookie.name).sort(),
      })}`);
    } catch (error) {
      this.logger.warn(`TikTok interactive auth diagnostics unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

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
) {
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

async function cancellableDelay(milliseconds: number): Promise<void> {
  await Promise.race([
    new Promise<void>((resolve) => setTimeout(resolve, milliseconds)),
    Context.current().cancelled,
  ]);
}
