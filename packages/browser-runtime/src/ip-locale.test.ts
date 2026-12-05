import assert from 'node:assert/strict';
import test from 'node:test';
import { request } from 'playwright';
import {
  buildProxyWarnings,
  checkProxyDnsLeak,
  classifyProxyIpType,
  parseDnsProbeResponse,
  parseIpIntelligenceResponse,
  parseIpLocationResponse,
  resolveProxyLocale,
} from './ip-locale';

test('accepts the keyless provider schema and existing custom-service schema', () => {
  for (const payload of [
    { success: true, country_code: 'VN', timezone: { id: 'Asia/Ho_Chi_Minh' } },
    { success: true, data: { countryCode: 'VN', timezone: { time_zone: 'Asia/Ho_Chi_Minh' } } },
  ]) {
    assert.deepEqual(parseIpLocationResponse(payload), {
      countryCode: 'VN', timezoneId: 'Asia/Ho_Chi_Minh',
    });
  }
  for (const payload of [
    null,
    { success: false, country_code: 'VN', timezone: { id: 'Asia/Ho_Chi_Minh' } },
    { country_code: 'VN' },
    { country_code: 'VN', timezone: { id: '' } },
    { country_code: 'VN', timezone: { id: 'Invalid/Timezone' } },
  ]) assert.throws(() => parseIpLocationResponse(payload));
});

test('looks up through the supplied proxy and identifies provider HTTP errors', async (t) => {
  const previous = process.env.BROWSER_IP_GEOLOCATION_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.BROWSER_IP_GEOLOCATION_URL;
    else process.env.BROWSER_IP_GEOLOCATION_URL = previous;
  });
  delete process.env.BROWSER_IP_GEOLOCATION_URL;
  const proxy = { server: 'http://proxy.example:8080', username: 'user', password: 'secret' };
  let status = 200;
  let disposed = 0;
  const endpoints: string[] = [];
  t.mock.method(request, 'newContext', async (options: { proxy: unknown }) => {
    assert.deepEqual(options.proxy, proxy);
    return {
      get: async (endpoint: string, options: { failOnStatusCode: boolean }) => {
        endpoints.push(endpoint);
        assert.equal(options.failOnStatusCode, false);
        return {
          ok: () => status === 200,
          status: () => status,
          json: async () => ({ success: true, country_code: 'VN', timezone: { id: 'Asia/Ho_Chi_Minh' } }),
        };
      },
      dispose: async () => { disposed += 1; },
    };
  });
  assert.deepEqual(await resolveProxyLocale(proxy), {
    locale: 'vi-VN', languages: ['vi-VN', 'vi'], timezoneId: 'Asia/Ho_Chi_Minh', source: 'proxy-ip',
  });
  assert.equal(endpoints[0], 'https://ipwho.is/');
  process.env.BROWSER_IP_GEOLOCATION_URL = 'https://custom.example/lookup?key=private';
  for (const code of [401, 429]) {
    status = code;
    await assert.rejects(resolveProxyLocale(proxy), (error: Error) => {
      assert.match(error.message, new RegExp(`Dịch vụ tra cứu vị trí IP trả HTTP ${code}`));
      assert.doesNotMatch(error.message, /private|custom\.example|secret/);
      return true;
    });
  }
  assert.equal(endpoints[1], process.env.BROWSER_IP_GEOLOCATION_URL);
  assert.equal(disposed, 3);
});

test('parses full IP intelligence and classifies residential, mobile, and datacenter IPs', () => {
  const residential = parseIpIntelligenceResponse({
    status: 'success',
    query: '171.244.10.20',
    country: 'Vietnam',
    countryCode: 'VN',
    city: 'Ho Chi Minh City',
    lat: 10.7769,
    lon: 106.7009,
    timezone: 'Asia/Ho_Chi_Minh',
    isp: 'Viettel Group',
    org: 'Viettel Corporation',
    as: 'AS7552 Viettel Group',
    hosting: false,
    proxy: false,
    mobile: false,
  });
  assert.deepEqual(residential, {
    ip: '171.244.10.20',
    countryCode: 'VN',
    country: 'Vietnam',
    city: 'Ho Chi Minh City',
    timezoneId: 'Asia/Ho_Chi_Minh',
    latitude: 10.7769,
    longitude: 106.7009,
    isp: 'Viettel Group',
    org: 'Viettel Corporation',
    asn: 'AS7552 Viettel Group',
    ipType: 'RESIDENTIAL',
    locale: 'vi-VN',
    languages: ['vi-VN', 'vi'],
  });

  const datacenter = parseIpIntelligenceResponse({
    success: true,
    ip: '54.1.2.3',
    country_code: 'SG',
    country: 'Singapore',
    city: 'Singapore',
    latitude: 1.3521,
    longitude: 103.8198,
    timezone: { id: 'Asia/Singapore' },
    connection: { asn: 16509, org: 'Amazon.com, Inc.', isp: 'Amazon Data Services Singapore' },
  });
  assert.equal(datacenter.ipType, 'DATACENTER');
  assert.equal(datacenter.asn, 'AS16509');
  assert.equal(datacenter.locale, 'en-SG');
  assert.equal(datacenter.timezoneId, 'Asia/Singapore');

  assert.equal(classifyProxyIpType({ mobile: true, isp: 'T-Mobile' }), 'MOBILE');
  assert.equal(classifyProxyIpType({ hosting: true, isp: 'Comcast' }), 'DATACENTER');
  assert.equal(classifyProxyIpType({ isp: 'DigitalOcean, LLC' }), 'DATACENTER');
  assert.equal(classifyProxyIpType({ isp: 'AT&T Internet' }), 'RESIDENTIAL');
  assert.equal(classifyProxyIpType({}), 'UNKNOWN');
});

test('detects DNS country mismatches and builds warnings', () => {
  const clean = parseDnsProbeResponse(
    { dns: { ip: '203.113.131.1', geo: 'Vietnam - Viettel Group' } },
    'Vietnam',
    'VN',
  );
  assert.equal(clean.dnsCountryCode, 'VN');
  assert.equal(clean.dnsLeak, false);

  const leaked = parseDnsProbeResponse(
    { dns: { ip: '74.125.73.83', geo: 'United States - Google' } },
    'Vietnam',
    'VN',
  );
  assert.equal(leaked.dnsCountryCode, 'US');
  assert.equal(leaked.dnsLeak, true);

  const warnings = buildProxyWarnings({
    ipType: 'DATACENTER',
    dnsLeak: true,
    dnsCountryCode: 'US',
    countryCode: 'VN',
  });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0]!, /Datacenter/i);
  assert.match(warnings[1]!, /DNS leak/i);
});

test('checkProxyDnsLeak fails open when context.newPage rejects (Please use browser.newContext())', async () => {
  const fakePage = {
    context: () => ({
      newPage: async () => {
        throw new Error('browserContext.newPage: Please use browser.newContext()');
      },
    }),
  };
  const result = await checkProxyDnsLeak(fakePage as never, { countryCode: 'VN', country: 'Vietnam' });
  assert.equal(result, undefined);
});
