import type { BrowserLocaleEnvironment } from '../ip-locale';

export type ExternalBrowserProviderName = 'morelogin' | 'adspower';

export type ExternalProfileBindings = Partial<Record<ExternalBrowserProviderName, string>>;

export interface ProviderProxyPayload {
  protocol: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface ProviderProfileSpec {
  profileId: string;
  name: string;
  platform?: string;
  proxy?: {
    server: string;
    username?: string;
    password?: string;
  };
  localeEnvironment?: BrowserLocaleEnvironment;
  externalProfileId?: string;
}

export interface ProviderStartOptions {
  externalProfileId: string;
  headless?: boolean;
}

export interface ProviderStartResult {
  externalProfileId: string;
  cdpEndpoint: string;
  debugPort?: number;
}

export interface ProviderHealthCheckResult {
  ok: boolean;
  message?: string;
}

export interface AntidetectBrowserProvider {
  readonly name: ExternalBrowserProviderName;
  healthCheck(): Promise<ProviderHealthCheckResult>;
  ensureProfile(spec: ProviderProfileSpec): Promise<string>;
  startProfile(options: ProviderStartOptions): Promise<ProviderStartResult>;
  stopProfile(externalProfileId: string): Promise<void>;
  isProfileActive?(externalProfileId: string): Promise<boolean | undefined>;
}

export interface MoreLoginProviderConfig {
  baseUrl?: string;
  apiToken?: string;
  osType?: 'windows' | 'macos' | 'linux';
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface AdsPowerProviderConfig {
  baseUrl?: string;
  apiKey?: string;
  groupId?: string;
  requestTimeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export function isExternalBrowserEngine(engine?: string): engine is ExternalBrowserProviderName {
  return engine === 'morelogin' || engine === 'adspower';
}

export function parseProxyUrl(proxy: {
  server: string;
  username?: string;
  password?: string;
}): ProviderProxyPayload {
  const parsed = new URL(proxy.server);
  const rawProtocol = parsed.protocol.replace(/:$/, '').toLowerCase();
  if (rawProtocol !== 'http' && rawProtocol !== 'https' && rawProtocol !== 'socks5' && rawProtocol !== 'socks5h') {
    throw new Error(`Unsupported proxy protocol for antidetect provider: ${rawProtocol}`);
  }
  const protocol: ProviderProxyPayload['protocol'] = rawProtocol === 'socks5h' ? 'socks5' : rawProtocol;
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!host) {
    throw new Error(`Invalid proxy host in URL: ${proxy.server}`);
  }
  const port = parsed.port ? Number(parsed.port) : protocol === 'https' ? 443 : protocol === 'http' ? 80 : 1080;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid proxy port in URL: ${proxy.server}`);
  }
  const username = proxy.username || (parsed.username ? decodeURIComponent(parsed.username) : undefined);
  const password = proxy.password || (parsed.password ? decodeURIComponent(parsed.password) : undefined);
  return {
    protocol,
    host,
    port,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
  };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0']);

/**
 * Normalizes a CDP WebSocket URL, HTTP URL, or numeric debug port returned by
 * a local antidetect daemon. When `apiBaseUrl` points to a non-loopback host
 * (e.g. `host.docker.internal` from a Docker container), loopback hosts inside
 * the returned endpoint are rewritten to that API host so `connectOverCDP()`
 * can reach it across the container boundary.
 */
export function resolveCdpEndpoint(endpointOrPort: string | number, apiBaseUrl: string): string {
  const apiUrl = new URL(apiBaseUrl);
  const apiHost = apiUrl.hostname.replace(/^\[|\]$/g, '');
  const apiIsLoopback = LOOPBACK_HOSTS.has(apiHost.toLowerCase());

  if (typeof endpointOrPort === 'number' || /^\d+$/.test(String(endpointOrPort).trim())) {
    const port = Number(endpointOrPort);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Invalid CDP debug port: ${String(endpointOrPort)}`);
    }
    const targetHost = apiIsLoopback ? '127.0.0.1' : apiHost;
    return `http://${formatHost(targetHost)}:${port.toString()}`;
  }

  const raw = String(endpointOrPort).trim();
  const parsed = new URL(raw);
  const endpointHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!apiIsLoopback && LOOPBACK_HOSTS.has(endpointHost.toLowerCase())) {
    parsed.hostname = formatHost(apiHost);
  }
  return parsed.toString();
}

function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}
