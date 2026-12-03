import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from 'patchright';
import type { BrowserContext, Page } from 'playwright';
import type { PlatformSession } from '@socio/platform-core';
import { SlotPool, type SlotLease } from './slot-pool';
import { ProfileSessionCookies, type ProfileSessionStateOptions } from './profile-session-cookies';
import { BrowserProcessRegistry, type BrowserProcessRecord } from './browser-process';
import { withDeadline } from './deadline';
import {
  fingerprintLaunchOptions,
  type FingerprintEmulationOverrides,
  installFingerprintEmulation,
  loadFingerprintEmulation,
} from './fingerprint-emulation';
import type { BrowserLocaleEnvironment } from './ip-locale';
import { createProxyRelay, type ActiveProxyRelay } from './local-proxy-relay';

const DEFAULT_EXECUTION_TIMEOUT_MS = 15 * 60_000;

export interface RuntimeProxy {
  server: string;
  username?: string;
  password?: string;
}

export interface BrowserViewport {
  width: number;
  height: number;
}

export type BrowserColorScheme = 'light' | 'dark' | 'no-preference';

export interface OpenProfileOptions {
  profileId: string;
  ownerId?: string;
  proxy?: RuntimeProxy;
  headless?: boolean;
  /** Installed browser channel. Defaults to the demo's Google Chrome Stable. */
  channel?: string;
  locale?: string;
  timezoneId?: string;
  /** Leave unset to follow the host OS preference. */
  colorScheme?: BrowserColorScheme;
  /** Enable the saved per-profile browser-environment/fingerprint bundle. */
  emulateFingerprint?: boolean;
  /** Profile-level fingerprint settings loaded from BrowserProfile.metadata. */
  fingerprint?: FingerprintEmulationOverrides;
  /** Locale environment saved by the proxy's successful health check. */
  localeEnvironment?: BrowserLocaleEnvironment;
  /** `null` follows the native browser window size, like a normal Chrome window. */
  viewport?: BrowserViewport | null;
  slotTimeoutMs?: number;
  recordHarPath?: string;
  executionTimeoutMs?: number;
  /** Keep the session alive until the caller has persisted the task result. */
  closeOnComplete?: boolean;
  /** Use a clean, non-persistent user-data directory and remove it on close. */
  ephemeral?: boolean;
  /** Send the standard Do Not Track preference without changing browser identity. */
  privacyMode?: boolean;
  /** Explicit first-party origins whose browser storage may be persisted with the session. */
  sessionStateOrigins?: readonly string[];
  /** Keep tab-scoped sessionStorage only for an explicitly compatible app. */
  persistSessionStorage?: boolean;
}

export interface ManagedBrowserSession extends PlatformSession {
  context: BrowserContext;
  page: Page;
  slot: number;
  processId?: number;
  signal?: AbortSignal;
  locale?: string;
  timezoneId?: string;
  close(): Promise<void>;
}

interface ActiveSession {
  context: BrowserContext;
  profilePath: string;
  ephemeral: boolean;
  ownerId?: string;
  identity: object;
  lease: SlotLease;
  promise: Promise<ManagedBrowserSession>;
  closing?: Promise<void>;
  record: BrowserProcessRecord;
  abort: AbortController;
  forcing?: Promise<void>;
  /** Set immediately before an intentional context.close() call. */
  contextCloseRequested?: boolean;
  persistenceAbort: AbortController;
  sessionState: ProfileSessionStateOptions;
  processWatchdog?: ReturnType<typeof setInterval>;
  relay?: ActiveProxyRelay;
}

export class BrowserRuntime {
  private readonly slots: SlotPool;
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly cookies: ProfileSessionCookies;
  private readonly processes: BrowserProcessRegistry;
  private readonly opening = new Map<string, Promise<ManagedBrowserSession>>();

