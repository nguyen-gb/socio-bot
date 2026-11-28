import assert from 'node:assert/strict';
import test from 'node:test';
import { request } from 'playwright';
import { parseIpLocationResponse, resolveProxyLocale } from './ip-locale';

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
