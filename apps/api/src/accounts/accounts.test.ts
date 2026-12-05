import assert from 'node:assert/strict';
import test from 'node:test';
import { AccountsService } from './accounts.service';
import { MoreLoginProvisioningService } from './morelogin-provisioning.service';

const credentials = { login: 'fixture@example.test', password: 'fixture-password', cookies: 'c_user=fixture; xs=fixture' };
function setup(status = 'READY', stored: typeof credentials | null = credentials) {
  const account: any = { id: 'account', organizationId: 'org', platform: 'FACEBOOK', status,
    browserProfile: { id: 'profile', status: 'AVAILABLE', sessions: [], metadata: stored ? { credentialsRef: 'sealed-fixture', hasPassword: true, hasCookies: true } : {} }, proxyBinding: null };
  const writes: any[] = [], profileWrites: any[] = [], bindings: any[] = [];
  const tx = {
    platformAccount: { update: async ({ data }: any) => { writes.push(data); Object.assign(account, Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined))); } },
    browserProfile: { update: async ({ data }: any) => { profileWrites.push(data); Object.assign(account.browserProfile, data); } },
    accountProxyBinding: { upsert: async (input: any) => bindings.push(input), deleteMany: async (input: any) => bindings.push(input) },
  };
  const prisma = {
    platformAccount: { findFirst: async ({ where }: any) => { assert.equal(where.organizationId, 'org'); return account; } },
    proxy: { findFirst: async () => ({ id: 'proxy', status: 'HEALTHY', locale: 'vi-VN', languages: ['vi-VN', 'vi'], timezoneId: 'Asia/Ho_Chi_Minh' }) },
    $transaction: async (callback: any) => callback(tx),
  };
  const vault = { profileCredentials: () => stored ?? {}, seal: () => 'new-sealed-fixture' };
  return { service: new AccountsService(prisma as never, vault as never), account, writes, profileWrites, bindings };
}

test('name/proxy edits preserve every existing status and profile metadata', async () => {
  for (const status of ['CREATED', 'READY', 'LOGIN_REQUIRED', 'CHALLENGED', 'ERROR', 'RUNNING', 'EXPIRED', 'DISABLED']) {
    for (const input of [{ username: 'New name' }, { proxyId: 'proxy' }, { proxyId: null },
      { username: 'New name', proxyId: 'proxy', platform: 'FACEBOOK' as const, authentication: { ...credentials } }]) {
      const context = setup(status);
      const result = await context.service.update('org', 'account', input);
      assert.equal(result.status, status);
      assert.equal(Object.hasOwn(context.writes[0], 'status'), false);
      assert.equal(context.profileWrites.length, 0);
      assert.equal(context.account.browserProfile.metadata.credentialsRef, 'sealed-fixture');
    }
  }
});
test('unchanged empty authentication and normalized prefilled fields do not reset status', async () => {
  const empty = setup('READY', null);
  await empty.service.update('org', 'account', { platform: 'FACEBOOK', authentication: {}, username: 'New name' });
  assert.equal(empty.account.status, 'READY');
  const filled = setup();
  await filled.service.update('org', 'account', { authentication: { ...credentials, login: ` ${credentials.login} `, cookies: ` ${credentials.cookies} ` } });
  assert.equal(filled.account.status, 'READY');
  assert.equal(filled.profileWrites.length, 0);
});
test('actual password/cookie changes or clearing credentials require login again', async () => {
  for (const authentication of [{ ...credentials, password: 'new-password' }, { ...credentials, cookies: 'c_user=new' }, {}]) {
    const context = setup();
    await context.service.update('org', 'account', { authentication });
    assert.equal(context.account.status, 'LOGIN_REQUIRED');
    assert.equal(context.profileWrites.length, 1);
  }
});
test('changing platform requires login again, merely resending platform does not', async () => {
  const context = setup();
  await context.service.update('org', 'account', { platform: 'INSTAGRAM' });
  assert.equal(context.account.status, 'LOGIN_REQUIRED');
});
test('editing a fingerprint persists it without changing credentials', async () => {
  const context = setup();
  const fingerprint = {
    locale: 'vi-VN', languages: ['vi-VN', 'vi'], timezoneId: 'Asia/Ho_Chi_Minh',
    viewport: { width: 1440, height: 900 }, colorScheme: 'light', deviceScaleFactor: 1,
    canvas: { signature: 'fixture', noise: [0, 1, 0] },
    webgl: { vendor: 'Google Inc. (Intel)', renderer: 'ANGLE (Intel)' },
    gpu: { vendor: 'intel', architecture: 'gen-9', device: '0x3e92', description: 'Intel UHD' },
    userAgent: 'Mozilla/5.0 Chrome/155.0.0.0',
    clientHints: {
      brands: [{ brand: 'Chromium', version: '155' }], fullVersionList: [{ brand: 'Chromium', version: '155.0.0.0' }],
      mobile: false, platform: 'Windows', platformVersion: '19.0.0', architecture: 'x86', bitness: '64', model: '', uaFullVersion: '155.0.0.0',
    },
  };
  await context.service.update('org', 'account', { fingerprint });
  assert.equal(context.profileWrites.length, 1);
  assert.deepEqual(context.account.browserProfile.metadata.fingerprint, fingerprint);
  assert.equal(context.account.status, 'READY');
});
test('editing with an active browser remains blocked without writes', async () => {
  const context = setup();
  context.account.browserProfile.sessions = [{ status: 'RUNNING' }];
  await assert.rejects(context.service.update('org', 'account', { username: 'New name' }), /Close the browser/);
  assert.equal(context.writes.length, 0);
});

