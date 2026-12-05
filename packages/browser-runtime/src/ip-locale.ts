import { randomBytes } from 'node:crypto';
import { request, type Page } from 'playwright';
import type { RuntimeProxy } from './browser-runtime';
import { withProxyRelay } from './local-proxy-relay';

export type ProxyIpType = 'RESIDENTIAL' | 'DATACENTER' | 'MOBILE' | 'UNKNOWN';

export interface BrowserLocaleEnvironment {
  locale: string;
  languages: string[];
  timezoneId: string;
  source: 'proxy-ip' | 'default';
  latitude?: number;
  longitude?: number;
}

export interface ProxyIpIntelligence {
  ip?: string;
  countryCode: string;
  country?: string;
  city?: string;
  timezoneId: string;
  latitude?: number;
  longitude?: number;
  isp?: string;
  org?: string;
  asn?: string;
  ipType: ProxyIpType;
  locale: string;
  languages: string[];
}

export interface ProxyDnsCheckResult {
  dnsIp?: string;
  dnsGeo?: string;
  dnsCountryCode?: string;
  dnsLeak: boolean;
}

interface IpLocation {
  countryCode: string;
  timezoneId: string;
}

const DATACENTER_PROVIDER_PATTERN = /\b(amazon|aws|google\s*(cloud|llc)|digitalocean|hetzner|ovh|linode|akamai\s*connected|vultr|choopa|contabo|oracle\s*(cloud|corporation)|microsoft\s*(azure|corporation)|alibaba|tencent|leaseweb|m247|datacamp|scaleway|upcloud|kamatera|ionos|cogent|rackspace|cloudflare|zenlayer|psychz|hostinger|vps|hosting|datacenter|data\s*center|colocation|colo|dedicated\s*server|cloud\s*computing)\b/i;

export function parseIpLocationResponse(value: unknown): IpLocation {
  type LocationData = {
    status?: unknown;
    countryCode?: unknown;
    country_code?: unknown;
    timezone?: unknown;
  };
  const response = value as {
    success?: unknown;
    data?: LocationData;
  } & LocationData;
  const data = response?.data ?? response;
  const countryCode = data?.country_code ?? data?.countryCode;
  const rawTimezone = data?.timezone;
  const timezoneId = typeof rawTimezone === 'string'
    ? rawTimezone
    : (rawTimezone as { time_zone?: unknown; id?: unknown } | undefined)?.id
      ?? (rawTimezone as { time_zone?: unknown; id?: unknown } | undefined)?.time_zone;
  if (response?.success === false
    || data?.status === 'fail'
    || typeof countryCode !== 'string'
    || !/^[A-Z]{2}$/.test(countryCode)
    || typeof timezoneId !== 'string'
    || !timezoneId.trim()) {
    throw new Error('IP geolocation response is incomplete');
  }
  new Intl.DateTimeFormat('en-US', { timeZone: timezoneId });
  return { countryCode, timezoneId };
}

export function classifyProxyIpType(details: {
  hosting?: unknown;
  proxy?: unknown;
  mobile?: unknown;
  isp?: string;
  org?: string;
  asn?: string;
}): ProxyIpType {
  if (details.mobile === true) return 'MOBILE';
  if (details.hosting === true || details.proxy === true) return 'DATACENTER';
  const descriptor = [details.isp, details.org, details.asn]
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .join(' ');
  if (descriptor && DATACENTER_PROVIDER_PATTERN.test(descriptor)) {
    return 'DATACENTER';
  }
  if ((typeof details.isp === 'string' && details.isp.trim()) || (typeof details.org === 'string' && details.org.trim())) {
    return 'RESIDENTIAL';
  }
  return 'UNKNOWN';
}

