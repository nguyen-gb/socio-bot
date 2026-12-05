import { BadGatewayException, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ApiEnvironment } from '../config/environment';

export interface MoreLoginProxyPayload {
  protocol: 'HTTP' | 'HTTPS' | 'SOCKS5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface EnsureMoreLoginProfileInput {
  profileId: string;
  name: string;
  externalProfileId?: string;
  proxy?: MoreLoginProxyPayload;
  locale?: string;
}

interface MoreLoginEnvelope<T = unknown> {
  code?: number;
  msg?: string | null;
  data?: T;
  requestId?: string;
}

const MORELOGIN_QUICK_OS_ID: Record<'windows' | 'macos' | 'linux', number> = {
  windows: 1,
  macos: 2,
  // MoreLogin /api/env/create/quick supports OS IDs 1..4 (Windows/macOS/Android/iOS).
  linux: 1,
};

const MORELOGIN_PROXY_TYPE: Record<'HTTP' | 'HTTPS' | 'SOCKS5', number> = {
  HTTP: 0,
  HTTPS: 1,
  SOCKS5: 2,
};

@Injectable()
export class MoreLoginProvisioningService {
  private readonly browserEngine: string;
  private readonly baseUrl: string;
  private readonly apiToken?: string;
  private readonly osType: 'windows' | 'macos' | 'linux';
  private readonly fetchImpl: typeof fetch = fetch;
  private readonly proxyIdCache = new Map<string, string>();

  constructor(
    @Optional() config?: ConfigService<ApiEnvironment, true>,
  ) {
    this.browserEngine = config?.get('browserEngine', { infer: true }) ?? 'chrome';
    this.baseUrl = (config?.get('moreLoginApiUrl', { infer: true }) ?? 'http://127.0.0.1:40000').replace(/\/+$/, '');
    this.apiToken = config?.get('moreLoginApiToken', { infer: true });
    this.osType = config?.get('moreLoginOsType', { infer: true }) ?? 'windows';
  }

  isEnabled(): boolean {
    return this.browserEngine === 'morelogin';
  }

  async ensureProfile(spec: EnsureMoreLoginProfileInput): Promise<string> {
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
      throw new BadGatewayException(
        `Không tạo được profile trên MoreLogin: ${formatMoreLoginError(response)}`,
      );
    }
    const envId = extractId(response.data, ['envId', 'id']);
    if (!envId) {
      throw new BadGatewayException('MoreLogin tạo profile thành công nhưng không trả về Env ID.');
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

  async clearProfileProxy(envId: string): Promise<void> {
    const response = await this.request('/api/env/update', {
      envId,
      proxyId: 0,
    });
    if (response.code === 0 || response.code === 19039) return;
    throw new BadGatewayException(
      `Không gỡ được proxy khỏi profile MoreLogin ${envId}: ${formatMoreLoginError(response)}`,
    );
  }

  private async ensureProxy(
    profileId: string,
    proxy: MoreLoginProxyPayload,
  ): Promise<{ proxyId: string; cacheKey: string }> {
    const cacheKey = `${proxy.protocol}://${proxy.username ?? ''}:${proxy.password ?? ''}@${proxy.host}:${proxy.port.toString()}`;
    const cached = this.proxyIdCache.get(cacheKey);
    if (cached) return { proxyId: cached, cacheKey };

    const existingId = await this.findExistingProxyId(proxy);
    if (existingId) {
      this.proxyIdCache.set(cacheKey, existingId);
      return { proxyId: existingId, cacheKey };
    }

    const response = await this.request<Record<string, unknown> | string | number>('/api/proxyInfo/add', {
      proxyIp: proxy.host,
      proxyPort: proxy.port,
      proxyType: MORELOGIN_PROXY_TYPE[proxy.protocol],
      proxyProvider: 0,
      proxyName: `socio-${profileId.slice(0, 8)}-${proxy.host}`,
      ...(proxy.username ? { username: proxy.username } : {}),
      ...(proxy.password ? { password: proxy.password } : {}),
      ipMonitor: false,
    });
    if (response.code !== 0) {
      throw new BadGatewayException(
        `Không thêm được proxy sang MoreLogin: ${formatMoreLoginError(response)}`,
      );
    }
    const proxyId = extractId(response.data, ['proxyId', 'id']) ?? await this.findExistingProxyId(proxy);
    if (!proxyId) {
      throw new BadGatewayException('MoreLogin không trả về proxyId sau khi thêm proxy.');
    }
    this.proxyIdCache.set(cacheKey, proxyId);
    return { proxyId, cacheKey };
  }

  private async findExistingProxyId(proxy: MoreLoginProxyPayload): Promise<string | undefined> {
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
      proxy?: MoreLoginProxyPayload;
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

      throw new BadGatewayException(
        `Không cập nhật được profile MoreLogin ${envId}: ${formatMoreLoginError(response)}`,
      );
    }
  }

  private async request<T>(path: string, body: unknown): Promise<MoreLoginEnvelope<T>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.apiToken) {
      headers.Authorization = this.apiToken;
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadGatewayException(
        `Không kết nối được MoreLogin Local API (${this.baseUrl}): ${message}. Hãy kiểm tra app MoreLogin đã mở và bật Local API.`,
      );
    }
    const text = await response.text();
    let parsed: MoreLoginEnvelope<T>;
    try {
      parsed = parseMoreLoginJson<T>(text);
    } catch {
      throw new BadGatewayException(`MoreLogin API trả về lỗi HTTP ${response.status.toString()}: ${text.slice(0, 200)}`);
    }
    if (!response.ok && parsed.code === undefined) {
      throw new BadGatewayException(
        `MoreLogin API trả về HTTP ${response.status.toString()}: ${parsed.msg ?? text.slice(0, 200)}`,
      );
    }
    return parsed;
  }
}

export function parseMoreLoginJson<T = unknown>(text: string): MoreLoginEnvelope<T> {
  // Quote bare 16+ digit integer literals (Snowflake IDs) outside JSON strings
  // before JSON.parse so 64-bit IDs such as 2128856610268319744 are never rounded.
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

export function extractMoreLoginEnvId(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  const externalProfiles = (metadata as Record<string, unknown>).externalProfiles;
  if (!externalProfiles || typeof externalProfiles !== 'object' || Array.isArray(externalProfiles)) return undefined;
  const raw = (externalProfiles as Record<string, unknown>).morelogin;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

export function formatMoreLoginProfileName(
  platform: string,
  username: string | null | undefined,
  profileId: string,
): string {
  const trimmed = username?.trim();
  return trimmed ? `${platform}-${trimmed}` : `socio-${profileId.slice(0, 8)}`;
}

export function toMoreLoginProxy(
  proxy:
    | {
        protocol: 'HTTP' | 'HTTPS' | 'SOCKS5';
        host: string;
        port: number;
        credentialsRef: string | null;
      }
    | null
    | undefined,
  vault: { proxyCredentials(reference: string): { username: string; password: string } },
): MoreLoginProxyPayload | undefined {
  if (!proxy) return undefined;
  const credentials = proxy.credentialsRef ? vault.proxyCredentials(proxy.credentialsRef) : undefined;
  return {
    protocol: proxy.protocol,
    host: proxy.host,
    port: proxy.port,
    ...(credentials ? { username: credentials.username, password: credentials.password } : {}),
  };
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