test('an untested proxy cannot be assigned while creating a profile', async () => {
  const prisma = {
    proxy: { findFirst: async () => ({ id: 'proxy', status: 'CREATED', locale: null, languages: [], timezoneId: null }) },
  };
  const service = new AccountsService(prisma as never, {} as never);
  await assert.rejects(service.create('org', {
    platform: 'FACEBOOK', proxyId: 'proxy', authentication: {},
  }), /Kiểm tra proxy thành công/);
});

test('deleting an account also removes its schedules, tasks, and browser sessions', async () => {
  const calls: string[] = [];
  const account: any = {
    id: 'account',
    organizationId: 'org',
    browserProfile: { id: 'profile', sessions: [] },
    tasks: [],
  };
  const transaction = {
    schedule: { deleteMany: async ({ where }: any) => { calls.push(`schedules:${where.accountId}`); } },
    task: { deleteMany: async ({ where }: any) => { calls.push(`tasks:${where.accountId}`); } },
    browserSession: { deleteMany: async ({ where }: any) => { calls.push(`sessions:${where.profileId}`); } },
    platformAccount: { delete: async ({ where }: any) => { calls.push(`account:${where.id}`); } },
  };
  const prisma = {
    platformAccount: { findFirst: async () => account },
    $transaction: async (callback: any) => callback(transaction),
  };
  const service = new AccountsService(prisma as never, {} as never);

  assert.deepEqual(await service.remove('org', 'account'), { deleted: true });
  assert.deepEqual(calls, ['schedules:account', 'tasks:account', 'sessions:profile', 'account:account']);
});

test('deleting an account remains blocked while one of its tasks is running', async () => {
  const context = setup();
  (context.account as any).tasks = [{ id: 'running-task' }];
  const prisma = {
    platformAccount: { findFirst: async () => context.account },
  };
  const service = new AccountsService(prisma as never, {} as never);

  await assert.rejects(
    service.remove('org', 'account'),
    /running task/,
  );
});

test('create() auto-provisions a MoreLogin profile and saves externalProfiles.morelogin', async () => {
  const createdRecords: any[] = [];
  let createdAccount: any;
  const proxy = {
    id: 'proxy-1',
    status: 'HEALTHY',
    locale: 'vi-VN',
    languages: ['vi-VN', 'vi'],
    timezoneId: 'Asia/Ho_Chi_Minh',
    protocol: 'SOCKS5' as const,
    host: '1.2.3.4',
    port: 1080,
    credentialsRef: 'sealed-proxy',
  };
  const tx = {
    platformAccount: {
      create: async ({ data }: any) => {
        createdRecords.push(data);
        createdAccount = {
          ...data,
          proxyBinding: { proxy },
          browserProfile: { ...data.browserProfile.create, sessions: [] },
        };
      },
    },
    accountProxyBinding: { create: async () => undefined },
  };
  const prisma = {
    proxy: { findFirst: async () => proxy },
    platformAccount: { findFirst: async () => createdAccount },
    $transaction: async (callback: any) => callback(tx),
  };
  const vault = {
    seal: () => 'sealed-creds',
    proxyCredentials: () => ({ username: 'u1', password: 'p1' }),
    profileCredentials: () => ({}),
  };
  const ensuredSpecs: any[] = [];
  const moreLogin = {
    isEnabled: () => true,
    ensureProfile: async (spec: any) => {
      ensuredSpecs.push(spec);
      return 'ml-auto-created-1';
    },
  };
  const service = new AccountsService(prisma as never, vault as never, moreLogin as never);
  const res = await service.create('org', {
    platform: 'FACEBOOK',
    username: 'Page One',
    proxyId: 'proxy-1',
    authentication: {},
  });

  assert.equal(ensuredSpecs.length, 1);
  assert.equal(ensuredSpecs[0].name, 'FACEBOOK-Page One');
  assert.deepEqual(ensuredSpecs[0].proxy, { protocol: 'SOCKS5', host: '1.2.3.4', port: 1080, username: 'u1', password: 'p1' });
  assert.equal(createdRecords[0].browserProfile.create.metadata.externalProfiles.morelogin, 'ml-auto-created-1');
  assert.equal((res.browserProfile as any)?.externalProfiles?.morelogin, 'ml-auto-created-1');
});