function validCoordinate(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseIpIntelligenceResponse(value: unknown): ProxyIpIntelligence {
  const { countryCode, timezoneId } = parseIpLocationResponse(value);
  const response = value as Record<string, unknown>;
  const data = (response?.data && typeof response.data === 'object' && !Array.isArray(response.data)
    ? response.data
    : response) as Record<string, unknown>;
  const connection = (data.connection && typeof data.connection === 'object' && !Array.isArray(data.connection)
    ? data.connection
    : undefined) as Record<string, unknown> | undefined;

  const ip = nonEmptyString(data.query) ?? nonEmptyString(data.ip);
  const country = nonEmptyString(data.country);
  const city = nonEmptyString(data.city);
  const latitude = validCoordinate(data.lat ?? data.latitude, -90, 90);
  const longitude = validCoordinate(data.lon ?? data.longitude, -180, 180);
  const isp = nonEmptyString(data.isp) ?? nonEmptyString(connection?.isp);
  const org = nonEmptyString(data.org) ?? nonEmptyString(connection?.org);
  const asnRaw = data.as ?? connection?.asn;
  const asn = typeof asnRaw === 'number' && Number.isFinite(asnRaw)
    ? `AS${asnRaw.toString()}`
    : nonEmptyString(asnRaw);
  const ipType = classifyProxyIpType({
    hosting: data.hosting,
    proxy: data.proxy,
    mobile: data.mobile,
    isp,
    org,
    asn,
  });
  const locale = localeForCountry(countryCode);
  return {
    ip,
    countryCode,
    country,
    city,
    timezoneId,
    latitude,
    longitude,
    isp,
    org,
    asn,
    ipType,
    locale,
    languages: languagesForLocale(locale),
  };
}

const COUNTRY_LOCALES: Readonly<Record<string, string>> = {
  AE: 'ar-AE', AR: 'es-AR', AT: 'de-AT', AU: 'en-AU', BE: 'nl-BE',
  BR: 'pt-BR', CA: 'en-CA', CH: 'de-CH', CL: 'es-CL', CN: 'zh-CN',
  CO: 'es-CO', CZ: 'cs-CZ', DE: 'de-DE', DK: 'da-DK', ES: 'es-ES',
  FI: 'fi-FI', FR: 'fr-FR', GB: 'en-GB', GR: 'el-GR', HK: 'zh-HK',
  HU: 'hu-HU', ID: 'id-ID', IE: 'en-IE', IL: 'he-IL', IN: 'hi-IN',
  IT: 'it-IT', JP: 'ja-JP', KR: 'ko-KR', MX: 'es-MX', MY: 'ms-MY',
  NL: 'nl-NL', NO: 'nb-NO', NZ: 'en-NZ', PH: 'en-PH', PL: 'pl-PL',
  PT: 'pt-PT', RO: 'ro-RO', RU: 'ru-RU', SA: 'ar-SA', SE: 'sv-SE',
  SG: 'en-SG', TH: 'th-TH', TR: 'tr-TR', TW: 'zh-TW', UA: 'uk-UA',
  US: 'en-US', VN: 'vi-VN', ZA: 'en-ZA',
};

function canonicalLocale(value: string): string {
  return Intl.getCanonicalLocales(value)[0] ?? value;
}

export function languagesForLocale(value: string): string[] {
  const locale = new Intl.Locale(canonicalLocale(value));
  const script = locale.script ? `${locale.language}-${locale.script}` : undefined;
  return [locale.toString(), script, locale.language]
    .filter((item): item is string => Boolean(item))
    .filter((item, index, items) => items.indexOf(item) === index);
}

export function localeForCountry(countryCode: string): string {
  const region = countryCode.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(region)) throw new Error('IP geolocation returned an invalid country code');
  const known = COUNTRY_LOCALES[region];
  if (known) return known;
  const likely = new Intl.Locale(`und-${region}`).maximize();
  return canonicalLocale(`${likely.language}-${region}`);
}

function defaultEnvironment(defaults: { locale?: string; timezoneId?: string }): BrowserLocaleEnvironment {
  const locale = canonicalLocale(defaults.locale ?? new Intl.DateTimeFormat().resolvedOptions().locale ?? 'en-US');
  const timezoneId = defaults.timezoneId
    ?? new Intl.DateTimeFormat().resolvedOptions().timeZone
    ?? 'UTC';
  new Intl.DateTimeFormat('en-US', { timeZone: timezoneId });
  return { locale, languages: languagesForLocale(locale), timezoneId, source: 'default' };
}