  constructor(
    private readonly profileRoot: string,
    capacity: number,
    encryptionKey: Buffer,
    private readonly closeTimeoutMs = 8_000,
  ) {
    this.slots = new SlotPool(capacity);
    this.cookies = new ProfileSessionCookies(encryptionKey);
    this.processes = new BrowserProcessRegistry(profileRoot);
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  async openProfile(options: OpenProfileOptions): Promise<ManagedBrowserSession> {
    const current = this.sessions.get(options.profileId);
    if (current) {
      if (options.ownerId && current.ownerId !== options.ownerId) throw new Error('Browser belongs to another session');
      return current.promise;
    }
    const pending = this.opening.get(options.profileId);
    if (pending) return pending;
    const promise = this.launch(options);
    this.opening.set(options.profileId, promise);
    try { return await promise; }
    finally { this.opening.delete(options.profileId); }
  }

  private async launch(options: OpenProfileOptions): Promise<ManagedBrowserSession> {
    const lease = await this.slots.acquire(options.slotTimeoutMs);
    const profilePath = resolve(this.profileRoot, options.profileId);
    // A complete persistent profile already contains IndexedDB/OPFS and other
    // durable browser state. Only use Playwright's destructive structured-state
    // restore when recovery is genuinely sidecar-only (for example after a
    // profile directory was lost but session-cookies.enc survived).
    const restoreStructuredOriginState = await isSidecarOnlyProfile(profilePath);
    let context: BrowserContext | undefined;
    let record: BrowserProcessRecord | undefined;
    let sessionLocale: BrowserLocaleEnvironment | undefined;
    let relay: ActiveProxyRelay | undefined;
    try {
      await mkdir(profilePath, { recursive: true });
      record = await this.processes.begin(options.profileId, options.ownerId);
      relay = await createProxyRelay(options.proxy);
      const effectiveProxy = relay?.proxy;
      await prepareProxyProfilePreferences(profilePath, Boolean(effectiveProxy));
      const localeEnvironment = options.localeEnvironment;
      sessionLocale = localeEnvironment;
      const effectiveFingerprint = localeEnvironment
        ? {
          ...(options.fingerprint ?? { mode: 'auto' as const }),
          authoritativeLocale: true,
          localeMode: 'configured' as const,
          locale: localeEnvironment.locale,
          languages: localeEnvironment.languages,
          timezoneId: localeEnvironment.timezoneId,
        }
        : options.fingerprint?.localeMode === 'auto'
          ? { ...options.fingerprint, localeMode: 'native' as const }
          : options.fingerprint;
      const fingerprint = options.emulateFingerprint
        ? await loadFingerprintEmulation(profilePath, {
          locale: localeEnvironment?.locale ?? options.locale,
          timezoneId: localeEnvironment?.timezoneId ?? options.timezoneId,
          viewport: options.viewport,
          colorScheme: options.colorScheme,
        }, effectiveFingerprint)
        : undefined;
      const viewport = options.viewport ?? null;
      const headless = options.headless ?? true;
      const launchArgs = [
        `--socio-session-token=${record.token}`,
        ...buildProxyLaunchArgs(effectiveProxy),
        // With viewport:null, this gives headed local runs the same initial
        // window behavior as a manually opened Chrome window. It is not
        // used in headless/container runs.
        ...(!headless ? ['--start-maximized'] : []),
      ];
      const geolocation = localeEnvironment?.latitude != null && localeEnvironment?.longitude != null
        ? { latitude: localeEnvironment.latitude, longitude: localeEnvironment.longitude }
        : undefined;
      context = await chromium.launchPersistentContext(profilePath, {
        args: launchArgs,
        timeout: 45_000,
        headless,
        channel: options.channel ?? 'chrome',
        // Patchright otherwise adds --no-sandbox by default. Keep the real
        // Chromium sandbox enabled so headed Chrome does not show the
        // unsupported command-line flag warning and retains normal isolation.
        chromiumSandbox: true,
        // Match the demo's browser-context environment. When emulation is
        // enabled, the saved per-profile bundle below overrides this baseline.
        viewport,
        ...(viewport ? { deviceScaleFactor: 1 } : {}),
        isMobile: false,
        hasTouch: false,
        // Leave color scheme and reduced-motion preferences to the host OS,
        // matching a normal Chrome launch instead of emulating a fixed theme.
        locale: localeEnvironment?.locale ?? options.locale,
        timezoneId: localeEnvironment?.timezoneId ?? options.timezoneId,
        ...(geolocation ? { geolocation } : {}),
        colorScheme: options.colorScheme,
        bypassCSP: fingerprint?.mode === 'custom',
        ...(fingerprint ? fingerprintLaunchOptions(fingerprint) : {}),
        // Do not inject a DNT header. Chrome does not send it by default, and
        // forcing a privacy header makes the anonymous search profile less
        // like an ordinary user-created Chrome profile without reliably
        // preventing tracking.
        proxy: effectiveProxy,
        recordHar: options.recordHarPath
          ? { path: options.recordHarPath, content: 'omit', mode: 'minimal' }
          : undefined,
      }) as unknown as BrowserContext;
      if (fingerprint) await installFingerprintEmulation(context, fingerprint, profilePath);
      await this.processes.identify(record);
      context.setDefaultTimeout(15_000);
      context.setDefaultNavigationTimeout(45_000);
      if (!options.ephemeral) {
        await withDeadline(
          this.cookies.restore(profilePath, options.profileId, context, {
            stateOrigins: options.sessionStateOrigins,
            persistSessionStorage: options.persistSessionStorage,
            restoreStructuredOriginState,
          }),
          10_000,
          'Cookie restore timed out',
        );
      }
    } catch (error) {
      try {
        if (record) await this.processes.terminate(record);
      } finally {
        await relay?.close().catch(() => undefined);
        lease.release();
        if (options.ephemeral) await this.removeEphemeralProfile(profilePath);
      }
      throw error;
    }

    if (!context || !record) throw new Error('Browser process was not created');
    const abort = new AbortController();
    const identity = {};
    const promise = this.createManagedSession(options.profileId, context, lease, record, identity, abort, sessionLocale);
    const active: ActiveSession = {
      context,
      profilePath,
      ephemeral: options.ephemeral === true,
      ownerId: options.ownerId,
      identity,
      lease,
      promise,
      record,
      abort,
      persistenceAbort: new AbortController(),
      sessionState: {
        stateOrigins: options.sessionStateOrigins,
        persistSessionStorage: options.persistSessionStorage,
      },
      relay,
    };
    this.sessions.set(options.profileId, active);
    active.processWatchdog = setInterval(() => {
      void this.watchProcess(options.profileId, active);
    }, 2_500);
    active.processWatchdog.unref?.();
    context.once('close', () => {
      abort.abort(new Error('Browser was closed'));
      const active = this.sessions.get(options.profileId);
      // A context can disappear while a graceful close is blocked in cookie
      // persistence. Escalate immediately unless this close event was caused
      // by our own intentional context.close() call.
      if (active && !active.contextCloseRequested && !active.forcing) {
        void this.forceCloseProfile(options.profileId, options.ownerId).catch(() => undefined);
      }
    });
    try { return await promise; }
    catch (error) { await this.forceCloseProfile(options.profileId, options.ownerId); throw error; }
  }

  async withProfile<T>(
    options: OpenProfileOptions,
    callback: (session: ManagedBrowserSession) => Promise<T>,
  ): Promise<T> {
    const session = await this.openProfile(options);
    let onAbort: (() => void) | undefined;
    try {
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(session.signal?.reason ?? new Error('Browser closed'));
        session.signal?.addEventListener('abort', onAbort, { once: true });
        if (session.signal?.aborted) onAbort();
      });
      return await withDeadline(Promise.race([callback(session), aborted]), options.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS, 'Browser task timed out; browser will be terminated');
    } finally {
      if (onAbort) session.signal?.removeEventListener('abort', onAbort);
      if (options.closeOnComplete !== false) await session.close();
    }
  }

  async closeProfile(profileId: string, ownerId?: string): Promise<void> {
    const active = this.sessions.get(profileId);
    if (!active) {
      const pending = this.opening.get(profileId);
      if (pending) { await pending.catch(() => undefined); return this.closeProfile(profileId, ownerId); }
      return;
    }
    if (ownerId && active.ownerId !== ownerId) return;
    if (active.forcing) return active.forcing;
    if (!active.closing) {
      active.abort.abort(new Error('Browser is closing'));
      active.closing = (async () => {
        try {
          await withDeadline((async () => {
            if (!active.ephemeral) {
              await this.cookies.save(
                active.profilePath,
                profileId,
                active.context,
                active.persistenceAbort.signal,
                active.sessionState,
              );
            }
            active.contextCloseRequested = true;
            await active.context.close();
            // Playwright normally closes the persistent context's Chromium
            // tree. Verify the exact managed process as well so a crashed
            // root/child cannot leave a profile lock for the next run.
            await this.processes.terminate(active.record);
            if (active.ephemeral) await this.removeEphemeralProfile(active.profilePath);
          })(), this.closeTimeoutMs, 'Browser close timed out');
          if (active.record) await this.processes.forget(active.record);
          this.release(profileId, active);
        } catch {
          await this.forceCloseProfile(profileId, active.ownerId ?? ownerId);
        }
      })();
    }
    await active.closing;
  }

  async forceCloseProfile(profileId: string, ownerId?: string): Promise<void> {
    const active = this.sessions.get(profileId);
    if (!active) {
      // Do not race an in-progress launch; its own startup timeout is bounded.
      const pending = this.opening.get(profileId);
      if (pending) {
        await withDeadline(pending.catch(() => undefined), this.forceCloseTimeoutMs, 'Browser launch close timed out').catch(() => undefined);
        const current = this.sessions.get(profileId);
        if (current) return this.forceCloseProfile(profileId, ownerId);
      }
      await withDeadline(this.processes.recover(profileId, ownerId), this.forceCloseTimeoutMs, 'Browser recovery timed out').catch(() => undefined);
      return;
    }
    if (ownerId && active.ownerId !== ownerId) return;
    if (!active.forcing) active.forcing = (async () => {
      active.abort.abort(new Error('Browser was force closed'));
      active.persistenceAbort.abort(new Error('Browser session state save cancelled'));
      // Force-close is deliberately bounded. The browser may already be
      // gone, or Windows process inspection/taskkill may be unavailable; in
      // either case callers must not keep a worker session in CLOSING forever.
      await withDeadline(this.processes.terminate(active.record), this.forceCloseTimeoutMs, 'Browser termination timed out').catch(() => undefined);
      if (active.ephemeral) {
        await withDeadline(this.removeEphemeralProfile(active.profilePath), this.forceCloseTimeoutMs, 'Ephemeral profile cleanup timed out').catch(() => undefined);
      }
      this.release(profileId, active);
    })();
    try { await active.forcing; }
    catch (error) { active.forcing = undefined; throw error; }
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled(
      [...this.sessions.keys()].map((profileId) => this.closeProfile(profileId)),
    );
  }

  private async createManagedSession(
    profileId: string,
    context: BrowserContext,
    lease: SlotLease,
    record: BrowserProcessRecord,
    identity: object,
    abort: AbortController,
    localeEnvironment?: BrowserLocaleEnvironment,
  ): Promise<ManagedBrowserSession> {
    const pages = context.pages();
    const page = pages[0] ?? (await withDeadline(context.newPage(), 10_000, 'Browser page startup timed out'));

    return {
      context,
      page,
      profileId,
      slot: lease.slot,
      processId: record.pid,
      signal: abort.signal,
      locale: localeEnvironment?.locale,
      timezoneId: localeEnvironment?.timezoneId,
      close: () => {
        const active = this.sessions.get(profileId);
        return active?.identity === identity
          ? this.closeProfile(profileId, active.ownerId)
          : Promise.resolve();
      },
    };
  }

  private release(profileId: string, expected: ActiveSession): void {
    const active = this.sessions.get(profileId);
    if (!active || active !== expected) return;
    if (active.processWatchdog) clearInterval(active.processWatchdog);
    this.sessions.delete(profileId);
    if (active.relay) {
      void active.relay.close().catch(() => undefined);
    }
    active.lease.release();
  }

  private async watchProcess(profileId: string, expected: ActiveSession): Promise<void> {
    const active = this.sessions.get(profileId);
    if (!active || active !== expected || active.forcing) return;
    try {
      const alive = await this.processes.isAlive(active.record);
      if (alive === false) {
        const error = new Error('Managed Chromium process exited unexpectedly');
        active.abort.abort(error);
        await this.forceCloseProfile(profileId, active.ownerId);
      }
    } catch {
      // Process inspection is best-effort. The normal Playwright close event
      // and task deadline remain the fallback when inspection is unavailable.
    }
  }

  private async removeEphemeralProfile(profilePath: string): Promise<void> {
    await rm(profilePath, { recursive: true, force: true });
  }

  /**
   * Graceful close is intentionally short, but Windows process enumeration
   * and taskkill can each need several seconds. Never release a profile while
   * that exact browser tree is still being terminated.
   */
  private get forceCloseTimeoutMs(): number {
    return Math.max(this.closeTimeoutMs, 15_000);
  }
}

