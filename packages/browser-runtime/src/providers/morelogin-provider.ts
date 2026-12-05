import {
  parseProxyUrl,
  resolveCdpEndpoint,
  type AntidetectBrowserProvider,
  type MoreLoginProviderConfig,
  type ProviderHealthCheckResult,
  type ProviderProfileSpec,
  type ProviderStartOptions,
  type ProviderStartResult,
} from './antidetect-provider';

interface MoreLoginEnvelope<T = unknown> {
  code?: number;
  msg?: string | null;
  data?: T;
  requestId?: string;
}

const DEFAULT_MORELOGIN_URL = 'http://127.0.0.1:40000';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_START_TIMEOUT_MS = 90_000;

const MORELOGIN_QUICK_OS_ID: Record<NonNullable<MoreLoginProviderConfig['osType']>, number> = {
  windows: 1,
  macos: 2,
  // MoreLogin /api/env/create/quick supports OS IDs 1..4 (Windows/macOS/Android/iOS).
  linux: 1,
};

const MORELOGIN_PROXY_TYPE: Record<'http' | 'https' | 'socks5', number> = {
  http: 0,
  https: 1,
  socks5: 2,
};

export class MoreLoginProvider implements AntidetectBrowserProvider {
  readonly name = 'morelogin' as const;
  private readonly baseUrl: string;
  private readonly apiToken?: string;
  private readonly osType: NonNullable<MoreLoginProviderConfig['osType']>;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly proxyIdCache = new Map<string, string>();

