import assert from 'node:assert/strict';
import test from 'node:test';
import { ProxiesService, isPrivateAddress, isUsableProxy } from './proxies.service';

test('only a healthy proxy with a complete saved locale environment is assignable', () => {
  const complete = { status: 'HEALTHY', locale: 'de-DE', languages: ['de-DE', 'de'], timezoneId: 'Europe/Berlin' };
  assert.equal(isUsableProxy(complete), true);
  assert.equal(isUsableProxy({ ...complete, status: 'CREATED' }), false);
  assert.equal(isUsableProxy({ ...complete, locale: null }), false);
  assert.equal(isUsableProxy({ ...complete, languages: [] }), false);
  assert.equal(isUsableProxy({ ...complete, timezoneId: null }), false);
});

test('proxy host guard blocks non-public addresses', () => {
  for (const address of [
    '127.0.0.1', '10.2.3.4', '172.16.0.1', '192.168.2.1',
    '169.254.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  assert.equal(isPrivateAddress('1.1.1.1'), false);
  assert.equal(isPrivateAddress('2606:4700:4700::1111'), false);
});

test('assign, release, update, and remove sync proxy state with linked MoreLogin profiles', async () => {
  const healthyProxy = {
    id: 'proxy-1',
    organizationId: 'org',
    name: 'VN Residential',
    protocol: 'SOCKS5' as const,
    host: '45.10.20.30',
    port: 1080,
    credentialsRef: 'sealed-proxy',
    status: 'HEALTHY',
    locale: 'vi-VN',
    languages: ['vi-VN', 'vi'],
    timezoneId: 'Asia/Ho_Chi_Minh',
  };
  const boundAccount = {
    id: 'acc-1',
    organizationId: 'org',
    platform: 'FACEBOOK',
    username: 'Page One',
    browserProfile: {
      id: 'prof-1',
      metadata: { externalProfiles: { morelogin: 'ml-env-1' } },
      sessions: [],
    },
  };
  const removedAccount = {
    id: 'acc-old',
    organizationId: 'org',
    platform: 'TIKTOK',
    username: 'Old TT',
    browserProfile: {
      id: 'prof-old',
      metadata: { externalProfiles: { morelogin: 'ml-env-old' } },
      sessions: [],
    },
  };

  const ensured: any[] = [];
  const cleared: string[] = [];
  const moreLogin = {
    isEnabled: () => true,
    ensureProfile: async (spec: any) => {
      ensured.push(spec);
      return spec.externalProfileId;
    },
    clearProfileProxy: async (envId: string) => {
      cleared.push(envId);
    },
  };

  let currentBindings: any[] = [];
  const tx = {
    proxy: {
      update: async ({ data }: any) => ({ ...healthyProxy, ...data }),
      delete: async () => undefined,
    },
    accountProxyBinding: {
      upsert: async () => undefined,
      deleteMany: async () => undefined,
    },
  };
  const prisma = {
    proxy: { findFirst: async () => healthyProxy },
    platformAccount: {
      findFirst: async () => boundAccount,
      findMany: async () => [boundAccount],
    },
    accountProxyBinding: {
      findFirst: async () => ({ accountId: 'acc-1', proxyId: 'proxy-1', account: boundAccount }),
      findMany: async () => currentBindings,
      upsert: async () => ({ accountId: 'acc-1', proxyId: 'proxy-1', proxy: healthyProxy }),
      delete: async () => undefined,
    },
    $transaction: async (cb: any) => cb(tx),
  };
  const vault = { proxyCredentials: () => ({ username: 'u1', password: 'p1' }) };
  const service = new ProxiesService(prisma as never, {} as never, vault as never, {} as never, moreLogin as never);

  // 1. assign -> ensureProfile
  await service.assign('org', 'proxy-1', 'acc-1');
  assert.equal(ensured.length, 1);
  assert.equal(ensured[0].externalProfileId, 'ml-env-1');
  assert.deepEqual(ensured[0].proxy, { protocol: 'SOCKS5', host: '45.10.20.30', port: 1080, username: 'u1', password: 'p1' });

  // 2. release -> clearProfileProxy
  await service.release('org', 'proxy-1', 'acc-1');
  assert.deepEqual(cleared, ['ml-env-1']);

  // 3. update(accountIds) reassigning from acc-old to acc-1 -> clears ml-env-old and syncs ml-env-1
  currentBindings = [{ accountId: 'acc-old', proxyId: 'proxy-1', account: removedAccount }];
  await service.update('org', 'proxy-1', { accountIds: ['acc-1'] } as never);
  assert.deepEqual(cleared, ['ml-env-1', 'ml-env-old']);
  assert.equal(ensured.length, 2);
  assert.equal(ensured[1].externalProfileId, 'ml-env-1');

  // 4. update(host change) -> clears previously bound profile proxies
  currentBindings = [{ accountId: 'acc-1', proxyId: 'proxy-1', account: boundAccount }];
  await service.update('org', 'proxy-1', { host: '45.10.20.99' } as never);
  assert.deepEqual(cleared, ['ml-env-1', 'ml-env-old', 'ml-env-1']);

  // 5. remove -> clears bound profile proxies
  await service.remove('org', 'proxy-1');
  assert.deepEqual(cleared, ['ml-env-1', 'ml-env-old', 'ml-env-1', 'ml-env-1']);
});