async function isSidecarOnlyProfile(profilePath: string): Promise<boolean> {
  try {
    const entries = await readdir(profilePath, { withFileTypes: true });
    return entries.length > 0
      && entries.every((entry) => entry.isFile() && entry.name === 'session-cookies.enc');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function buildProxyLaunchArgs(proxy?: RuntimeProxy): string[] {
  if (!proxy) return [];
  let host: string;
  try {
    host = new URL(proxy.server).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return [
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      '--enforce-webrtc-ip-permission-check',
      '--disable-dns-prefetching',
    ];
  }
  return [
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--enforce-webrtc-ip-permission-check',
    `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${host}`,
    '--disable-dns-prefetching',
  ];
}

function asPlainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export async function prepareProxyProfilePreferences(profilePath: string, hasProxy: boolean): Promise<void> {
  if (!hasProxy) return;
  const defaultDir = join(profilePath, 'Default');
  const preferencesPath = join(defaultDir, 'Preferences');
  await mkdir(defaultDir, { recursive: true });
  let existing: Record<string, unknown> = {};
  try {
    const raw = await readFile(preferencesPath, 'utf8');
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      existing = parsed as Record<string, unknown>;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  const updated: Record<string, unknown> = {
    ...existing,
    dns_over_https: { ...asPlainObject(existing.dns_over_https), mode: 'off' },
    net: { ...asPlainObject(existing.net), network_prediction_options: 2 },
    webrtc: { ...asPlainObject(existing.webrtc), ip_handling_policy: 'disable_non_proxied_udp' },
  };
  const temporary = join(defaultDir, `Preferences.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(updated), { mode: 0o600 });
    await rename(temporary, preferencesPath);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}
