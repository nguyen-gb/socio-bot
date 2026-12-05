import {
  parseProxyUrl,
  resolveCdpEndpoint,
  type AdsPowerProviderConfig,
  type AntidetectBrowserProvider,
  type ProviderHealthCheckResult,
  type ProviderProfileSpec,
  type ProviderStartOptions,
  type ProviderStartResult,
} from './antidetect-provider';

interface AdsPowerEnvelope<T = unknown> {
  code?: number;
  msg?: string;
  data?: T;
}

const DEFAULT_ADSPOWER_URL = 'http://127.0.0.1:50325';
const DEFAULT_TIMEOUT_MS = 30_000;

export class AdsPowerProvider implements AntidetectBrowserProvider {
  readonly name = 'adspower' as const;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly groupId: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(config: AdsPowerProviderConfig = {}) {
    this.baseUrl = (config.baseUrl ?? DEFAULT_ADSPOWER_URL).replace(/\/+$/, '');
    this.apiKey = config.apiKey?.trim() || undefined;
    this.groupId = config.groupId?.trim() || '0';
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async healthCheck(): Promise<ProviderHealthCheckResult> {
    try {
      const response = await this.get('/status');
      if (response.code === 0) {
        return { ok: true, message: response.msg || 'AdsPower Local API ready' };
      }
      return { ok: false, message: response.msg || `AdsPower error code ${String(response.code)}` };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async ensureProfile(spec: ProviderProfileSpec): Promise<string> {
    const proxyConfig = spec.proxy ? buildAdsPowerProxyConfig(spec.proxy) : undefined;

    if (spec.externalProfileId) {
      if (proxyConfig) {
        const response = await this.post('/api/v1/user/update', {
          user_id: spec.externalProfileId,
          user_proxy_config: proxyConfig,
        });
        if (response.code !== 0) {
          throw new Error(`AdsPower update profile proxy failed: ${response.msg ?? `code ${String(response.code)}`}`);
        }
      }
      return spec.externalProfileId;
    }

    const response = await this.post<{ id?: string }>('/api/v1/user/create', {
      name: spec.name,
      group_id: this.groupId,
      user_proxy_config: proxyConfig ?? { proxy_soft: 'no_proxy' },
      fingerprint_config: {
        automatic_timezone: '1',
        language_switch: '1',
        webrtc: 'proxy',
        ...(spec.localeEnvironment?.locale ? { language: spec.localeEnvironment.languages } : {}),
      },
    });
    if (response.code !== 0) {
      throw new Error(`AdsPower create profile failed: ${response.msg ?? `code ${String(response.code)}`}`);
    }
    const id = response.data?.id?.trim();
    if (!id) {
      throw new Error('AdsPower create profile succeeded without returning id');
    }
    return id;
  }

  async startProfile(options: ProviderStartOptions): Promise<ProviderStartResult> {
    const query = new URLSearchParams({
      user_id: options.externalProfileId,
      open_tabs: '0',
      headless: options.headless ? '1' : '0',
    });
    const response = await this.get<{
      ws?: { puppeteer?: string; selenium?: string };
      debug_port?: string | number;
    }>(`/api/v1/browser/start?${query.toString()}`);
    if (response.code !== 0) {
      throw new Error(`AdsPower start browser failed: ${response.msg ?? `code ${String(response.code)}`}`);
    }
    const data = response.data;
    const rawEndpoint = data?.ws?.puppeteer ?? data?.debug_port;
    if (rawEndpoint === undefined || rawEndpoint === null || rawEndpoint === '') {
      throw new Error('AdsPower start browser did not return ws.puppeteer or debug_port');
    }
    const parsedDebugPort = data?.debug_port !== undefined ? Number(data.debug_port) : undefined;
    return {
      externalProfileId: options.externalProfileId,
      cdpEndpoint: resolveCdpEndpoint(rawEndpoint, this.baseUrl),
      ...(parsedDebugPort && Number.isInteger(parsedDebugPort) ? { debugPort: parsedDebugPort } : {}),
    };
  }

  async stopProfile(externalProfileId: string): Promise<void> {
    const query = new URLSearchParams({ user_id: externalProfileId });
    const response = await this.get(`/api/v1/browser/stop?${query.toString()}`);
    if (response.code === 0) return;
    const msg = (response.msg ?? '').toLowerCase();
    if (msg.includes('not open') || msg.includes('not running') || msg.includes('closed')) {
      return;
    }
    throw new Error(`AdsPower stop browser failed: ${response.msg ?? `code ${String(response.code)}`}`);
  }

  async isProfileActive(externalProfileId: string): Promise<boolean | undefined> {
    try {
      const query = new URLSearchParams({ user_id: externalProfileId });
      const response = await this.get<{ status?: string }>(`/api/v1/browser/active?${query.toString()}`);
      if (response.code !== 0) return undefined;
      const status = response.data?.status?.trim().toLowerCase();
      if (status === 'active') return true;
      if (status === 'inactive') return false;
      return undefined;
    } catch {
      return undefined;
    }
  }

  private async get<T>(path: string): Promise<AdsPowerEnvelope<T>> {
    return this.request<T>(path, { method: 'GET' });
  }

  private async post<T>(path: string, body: unknown): Promise<AdsPowerEnvelope<T>> {
    return this.request<T>(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  private async request<T>(path: string, init: RequestInit): Promise<AdsPowerEnvelope<T>> {
    const headers: Record<string, string> = {
      ...(init.headers as Record<string, string> | undefined),
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    });
    const text = await response.text();
    let parsed: AdsPowerEnvelope<T>;
    try {
      parsed = JSON.parse(text) as AdsPowerEnvelope<T>;
    } catch {
      throw new Error(`AdsPower HTTP ${response.status.toString()}: ${text.slice(0, 200)}`);
    }
    if (!response.ok && parsed.code === undefined) {
      throw new Error(`AdsPower HTTP ${response.status.toString()}: ${parsed.msg ?? text.slice(0, 200)}`);
    }
    return parsed;
  }
}

function buildAdsPowerProxyConfig(proxy: { server: string; username?: string; password?: string }) {
  const parsed = parseProxyUrl(proxy);
  return {
    proxy_soft: 'other',
    proxy_type: parsed.protocol,
    proxy_host: parsed.host,
    proxy_port: parsed.port.toString(),
    ...(parsed.username ? { proxy_user: parsed.username } : {}),
    ...(parsed.password ? { proxy_password: parsed.password } : {}),
  };
}
