import { Injectable } from '@nestjs/common';
import type { ProxyCheckResult, ProxyCheckWorkflowInput } from '@socio/contracts';
import {
  buildProxyLaunchArgs,
  buildProxyWarnings,
  checkProxyDnsLeak,
  createProxyRelay,
  resolveProxyIntelligence,
  type ActiveProxyRelay,
  type RuntimeProxy,
} from '@socio/browser-runtime';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { PrismaService } from '../database/prisma.service';
import { SecretsService } from '../secrets/secrets.service';

@Injectable()
export class ProxyCheckActivities {
  constructor(
    private readonly prisma: PrismaService,
    private readonly secrets: SecretsService,
  ) {}

  async checkProxyConnectivity(
    input: ProxyCheckWorkflowInput,
  ): Promise<ProxyCheckResult> {
    const proxy = await this.prisma.proxy.findFirst({
      where: { id: input.proxyId, organizationId: input.organizationId },
    });
    if (!proxy) {
      return { ok: false, check: 'playwright_navigation', error: 'Không tìm thấy proxy' };
    }

    const credentials = proxy.credentialsRef
      ? await this.secrets.proxyCredentials(proxy.credentialsRef)
      : undefined;
    const runtimeProxy: RuntimeProxy = {
      server: `${proxy.protocol.toLowerCase()}://${proxy.host}:${proxy.port.toString()}`,
      username: credentials?.username,
      password: credentials?.password,
    };

    const startedAt = Date.now();
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    let relay: ActiveProxyRelay | undefined;
    try {
      relay = await createProxyRelay(runtimeProxy);
      const effectiveProxy = relay?.proxy ?? runtimeProxy;
      browser = await chromium.launch({
        headless: true,
        chromiumSandbox: true,
        args: buildProxyLaunchArgs(effectiveProxy),
        proxy: effectiveProxy,
      });
      context = await browser.newContext();
      const page = await context.newPage();
      await page.goto('https://www.facebook.com/robots.txt', {
        waitUntil: 'load',
        timeout: 25_000,
      });
      const intelligence = await resolveProxyIntelligence(runtimeProxy);
      const dnsCheck = await checkProxyDnsLeak(page, {
        countryCode: intelligence.countryCode,
        country: intelligence.country,
      });
      const warnings = buildProxyWarnings({
        ipType: intelligence.ipType,
        dnsLeak: dnsCheck?.dnsLeak,
        dnsCountryCode: dnsCheck?.dnsCountryCode,
        countryCode: intelligence.countryCode,
      });
      return {
        ok: true,
        check: 'playwright_navigation',
        latencyMs: Date.now() - startedAt,
        locale: intelligence.locale,
        languages: intelligence.languages,
        timezoneId: intelligence.timezoneId,
        exitIp: intelligence.ip,
        countryCode: intelligence.countryCode,
        city: intelligence.city,
        latitude: intelligence.latitude,
        longitude: intelligence.longitude,
        isp: intelligence.isp,
        asn: intelligence.asn,
        ipType: intelligence.ipType,
        dnsCountryCode: dnsCheck?.dnsCountryCode,
        dnsLeak: dnsCheck?.dnsLeak,
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        check: 'playwright_navigation',
        error: normalizeProxyError(error),
      };
    } finally {
      await context?.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
      await relay?.close().catch(() => undefined);
    }
  }
}

export function normalizeProxyError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/ERR_PROXY_CONNECTION_FAILED|ECONNREFUSED/i.test(message)) return 'Proxy từ chối hoặc không nhận kết nối';
  if (/ERR_TIMED_OUT|timed?\s*out|ETIMEDOUT/i.test(message)) return 'Không thể kết nối proxy: hết thời gian chờ';
  if (/ERR_INVALID_AUTH_CREDENTIALS|407|authentication.*failed/i.test(message)) return 'Username hoặc password của proxy không đúng';
  if (/ERR_NAME_NOT_RESOLVED|ENOTFOUND/i.test(message)) return 'Không tìm thấy máy chủ proxy';
  if (/ERR_TUNNEL_CONNECTION_FAILED/i.test(message)) return 'Proxy không thể tạo kết nối HTTPS tới Facebook';
  return message.replace(/^page\.goto:\s*/i, '').split('\n')[0] ?? message;
}