  constructor(config: MoreLoginProviderConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_MORELOGIN_URL).replace(/\/+$/, '');
    this.apiToken = config.apiToken?.trim() || undefined;
    this.osType = config.osType ?? 'windows';
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async healthCheck(): Promise<ProviderHealthCheckResult> {
    try {
      const response = await this.request('/api/env/page', { pageNo: 1, pageSize: 1 });
      if (response.code === 0) {
        return { ok: true, message: response.msg || 'MoreLogin Local API ready' };
      }
      return { ok: false, message: response.msg || `MoreLogin error code ${String(response.code)}` };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async ensureProfile(spec: ProviderProfileSpec): Promise<string> {
    let proxyId: string | undefined;
    let proxyCacheKey: string | undefined;
    if (spec.proxy) {
      const resolved = await this.ensureProxy(spec.profileId, spec.proxy);
      proxyId = resolved.proxyId;
      proxyCacheKey = resolved.cacheKey;
    }

    if (spec.externalProfileId) {
      if (proxyId && spec.proxy && proxyCacheKey) {
        await this.updateProfile(spec.externalProfileId, {
          profileId: spec.profileId,
          proxyId,
          proxyCacheKey,
          proxy: spec.proxy,
        });
      }
      return spec.externalProfileId;
    }

    const osId = MORELOGIN_QUICK_OS_ID[this.osType] ?? MORELOGIN_QUICK_OS_ID.windows;
    const response = await this.request<Record<string, unknown> | string | number | Array<string | number>>('/api/env/create/quick', {
      browserTypeId: 1,
      operatorSystemId: osId,
      quantity: 1,
      groupId: 0,
    });
    if (response.code !== 0) {
      throw new Error(`MoreLogin create profile failed: ${formatMoreLoginError(response)}`);
    }
    const envId = extractId(response.data, ['envId', 'id']);
    if (!envId) {
      throw new Error('MoreLogin create profile succeeded without returning envId');
    }
    await this.updateProfile(envId, {
      profileId: spec.profileId,
      envName: spec.name.slice(0, 100),
      proxyId,
      proxyCacheKey,
      proxy: spec.proxy,
    });
    return envId;
  }

  async clearProfileProxy(externalProfileId: string): Promise<void> {
    const response = await this.request('/api/env/update', {
      envId: externalProfileId,
      proxyId: 0,
    });
    if (response.code === 0 || response.code === 19039) return;
    throw new Error(`MoreLogin clear profile proxy failed: ${formatMoreLoginError(response)}`);
  }

  async startProfile(options: ProviderStartOptions): Promise<ProviderStartResult> {
    const response = await this.request<{
      envId?: string | number;
      debugPort?: string | number;
      ws?: { devtools?: string; puppeteer?: string };
    }>('/api/env/start', {
      envId: options.externalProfileId,
      isHeadless: Boolean(options.headless),
      closeCheckIPPage: true,
    }, Math.max(this.requestTimeoutMs, DEFAULT_START_TIMEOUT_MS));
    if (response.code !== 0) {
      throw new Error(`MoreLogin start profile failed: ${formatMoreLoginError(response)}`);
    }
    const data = response.data;
    const rawEndpoint = data?.ws?.devtools ?? data?.ws?.puppeteer ?? data?.debugPort;
    if (rawEndpoint === undefined || rawEndpoint === null || rawEndpoint === '') {
      throw new Error('MoreLogin start profile did not return debugPort or ws.devtools');
    }
    const parsedDebugPort = data?.debugPort !== undefined ? Number(data.debugPort) : undefined;
    return {
      externalProfileId: options.externalProfileId,
      cdpEndpoint: resolveCdpEndpoint(rawEndpoint, this.baseUrl),
      ...(parsedDebugPort && Number.isInteger(parsedDebugPort) ? { debugPort: parsedDebugPort } : {}),
    };
  }

  async stopProfile(externalProfileId: string): Promise<void> {
    const response = await this.request('/api/env/close', { envId: externalProfileId });
    if (response.code === 0) return;
    const msg = (response.msg ?? '').toLowerCase();
    // Treat already-closed/not-running profiles as idempotent closes.
    if (msg.includes('not running') || msg.includes('not start') || msg.includes('closed') || msg.includes('already')) {
      return;
    }
    throw new Error(`MoreLogin close profile failed: ${formatMoreLoginError(response)}`);
  }

  async isProfileActive(externalProfileId: string): Promise<boolean | undefined> {
    try {
      const response = await this.request<string | number | { status?: unknown }>('/api/env/status', {
        envId: externalProfileId,
      });
      if (response.code !== 0) return undefined;
      const rawStatus = typeof response.data === 'object' && response.data !== null
        ? response.data.status
        : response.data;
      if (typeof rawStatus === 'number') {
        if (rawStatus === 1) return true;
        if (rawStatus === 0) return false;
      }
      if (typeof rawStatus === 'string') {
        const normalized = rawStatus.trim().toLowerCase();
        if (['running', 'active', 'started', 'open', '1', 'true'].includes(normalized)) return true;
        if (['stopped', 'inactive', 'closed', 'off', '0', 'false'].includes(normalized)) return false;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async ensureProxy(
    profileId: string,
    proxy: { server: string; username?: string; password?: string },
  ): Promise<{ proxyId: string; cacheKey: string }> {
    const parsed = parseProxyUrl(proxy);
    const cacheKey = `${parsed.protocol}://${parsed.username ?? ''}:${parsed.password ?? ''}@${parsed.host}:${parsed.port.toString()}`;
    const cached = this.proxyIdCache.get(cacheKey);
    if (cached) return { proxyId: cached, cacheKey };

    const existingId = await this.findExistingProxyId({
      host: parsed.host,
      port: parsed.port,
      protocol: parsed.protocol,
      username: parsed.username,
      password: parsed.password,
    });
    if (existingId) {
      this.proxyIdCache.set(cacheKey, existingId);
      return { proxyId: existingId, cacheKey };
    }

    const response = await this.request<Record<string, unknown> | string | number>('/api/proxyInfo/add', {
      proxyIp: parsed.host,
      proxyPort: parsed.port,
      proxyType: MORELOGIN_PROXY_TYPE[parsed.protocol],
      proxyProvider: 0,
      proxyName: `socio-${profileId.slice(0, 8)}-${parsed.host}`,
      ...(parsed.username ? { username: parsed.username } : {}),
      ...(parsed.password ? { password: parsed.password } : {}),
      ipMonitor: false,
    });
    if (response.code !== 0) {
      throw new Error(`MoreLogin add proxy failed: ${formatMoreLoginError(response)}`);
    }
    const proxyId = extractId(response.data, ['proxyId', 'id']) ?? await this.findExistingProxyId({
      host: parsed.host,
      port: parsed.port,
      protocol: parsed.protocol,
      username: parsed.username,
      password: parsed.password,
    });
    if (!proxyId) {
      throw new Error('MoreLogin add proxy succeeded without returning proxyId');
    }
    this.proxyIdCache.set(cacheKey, proxyId);
    return { proxyId, cacheKey };
  }

  private async findExistingProxyId(proxy: {
    host: string;
    port: number;
    protocol: 'http' | 'https' | 'socks5';
    username?: string;
    password?: string;
  }): Promise<string | undefined> {
    try {
      const response = await this.request<{
        dataList?: Array<{
          id?: string | number;
          proxyIp?: string;
          proxyPort?: string | number;
          proxyType?: number;
          username?: string | null;
          password?: string | null;
        }>;
      }>('/api/proxyInfo/page', { pageNo: 1, pageSize: 100 });
      if (response.code !== 0) return undefined;
      const expectedType = MORELOGIN_PROXY_TYPE[proxy.protocol];
      const match = response.data?.dataList?.find((item) =>
        String(item.proxyIp ?? '') === proxy.host
        && Number(item.proxyPort) === proxy.port
        && Number(item.proxyType) === expectedType
        && String(item.username ?? '') === (proxy.username ?? '')
        && (!proxy.password || typeof item.password !== 'string' || item.password === proxy.password),
      );
      return match?.id !== undefined && match?.id !== null ? String(match.id) : undefined;
    } catch {
      return undefined;
    }
  }

  private async updateProfile(
    envId: string,
    options: {
      profileId: string;
      envName?: string;
      proxyId?: string;
      proxyCacheKey?: string;
      proxy?: { server: string; username?: string; password?: string };
    },
  ): Promise<void> {
    let envName = options.envName?.trim() || undefined;
    let proxyId = options.proxyId;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await this.request('/api/env/update', {
        envId,
        ...(envName ? { envName } : {}),
        ...(proxyId ? { proxyId } : {}),
      });
      if (response.code === 0) return;

      if (response.code === 19001 && envName && !envName.endsWith(`-${options.profileId.slice(0, 8)}`)) {
        envName = `${envName.slice(0, 88)}-${options.profileId.slice(0, 8)}`;
        continue;
      }

      if (response.code === 19106 && options.proxy && options.proxyCacheKey) {
        this.proxyIdCache.delete(options.proxyCacheKey);
        const refreshed = await this.ensureProxy(options.profileId, options.proxy);
        proxyId = refreshed.proxyId;
        continue;
      }

      throw new Error(`MoreLogin update profile failed: ${formatMoreLoginError(response)}`);
    }
  }

  private async request<T>(
    path: string,
    body: unknown,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<MoreLoginEnvelope<T>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiToken) {
      headers.Authorization = this.apiToken;
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    let parsed: MoreLoginEnvelope<T>;
    try {
      parsed = parseMoreLoginJson<T>(text);
    } catch {
      throw new Error(`MoreLogin HTTP ${response.status.toString()}: ${text.slice(0, 200)}`);
    }
    if (!response.ok && parsed.code === undefined) {
      throw new Error(`MoreLogin HTTP ${response.status.toString()}: ${parsed.msg ?? text.slice(0, 200)}`);
    }
    return parsed;
  }
}

export function parseMoreLoginJson<T = unknown>(text: string): MoreLoginEnvelope<T> {
  // Quote bare 16+ digit integer literals (Snowflake IDs) outside JSON strings
  // before JSON.parse so 64-bit IDs are never rounded to float precision.
  const safeJson = text.replace(
    /"(?:\\.|[^"\\])*"|([:\[,]\s*)(\d{16,})(?=\s*[,}\]])/g,
    (match, prefix?: string, digits?: string) => (digits ? `${prefix}"${digits}"` : match),
  );
  return JSON.parse(safeJson) as MoreLoginEnvelope<T>;
}

function formatMoreLoginError(response: MoreLoginEnvelope): string {
  const base = response.msg || `code ${String(response.code)}`;
  const meta = [`code=${String(response.code)}`];
  if (response.requestId) meta.push(`requestId=${response.requestId}`);
  return `${base} (${meta.join(', ')})`;
}

function extractId(data: unknown, keys: readonly string[]): string | undefined {
  if (Array.isArray(data)) {
    return data.length > 0 ? extractId(data[0], keys) : undefined;
  }
  if (typeof data === 'string' && data.trim()) return data.trim();
  if (typeof data === 'number' && Number.isFinite(data)) return String(data);
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    if (Array.isArray(record.dataList) && record.dataList.length > 0) {
      const fromList = extractId(record.dataList[0], keys);
      if (fromList) return fromList;
    }
    for (const key of keys) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
      if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    }
  }
  return undefined;
}