test('update() auto-provisions MoreLogin for an unlinked profile without resetting status', async () => {
  const ctx = setup('READY');
  const ensuredSpecs: any[] = [];
  const moreLogin = {
    isEnabled: () => true,
    ensureProfile: async (spec: any) => {
      ensuredSpecs.push(spec);
      return 'ml-auto-linked-2';
    },
  };
  const service = new AccountsService(
    {
      platformAccount: { findFirst: async () => ctx.account },
      proxy: { findFirst: async () => ({ id: 'proxy', status: 'HEALTHY', locale: 'vi-VN', languages: ['vi-VN'], timezoneId: 'Asia/Ho_Chi_Minh', protocol: 'HTTP', host: '5.5.5.5', port: 8080, credentialsRef: null }) },
      $transaction: async (cb: any) => cb({
        platformAccount: { update: async ({ data }: any) => { ctx.writes.push(data); Object.assign(ctx.account, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))); } },
        browserProfile: { update: async ({ data }: any) => { ctx.profileWrites.push(data); Object.assign(ctx.account.browserProfile, data); } },
        accountProxyBinding: { upsert: async () => undefined, deleteMany: async () => undefined },
      }),
    } as never,
    { profileCredentials: () => credentials, seal: () => 'new-sealed', proxyCredentials: () => ({ username: 'u', password: 'p' }) } as never,
    moreLogin as never,
  );

  const res = await service.update('org', 'account', { username: 'Updated Name' });
  assert.equal(ensuredSpecs.length, 1);
  assert.equal(ensuredSpecs[0].externalProfileId, undefined);
  assert.equal(ensuredSpecs[0].name, 'FACEBOOK-Updated Name');
  assert.equal(ctx.account.status, 'READY');
  assert.equal(ctx.account.browserProfile.metadata.credentialsRef, 'sealed-fixture');
  assert.equal((res.browserProfile as any)?.externalProfiles?.morelogin, 'ml-auto-linked-2');
});

test('update() on an already-linked profile does not duplicate it and syncs proxy changes', async () => {
  const ctx = setup('READY');
  ctx.account.browserProfile.metadata.externalProfiles = { morelogin: 'ml-existing-9' };
  const ensuredSpecs: any[] = [];
  const moreLogin = {
    isEnabled: () => true,
    ensureProfile: async (spec: any) => {
      ensuredSpecs.push(spec);
      return spec.externalProfileId;
    },
  };
  const proxy = { id: 'proxy-2', status: 'HEALTHY', locale: 'en-US', languages: ['en-US'], timezoneId: 'America/New_York', protocol: 'HTTP', host: '8.8.8.8', port: 3128, credentialsRef: null };
  const service = new AccountsService(
    {
      platformAccount: { findFirst: async () => ctx.account },
      proxy: { findFirst: async () => proxy },
      $transaction: async (cb: any) => cb({
        platformAccount: { update: async ({ data }: any) => { Object.assign(ctx.account, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))); } },
        browserProfile: { update: async ({ data }: any) => { ctx.profileWrites.push(data); Object.assign(ctx.account.browserProfile, data); } },
        accountProxyBinding: { upsert: async () => undefined, deleteMany: async () => undefined },
      }),
    } as never,
    { profileCredentials: () => credentials, seal: () => 's', proxyCredentials: () => ({ username: 'u', password: 'p' }) } as never,
    moreLogin as never,
  );

  const res = await service.update('org', 'account', { proxyId: 'proxy-2' });
  assert.equal(ensuredSpecs.length, 1);
  assert.equal(ensuredSpecs[0].externalProfileId, 'ml-existing-9');
  assert.deepEqual(ensuredSpecs[0].proxy, { protocol: 'HTTP', host: '8.8.8.8', port: 3128 });
  assert.equal((res.browserProfile as any)?.externalProfiles?.morelogin, 'ml-existing-9');
});