async function lookupThroughProxy(proxy: RuntimeProxy): Promise<IpLocation> {
  return withProxyRelay(proxy, async (effectiveProxy) => {
    const context = await request.newContext({
      proxy: effectiveProxy,
      extraHTTPHeaders: { accept: 'application/json' },
    });
    try {
      // This endpoint accepts keyless server-side lookups of the proxy exit IP.
      // Keep custom endpoints and the legacy response schema supported.
      const endpoint = process.env.BROWSER_IP_GEOLOCATION_URL ?? 'https://ipwho.is/';
      const response = await context.get(endpoint, { timeout: 8_000, failOnStatusCode: false });
      if (!response.ok()) {
        // Do not include the endpoint URL/body: custom services may contain keys.
        throw new Error(`Dịch vụ tra cứu vị trí IP trả HTTP ${response.status()}; chưa xác định được quốc gia/múi giờ của proxy`);
      }
      return parseIpLocationResponse(await response.json());
    } finally {
      await context.dispose();
    }
  });
}

/** Resolve full IP intelligence (locale, timezone, coordinates, ISP/ASN, IP type) through the proxy. */
export async function resolveProxyIntelligence(proxy: RuntimeProxy): Promise<ProxyIpIntelligence> {
  return withProxyRelay(proxy, async (effectiveProxy) => {
    const context = await request.newContext({
      proxy: effectiveProxy,
      extraHTTPHeaders: { accept: 'application/json' },
    });
    try {
      const customEndpoint = process.env.BROWSER_IP_GEOLOCATION_URL;
      const endpoints = customEndpoint
        ? [customEndpoint]
        : [
            'http://ip-api.com/json/?fields=status,message,country,countryCode,city,lat,lon,timezone,isp,org,as,hosting,proxy,mobile,query',
            'https://ipwho.is/',
          ];
      let lastError: unknown;
      for (const endpoint of endpoints) {
        try {
          const response = await context.get(endpoint, { timeout: 6_000, failOnStatusCode: false });
          if (!response.ok()) {
            throw new Error(`Dịch vụ tra cứu vị trí IP trả HTTP ${response.status()}; chưa xác định được quốc gia/múi giờ của proxy`);
          }
          return parseIpIntelligenceResponse(await response.json());
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error('Không thể tra cứu thông tin IP proxy');
    } finally {
      await context.dispose();
    }
  });
}

/** Resolve and validate the locale environment through the proxy itself. */
export async function resolveProxyLocale(proxy: RuntimeProxy): Promise<BrowserLocaleEnvironment> {
  const location = await lookupThroughProxy(proxy);
  const locale = localeForCountry(location.countryCode);
  return {
    locale,
    languages: languagesForLocale(locale),
    timezoneId: location.timezoneId,
    source: 'proxy-ip',
  };
}

let countryNameToCodeCache: Map<string, string> | undefined;

function normalizeCountryName(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function resolveCountryCodeFromName(name: string): string | undefined {
  if (!countryNameToCodeCache) {
    countryNameToCodeCache = new Map<string, string>([
      ['usa', 'US'],
      ['united states', 'US'],
      ['united states of america', 'US'],
      ['uk', 'GB'],
      ['united kingdom', 'GB'],
      ['great britain', 'GB'],
      ['viet nam', 'VN'],
      ['vietnam', 'VN'],
      ['south korea', 'KR'],
      ['korea republic of', 'KR'],
      ['republic of korea', 'KR'],
      ['russia', 'RU'],
      ['russian federation', 'RU'],
      ['taiwan', 'TW'],
      ['hong kong', 'HK'],
      ['czechia', 'CZ'],
      ['czech republic', 'CZ'],
      ['turkiye', 'TR'],
      ['turkey', 'TR'],
    ]);
    try {
      const displayNames = new Intl.DisplayNames(['en'], { type: 'region' });
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      for (let i = 0; i < 26; i += 1) {
        for (let j = 0; j < 26; j += 1) {
          const code = `${alphabet[i]}${alphabet[j]}`;
          const display = displayNames.of(code);
          if (display && display !== code) {
            const normalized = normalizeCountryName(display);
            if (!countryNameToCodeCache.has(normalized)) {
              countryNameToCodeCache.set(normalized, code);
            }
          }
        }
      }
    } catch {
      // Fall back to static aliases when Intl.DisplayNames is unavailable.
    }
  }
  return countryNameToCodeCache.get(normalizeCountryName(name));
}

export function parseDnsProbeResponse(
  value: unknown,
  expectedCountry?: string,
  expectedCountryCode?: string,
): ProxyDnsCheckResult {
  const payload = value as { dns?: { ip?: unknown; geo?: unknown } } | null;
  const dnsIp = nonEmptyString(payload?.dns?.ip);
  const dnsGeo = nonEmptyString(payload?.dns?.geo);
  if (!dnsGeo) {
    return { dnsIp, dnsGeo, dnsLeak: false };
  }
  const dnsCountryName = dnsGeo.split(' - ')[0]?.trim() ?? '';
  const dnsCountryCode = dnsCountryName ? resolveCountryCodeFromName(dnsCountryName) : undefined;
  const normalizedExpectedCode = expectedCountryCode?.trim().toUpperCase();
  let dnsLeak = false;
  if (dnsCountryCode && normalizedExpectedCode) {
    dnsLeak = dnsCountryCode !== normalizedExpectedCode;
  } else if (dnsCountryName && expectedCountry) {
    dnsLeak = normalizeCountryName(dnsCountryName) !== normalizeCountryName(expectedCountry);
  }
  return { dnsIp, dnsGeo, dnsCountryCode, dnsLeak };
}

/**
 * Probe DNS exit inside Chromium's real network stack via a unique subdomain on
 * `edns.ip-api.com`. Best-effort only: failures return undefined without failing
 * proxy connectivity checks.
 */
export async function checkProxyDnsLeak(
  page: Page,
  expected: { countryCode?: string; country?: string },
): Promise<ProxyDnsCheckResult | undefined> {
  let probePage: Page | undefined;
  try {
    probePage = await page.context().newPage();
    const nonce = randomBytes(8).toString('hex');
    await probePage.goto(`http://${nonce}.edns.ip-api.com/json`, {
      waitUntil: 'domcontentloaded',
      timeout: 6_000,
    });
    const raw = await probePage.evaluate(() => document.body?.innerText ?? '');
    if (!raw.trim()) return undefined;
    return parseDnsProbeResponse(JSON.parse(raw), expected.country, expected.countryCode);
  } catch {
    return undefined;
  } finally {
    await probePage?.close().catch(() => undefined);
  }
}

export function buildProxyWarnings(details: {
  ipType?: ProxyIpType;
  dnsLeak?: boolean;
  dnsCountryCode?: string;
  countryCode?: string;
}): string[] {
  const warnings: string[] = [];
  if (details.ipType === 'DATACENTER') {
    warnings.push('IP thuộc Datacenter/Hosting (không phải Residential ISP); các trang như IPFighter/Facebook/TikTok có thể giảm điểm tin cậy.');
  }
  if (details.dnsLeak) {
    const dnsPart = details.dnsCountryCode ? ` (${details.dnsCountryCode})` : '';
    const ipPart = details.countryCode ? ` (${details.countryCode})` : '';
    warnings.push(`Phát hiện DNS leak: DNS server của proxy${dnsPart} nằm khác quốc gia với IP exit${ipPart}.`);
  }
  return warnings;
}

/**
 * Resolve locale through the same proxy used by Chromium. No-proxy sessions
 * deliberately use worker defaults and make no external geolocation request.
 * Lookup failures also fall back so a third-party outage cannot block login.
 */
export async function resolveBrowserLocale(
  proxy: RuntimeProxy | undefined,
  defaults: { locale?: string; timezoneId?: string },
  lookup: (proxy: RuntimeProxy) => Promise<IpLocation> = lookupThroughProxy,
): Promise<BrowserLocaleEnvironment> {
  const fallback = defaultEnvironment(defaults);
  if (!proxy) return fallback;
  try {
    const location = lookup === lookupThroughProxy
      ? undefined
      : await lookup(proxy);
    if (!location) return await resolveProxyLocale(proxy);
    const locale = localeForCountry(location.countryCode);
    return {
      locale,
      languages: languagesForLocale(locale),
      timezoneId: location.timezoneId,
      source: 'proxy-ip',
    };
  } catch {
    return fallback;
  }
}