test('update() with externalProfiles.morelogin=null clears binding without immediate recreation', async () => {
  const ctx = setup('READY');
  ctx.account.browserProfile.metadata.externalProfiles = { morelogin: 'ml-existing-9' };
  let ensureCalls = 0;
  const moreLogin = {
    isEnabled: () => true,
    ensureProfile: async () => {
      ensureCalls += 1;
      return 'should-not-happen';
    },
  };
  const service = new AccountsService(
    {
      platformAccount: { findFirst: async () => ctx.account },
      $transaction: async (cb: any) => cb({
        platformAccount: { update: async ({ data }: any) => { Object.assign(ctx.account, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))); } },
        browserProfile: { update: async ({ data }: any) => { Object.assign(ctx.account.browserProfile, data); } },
        accountProxyBinding: { upsert: async () => undefined, deleteMany: async () => undefined },
      }),
    } as never,
    { profileCredentials: () => credentials, seal: () => 's' } as never,
    moreLogin as never,
  );

  const res = await service.update('org', 'account', { externalProfiles: { morelogin: null } });
  assert.equal(ensureCalls, 0);
  assert.equal((res.browserProfile as any)?.externalProfiles, undefined);
});

test('update() with proxyId=null clears proxy on linked MoreLogin profile', async () => {
  const ctx = setup('READY');
  ctx.account.browserProfile.metadata.externalProfiles = { morelogin: 'ml-env-clear-1' };
  const cleared: string[] = [];
  const moreLogin = {
    isEnabled: () => true,
    ensureProfile: async () => 'ml-env-clear-1',
    clearProfileProxy: async (envId: string) => {
      cleared.push(envId);
    },
  };
  const service = new AccountsService(
    {
      platformAccount: { findFirst: async () => ctx.account },
      $transaction: async (cb: any) => cb({
        platformAccount: { update: async ({ data }: any) => { Object.assign(ctx.account, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))); } },
        browserProfile: { update: async ({ data }: any) => { Object.assign(ctx.account.browserProfile, data); } },
        accountProxyBinding: { upsert: async () => undefined, deleteMany: async () => undefined },
      }),
    } as never,
    { profileCredentials: () => credentials, seal: () => 's' } as never,
    moreLogin as never,
  );

  await service.update('org', 'account', { proxyId: null });
  assert.deepEqual(cleared, ['ml-env-clear-1']);
});

test('MoreLoginProvisioningService uses create/quick, preserves 19-digit IDs, and retries duplicate names (19001)', async () => {
  const calls: Array<{ url: string; body: unknown }> = [];
  let updateAttempt = 0;
  const fakeConfig = {
    get: (key: string) => ({
      browserEngine: 'morelogin',
      moreLoginApiUrl: 'http://127.0.0.1:40000',
      moreLoginApiToken: undefined,
      moreLoginOsType: 'windows',
    } as Record<string, unknown>)[key],
  };
  const service = new MoreLoginProvisioningService(fakeConfig as never);
  (service as unknown as { fetchImpl: typeof fetch }).fetchImpl = (async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });

    if (url.endsWith('/api/env/create/quick')) {
      return new Response('{"code":0,"data":[2128856610268319744]}', {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/api/env/update')) {
      updateAttempt += 1;
      if (updateAttempt === 1) {
        return new Response(JSON.stringify({ code: 19001, msg: 'Duplicate profile name', requestId: 'req-1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ code: 0, msg: null }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ code: -1, msg: 'unexpected' }), { status: 404 });
  }) as typeof fetch;

  const envId = await service.ensureProfile({
    profileId: 'abcd1234-5678',
    name: 'FACEBOOK-Page 1',
  });
  assert.equal(envId, '2128856610268319744');
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[0]?.body, { browserTypeId: 1, operatorSystemId: 1, quantity: 1, groupId: 0 });
  assert.deepEqual(calls[1]?.body, { envId: '2128856610268319744', envName: 'FACEBOOK-Page 1' });
  assert.deepEqual(calls[2]?.body, { envId: '2128856610268319744', envName: 'FACEBOOK-Page 1-abcd1234' });
});
