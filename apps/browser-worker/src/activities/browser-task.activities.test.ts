import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@temporalio/activity';
import { BrowserTaskActivities, extractFailureTargetLabel, normalizeFailureErrorKey } from './browser-task.activities';

const id = '00000000-0000-4000-8000-000000000001';

test('sync persists groups outside campaigns, including partial scans, without erasing known names or memberships', async () => {
  const writes: any[] = [];
  const tx = { facebookGroupMembership: { upsert: async (input: any) => { writes.push(input); } } };
  const prisma = { $transaction: async (callback: any) => callback(tx) };
  const service = new BrowserTaskActivities(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  await (service as any).persistFacebookResult({ organizationId: 'org', accountId: id, action: 'SYNC_FACEBOOK_GROUPS' }, {
    ok: false, data: { syncSource: 'JOINED_GROUPS_PAGE', complete: false, groups: [
      { groupUrl: 'https://www.facebook.com/groups/outside-campaign/', groupName: 'Joined manually' },
      { groupUrl: 'https://www.facebook.com/groups/123/', groupName: null },
    ] },
  });
  assert.equal(writes.length, 2);
  assert.equal(writes[0].create.organizationId, 'org'); assert.equal(writes[0].create.accountId, id);
  assert.equal(writes[0].create.status, 'JOINED'); assert.equal(writes[0].update.groupName, 'Joined manually');
  assert.equal(writes[1].create.groupName, null); assert.equal('groupName' in writes[1].update, false);
  assert.equal(writes[1].update.status, 'JOINED');
  // No bulk deletion or marking unobserved groups as left is performed.
});
test('random-member message does not require a pre-recorded recipient', async () => {
  const prisma = {};
  const service = new BrowserTaskActivities(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  await (service as any).persistFacebookResult({ organizationId: 'org', accountId: id, action: 'MESSAGE_FACEBOOK_RECIPIENT', payload: { groupUrl: 'https://www.facebook.com/groups/123/' } }, { ok: true, data: { messageStatus: 'SENT' } });
});

test('successful random-member messages are persisted and reserved recipients are rejected', async () => {
  let row: any;
  const model = {
    findUnique: async () => row,
    create: async ({ data }: any) => { row = { id: 'recipient', ...data, reservedAt: new Date() }; return row; },
    upsert: async ({ create, update }: any) => { row = { ...(row ?? {}), ...create, ...update, status: update.status ?? create.status }; return row; },
    updateMany: async () => ({ count: 0 }),
    deleteMany: async () => ({ count: 1 }),
  };
  const prisma = { facebookMessageRecipient: model };
  const service = new BrowserTaskActivities(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  await (service as any).persistFacebookResult({ id, organizationId: 'org', accountId: id, action: 'MESSAGE_FACEBOOK_RECIPIENT', payload: { groupUrl: 'https://www.facebook.com/groups/123/' } }, {
    ok: true,
    data: { groupUrl: 'https://www.facebook.com/groups/123/', profileUrl: 'https://www.facebook.com/100028475506542', displayName: 'Đã nhắn', messageStatus: 'SENT' },
  });
  assert.equal(row.status, 'SENT');
  await (service as any).persistFacebookResult({ id, organizationId: 'org', accountId: id, action: 'MESSAGE_FACEBOOK_REACTOR', payload: { postUrl: 'https://www.facebook.com/groups/123/posts/456' } }, {
    ok: true,
    data: { postUrl: 'https://www.facebook.com/groups/123/posts/456', profileUrl: 'https://www.facebook.com/100012345678901', displayName: 'Người react', messageStatus: 'SENT' },
  });
  assert.equal(row.status, 'SENT');
  assert.equal(await (service as any).reserveMessageRecipient({ organizationId: 'org', accountId: id, taskId: 'another-task', groupUrl: 'https://www.facebook.com/groups/123/', profileUrl: 'https://www.facebook.com/100028475506542' }), false);
});

test('TikTok targets are normalized and cannot be reused by another campaign', async () => {
  let row: any;
  const model = {
    findUnique: async () => row,
    create: async ({ data }: any) => { row = { id: 'target', ...data, reservedAt: new Date() }; return row; },
    updateMany: async ({ where, data }: any) => {
      if (!row || row.taskId !== where.taskId || row.status !== where.status || row.targetKey !== where.targetKey) return { count: 0 };
      row = { ...row, ...data };
      return { count: 1 };
    },
    deleteMany: async ({ where }: any) => {
      if (!row || row.taskId !== where.taskId || row.status !== where.status || row.targetKey !== where.targetKey) return { count: 0 };
      row = undefined;
      return { count: 1 };
    },
  };
  const service = new BrowserTaskActivities({ tikTokActionTarget: model } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const first = { organizationId: 'org', accountId: id, taskId: id, action: 'MESSAGE', targetKey: '@Target.User' };
  assert.equal(await (service as any).reserveTikTokTarget(first), true);
  assert.equal(row.targetKey, 'target.user');
  assert.equal(await (service as any).reserveTikTokTarget({ ...first, taskId: 'another-task', targetKey: 'target.user' }), false);
  await (service as any).completeTikTokTarget(first);
  assert.equal(row.status, 'COMPLETED');
  assert.equal(await (service as any).reserveTikTokTarget({ ...first, taskId: 'third-task' }), false);
});

test('TikTok reservation is released only before an action starts', async () => {
  let row: any;
  const model = {
    findUnique: async () => row,
    create: async ({ data }: any) => { row = { id: 'target', ...data, reservedAt: new Date() }; return row; },
    deleteMany: async ({ where }: any) => {
      if (row?.taskId === where.taskId && row?.status === where.status && row?.targetKey === where.targetKey) row = undefined;
      return { count: row ? 0 : 1 };
    },
  };
  const service = new BrowserTaskActivities({ tikTokActionTarget: model } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const input = { organizationId: 'org', accountId: id, taskId: id, action: 'COMMENT', targetKey: 'https://www.tiktok.com/@a/video/1?lang=vi#x' };
  assert.equal(await (service as any).reserveTikTokTarget(input), true);
  assert.equal(row.targetKey, 'https://www.tiktok.com/@a/video/1');
  await (service as any).releaseTikTokTarget(input);
  assert.equal(row, undefined);
});

test('Facebook action targets prevent another campaign from reusing the same normalized profile', async () => {
  let row: any;
  const model = {
    findUnique: async () => row,
    create: async ({ data }: any) => { row = { id: 'facebook-target', ...data, reservedAt: new Date() }; return row; },
    updateMany: async ({ where, data }: any) => {
      if (row?.taskId !== where.taskId || row?.targetKey !== where.targetKey || row?.status !== where.status) return { count: 0 };
      row = { ...row, ...data }; return { count: 1 };
    },
    deleteMany: async () => ({ count: 0 }),
  };
  const service = new BrowserTaskActivities({ facebookActionTarget: model } as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const first = { organizationId: 'org', accountId: id, taskId: id, action: 'MESSAGE', targetKey: 'https://facebook.com/profile.php?id=100012345678901&utm_source=test' };
  assert.equal(await (service as any).reserveFacebookTarget(first), true);
  await (service as any).completeFacebookTarget(first);
  assert.equal(row.status, 'COMPLETED');
  assert.equal(await (service as any).reserveFacebookTarget({ ...first, taskId: 'another-task', targetKey: 'https://www.facebook.com/profile.php?id=100012345678901' }), false);
});
const task = (override: Record<string, unknown> = {}) => ({ id, accountId: id, action: 'JOIN_FACEBOOK_GROUP', platform: 'FACEBOOK', payload: { groupUrl: 'https://www.facebook.com/groups/123/' }, status: 'QUEUED', approvalStatus: 'APPROVED', attemptCount: 0, maxAttempts: 1, account: { status: 'READY', browserProfile: { id: 'profile', sessions: [] } }, ...override });
type ScenarioContext = { result: any; error?: unknown; opened: boolean; updates: any[]; leased: boolean };
async function scenario(row: any, attempt = 1, claim = 0, workflowId?: string): Promise<ScenarioContext> {
  const updates: any[] = []; let opened = false; let leased = false;
  const original = Context.current;
  Context.current = () => ({ heartbeat: () => {}, info: { attempt } }) as unknown as Context;
  try {
    const prisma = {
      task: { findUnique: async () => row, findUniqueOrThrow: async () => row, update: async (input: any) => { updates.push(input); }, updateMany: async (input: any) => { updates.push(input); return { count: claim }; } },
      platformAccount: { updateMany: async () => ({ count: 0 }) }, browserProfile: { updateMany: async () => ({ count: 0 }) },
      $transaction: async (callback: any) => callback(prisma),
    };
    const leases = { withLease: async (_: string, callback: any) => { leased = true; return callback(); } };
    const runtime = { withProfile: async () => { opened = true; throw new Error('Must not open browser'); } };
    const service = new BrowserTaskActivities(prisma as never, leases as never, {} as never, {} as never, {} as never, {} as never, {} as never, runtime as never, {} as never);
    try {
      const result = await service.executeBrowserTask({ taskId: id, workflowId });
      return { result, opened, updates, leased };
    } catch (error) {
      return { result: undefined, error, opened, updates, leased };
    }
  } finally { Context.current = original; }
}
test('unapproved Facebook write never acquires lease or opens browser', async () => {
  const context = await scenario(task({ approvalStatus: 'PENDING', status: 'DRAFT' }));
  assert.equal(context.result.data?.requiresAction, true); assert.equal(context.opened, false); assert.equal(context.leased, false);
});

test('paused campaigns and tasks do not start browser or claim work', async () => {
  for (const row of [task({ status: 'PAUSED' }), task({ campaign: { pausedAt: new Date() } }), task({ campaign: { cancelledAt: new Date() } })]) {
    const context = await scenario(row);
    assert.equal(context.result.data?.paused, true); assert.equal(context.opened, false); assert.equal(context.leased, false); assert.equal(context.updates.length, 0);
  }
});

test('old scheduled workflows cannot send a task resumed or retried with a new workflow ID', async () => {
  const context = await scenario(task({ workflowId: 'new-generation' }), 1, 1, 'old-generation');
  assert.equal(context.result.data?.reason, 'stale_workflow'); assert.equal(context.opened, false); assert.equal(context.leased, false); assert.equal(context.updates.length, 0);
});
test('cancelled or succeeded tasks are not sent again', async () => {
  assert.equal((await scenario(task({ status: 'CANCELLED' }))).result.data?.cancelled, true);
  assert.equal((await scenario(task({ status: 'SUCCEEDED', attemptCount: 1 }))).result.data?.alreadyCompleted, true);
});
test('retry or durable prior attempt requires manual verification without sending', async () => {
  for (const context of [await scenario(task({ attemptCount: 1 }), 2), await scenario(task({ attemptCount: 1, status: 'RUNNING' }))]) {
    assert.equal(context.result.data?.requiresAction, true); assert.equal(context.opened, false); assert.equal(context.updates[0].data.status, 'REQUIRES_ACTION'); assert.equal(context.leased, true);
  }
});

test('a Temporal delivery retry before the task was claimed is not mistaken for a previous send', async () => {
  const context = await scenario(task(), 2);
  assert.equal(context.leased, true);
  assert.equal(context.updates[0].data.status, 'RUNNING');
  assert.equal(context.result.data?.requiresAction, undefined);
});
test('a sync retry beyond its limit is marked failed instead of staying queued', async () => {
  const context = await scenario(task({ action: 'SYNC_FACEBOOK_GROUPS', approvalStatus: 'NOT_REQUIRED' }), 2);
  assert.match(String(context.error), /vượt quá giới hạn/i);
  assert.equal(context.opened, false);
  assert.equal(context.updates[0].data.status, 'FAILED');
  assert.match(context.updates[0].data.lastError, /vượt quá giới hạn/i);
});
test('challenged accounts stop following group tasks', async () => {
  const context = await scenario(task({ account: { status: 'CHALLENGED', browserProfile: { id: 'profile' } } }));
  assert.equal(context.result.data?.requiresAction, true); assert.equal(context.updates[0].data.status, 'REQUIRES_ACTION'); assert.equal(context.opened, false);
});
test('atomic claim failure after cancellation never opens browser', async () => {
  const context = await scenario(task());
  assert.equal(context.result.data?.cancelled, true); assert.equal(context.opened, false);
  assert.equal(context.updates[0].where.approvalStatus, 'APPROVED'); assert.equal(context.updates[0].where.attemptCount, 0);
});
test('proxy or interactive browser changed after approval stops before sending', async () => {
  for (const account of [
    { status: 'READY', browserProfile: { id: 'profile', sessions: [{ status: 'RUNNING' }] } },
    { status: 'READY', browserProfile: { id: 'profile', sessions: [] }, proxyBinding: { proxy: { status: 'UNHEALTHY' } } },
  ]) {
    const context = await scenario(task({ account }));
    assert.equal(context.opened, false); assert.equal(context.result.data?.requiresAction, true);
  }
});

test('challenge appearing after an adapter result becomes manual action and marks the account challenged', async () => {
  const original = Context.current;
  Context.current = () => ({ heartbeat: () => {}, info: { attempt: 1 } }) as unknown as Context;
  try {
    let pageUrl = 'about:blank';
    let taskStatus: string | undefined;
    let accountStatus: string | undefined;
    let runResult: Record<string, unknown> | undefined;
    const row = {
      id,
      organizationId: 'org',
      accountId: id,
      action: 'HEALTH_CHECK',
      platform: 'TIKTOK',
      payload: {},
      status: 'QUEUED',
      approvalStatus: 'NOT_REQUIRED',
      attemptCount: 0,
      maxAttempts: 1,
      workflowId: undefined,
      cancelledAt: null,
      pausedAt: null,
      campaign: null,
      account: {
        status: 'READY',
        browserProfile: { id: 'profile', metadata: {}, sessions: [] },
        proxyBinding: null,
      },
    };
    const page = {
      url: () => pageUrl,
      title: async () => 'TikTok challenge',
      goto: async (target: string) => {
        pageUrl = target === 'https://www.tiktok.com/en'
          ? 'https://www.tiktok.com/challenge/123'
          : target;
      },
      locator: () => ({ count: async () => 0 }),
      on: () => {},
      off: () => {},
    };
    const context = { tracing: { start: async () => {}, stop: async () => {} } };
    const prisma = {
      task: {
        findUnique: async () => row,
        findUniqueOrThrow: async () => row,
        updateMany: async () => ({ count: 1 }),
        update: async ({ data }: any) => { taskStatus = data.status; },
      },
      platformAccount: {
        update: async ({ data }: any) => { accountStatus = data.status; },
        updateMany: async () => ({ count: 0 }),
      },
      browserProfile: { update: async () => {}, updateMany: async () => ({ count: 0 }) },
      browserSession: {
        create: async () => ({ id: 'browser-session' }),
        updateMany: async () => ({ count: 1 }),
        update: async () => {},
      },
      taskRun: {
        create: async () => ({ id: 'run' }),
        update: async ({ data }: any) => { runResult = data.result; },
      },
      $transaction: async (input: any) => typeof input === 'function' ? input(prisma) : Promise.all(input),
    };
    const service = new BrowserTaskActivities(
      prisma as never,
      { withLease: async (_profileId: string, callback: any) => callback() } as never,
      { workerId: 'worker' } as never,
      { restore: async () => {}, capture: async () => {} } as never,
      { temporaryPath: async () => 'fixture.har', captureScreenshot: async () => {}, captureFailure: async () => {}, captureTrace: async () => {}, captureConsoleLog: async () => {}, captureHar: async () => {} } as never,
      {} as never,
      { get: (name: string) => name === 'browserCloseDelayMs' ? 0 : undefined } as never,
      { withProfile: async (_options: unknown, callback: any) => callback({ page, context, profileId: 'profile', slot: 0 }) } as never,
      {} as never,
    );

    const result = await service.executeBrowserTask({ taskId: id });
    assert.equal(result.ok, false);
    assert.equal(result.data?.requiresAction, true);
    assert.equal(result.data?.accountChallenged, true);
    assert.equal(taskStatus, 'REQUIRES_ACTION');
    assert.equal(accountStatus, 'CHALLENGED');
    assert.equal((runResult?.sideEffectStarted as boolean | undefined), false);
  } finally {
    Context.current = original;
  }
});

test('worker restores the current snapshot and seeds legacy cookies before checking joined membership', async () => {
  const original = Context.current;
  Context.current = () => ({ heartbeat: () => {}, info: { attempt: 1 } }) as unknown as Context;
  try {
    const row = task();
    const current = task({ account: { status: 'READY', browserProfile: { id: 'profile', sessions: [], metadata: { credentialsRef: 'fixture-reference' }, snapshotVersion: 12 } } });
    const events: string[] = [];
    const updates: any[] = [];
    let cookies: any[] = [];
    let url = 'about:blank';
    const context = { cookies: async () => cookies, addCookies: async (input: any[]) => { events.push('import-cookies'); cookies = input; }, tracing: { start: async () => {}, stop: async () => {} } };
    const roleLocator = (visible = false): any => ({
      filter: () => roleLocator(visible), and: () => roleLocator(visible), first: () => roleLocator(visible),
      waitFor: async () => {}, count: async () => visible ? 1 : 0, isVisible: async () => visible,
      getByRole: (role: string, options: any) => roleLocator(role === 'button' && !!options?.name?.test('Joined')),
      getByText: () => roleLocator(false),
      locator: () => roleLocator(false), evaluateAll: async () => [],
    });
    const page = {
      url: () => url, title: async () => 'Fixture group', context: () => context,
      goto: async (target: string) => { events.push(target.includes('/groups/') ? 'navigate-group' : 'navigate-home'); url = target; },
      on: () => {}, off: () => {},
      locator: (selector: string): any => ({ first() { return this; }, filter() { return this; }, waitFor: async () => {}, count: async () => 0, isVisible: async () => selector.includes('navigation') && cookies.some(c => c.name === 'c_user') }),
      getByRole: (role: string) => roleLocator(role === 'main'), getByText: () => roleLocator(false),
    };
    const prisma = {
      task: { findUnique: async () => row, findUniqueOrThrow: async () => current, updateMany: async () => ({ count: 1 }), update: async (input: any) => { updates.push(input); } },
      platformAccount: { update: async () => ({}) }, browserProfile: { update: async () => ({}) },
      taskRun: { create: async () => ({ id: 'run' }), update: async () => ({}) }, facebookGroupMembership: { upsert: async () => ({}) },
      browserSession: { create: async () => ({ id: 'browser-session' }), update: async () => ({}), updateMany: async () => ({ count: 1 }) },
      $transaction: async (input: any) => typeof input === 'function' ? input(prisma) : Promise.all(input),
    };
    const service = new BrowserTaskActivities(
      prisma as never,
      { withLease: async (_: string, callback: any) => callback() } as never,
      { workerId: 'worker' } as never,
      { restore: async (profile: any) => { assert.equal(profile.snapshotVersion, 12); events.push('restore-current-snapshot'); }, capture: async () => { events.push('snapshot'); } } as never,
      { temporaryPath: async () => 'fixture.har', captureScreenshot: async () => {}, captureFailure: async () => {}, captureConsoleLog: async () => {}, captureHar: async () => {} } as never,
      { profileCredentials: async (reference: string) => { assert.equal(reference, 'fixture-reference'); return { cookies: 'c_user=fixture-valid; xs=fixture-valid' }; } } as never,
      { get: () => true } as never,
      { withProfile: async (_: any, callback: any) => { const result = await callback({ page, context, profileId: 'profile', slot: 0 }); events.push('close'); return result; } } as never,
      {} as never,
    );
    const result = await service.executeBrowserTask({ taskId: id });
    assert.equal(result.ok, true);
    assert.equal(result.data?.alreadyJoined, true);
    assert.equal(updates.at(-1).data.status, 'SUCCEEDED');
    assert.deepEqual(events, ['restore-current-snapshot', 'import-cookies', 'navigate-home', 'navigate-group', 'close', 'snapshot']);
  } finally { Context.current = original; }
});

test('campaign keeps one browser open while the same profile still has following tasks', async () => {
  const original = Context.current;
  Context.current = () => ({ heartbeat: () => {}, info: { attempt: 1 } }) as unknown as Context;
  try {
    const campaignId = '00000000-0000-4000-8000-000000000099';
    const reuseKey = `campaign/${campaignId}/account/${id}`;
    const row = task({ organizationId: 'org', campaignId });
    const current = task({
      organizationId: 'org',
      campaignId,
      campaign: {},
      account: {
        status: 'READY',
        browserProfile: { id: 'profile', sessions: [], metadata: { credentialsRef: 'fixture-reference' }, snapshotVersion: 3 },
      },
    });
    let cookies: any[] = [];
    let url = 'about:blank';
    let closeCount = 0;
    let snapshotCount = 0;
    const sessionUpdates: any[] = [];
    const accountUpdates: any[] = [];
    const profileUpdates: any[] = [];
    const context = {
      cookies: async () => cookies,
      addCookies: async (input: any[]) => { cookies = input; },
      tracing: { start: async () => {}, stop: async () => {} },
    };
    const roleLocator = (visible = false): any => ({
      filter: () => roleLocator(visible), and: () => roleLocator(visible), first: () => roleLocator(visible),
      waitFor: async () => {}, count: async () => visible ? 1 : 0, isVisible: async () => visible,
      getByRole: (role: string, options: any) => roleLocator(role === 'button' && !!options?.name?.test('Joined')),
      getByText: () => roleLocator(false), locator: () => roleLocator(false), evaluateAll: async () => [],
    });
    const page = {
      url: () => url, title: async () => 'Fixture group', context: () => context,
      goto: async (target: string) => { url = target; }, on: () => {}, off: () => {},
      locator: (selector: string): any => ({ first() { return this; }, filter() { return this; }, waitFor: async () => {}, count: async () => 0, isVisible: async () => selector.includes('navigation') && cookies.some(cookie => cookie.name === 'c_user') }),
      getByRole: (role: string) => roleLocator(role === 'main'), getByText: () => roleLocator(false),
    };
    const prisma = {
      task: {
        findUnique: async () => row,
        findUniqueOrThrow: async () => current,
        findFirst: async () => ({ scheduledAt: new Date(Date.now() + 10_000) }),
        updateMany: async () => ({ count: 1 }),
        update: async () => ({}),
      },
      platformAccount: { update: async ({ data }: any) => { accountUpdates.push(data); } },
      browserProfile: { update: async ({ data }: any) => { profileUpdates.push(data); } },
      browserSession: {
        findUnique: async () => null,
        create: async ({ data }: any) => { assert.equal(data.workflowId, reuseKey); return { id: 'shared-browser-session' }; },
        updateMany: async () => ({ count: 1 }),
        update: async ({ data }: any) => { sessionUpdates.push(data); return { id: 'shared-browser-session', ...data }; },
      },
      taskRun: { create: async () => ({ id: 'run' }), update: async () => ({}) },
      facebookGroupMembership: { upsert: async () => ({}) },
      $transaction: async (input: any) => typeof input === 'function' ? input(prisma) : Promise.all(input),
    };
    const service = new BrowserTaskActivities(
      prisma as never,
      { withLease: async (_: string, callback: any) => callback() } as never,
      { workerId: 'worker' } as never,
      { restore: async () => {}, capture: async () => { snapshotCount += 1; } } as never,
      { temporaryPath: async () => 'fixture.har', captureScreenshot: async () => {}, captureFailure: async () => {}, captureTrace: async () => {}, captureConsoleLog: async () => {}, captureHar: async () => {} } as never,
      { profileCredentials: async () => ({ cookies: 'c_user=fixture-valid; xs=fixture-valid' }) } as never,
      { get: (name: string) => name === 'browserCloseDelayMs' ? 0 : undefined } as never,
      {
        withProfile: async (options: any, callback: any) => {
          assert.equal(options.ownerId, reuseKey);
          return callback({ page, context, profileId: 'profile', slot: 0 });
        },
        closeProfile: async () => { closeCount += 1; },
      } as never,
      {} as never,
    );

    const result = await service.executeBrowserTask({ taskId: id });
    assert.equal(result.ok, true);
    assert.equal(closeCount, 0);
    assert.equal(snapshotCount, 0);
    assert.ok(sessionUpdates.some(update => update.status === 'IDLE'));
    assert.equal(accountUpdates.at(-1)?.status, 'RUNNING');
    assert.equal(profileUpdates.at(-1)?.status, 'LEASED');
  } finally { Context.current = original; }
});

test('TikTok IM route interception and tracing are skipped for external non-DM runs', async () => {
  const original = Context.current;
  Context.current = () => ({ heartbeat: () => {}, info: { attempt: 1 } }) as unknown as Context;
  try {
    const runTikTokFixture = async (
      action: 'REPLY_TIKTOK_COMMENTS' | 'MESSAGE_TIKTOK_FOLLOWERS',
      payload: Record<string, unknown>,
      browserEngine: 'chrome' | 'morelogin',
    ) => {
      let currentUrl = 'https://www.tiktok.com/en';
      const routePatterns: string[] = [];
      let traceStarts = 0;
      let traceStops = 0;
      let captureTraces = 0;
      const context = {
        cookies: async () => [{ name: 'sessionid', value: 'valid-session' }],
        addCookies: async () => undefined,
        route: async (pattern: string) => { routePatterns.push(pattern); },
        tracing: {
          start: async () => { traceStarts += 1; },
          stop: async () => { traceStops += 1; },
        },
      };
      const emptyLocator = (): any => ({
        first() { return this; },
        nth() { return this; },
        count: async () => 0,
        isVisible: async () => false,
      });
      const page = {
        url: () => currentUrl,
        title: async () => 'TikTok',
        goto: async (target: string) => { currentUrl = target; },
        waitForLoadState: async () => undefined,
        waitForTimeout: async () => undefined,
        keyboard: { press: async () => undefined },
        evaluate: async () => false,
        locator: () => emptyLocator(),
        on: () => undefined,
        off: () => undefined,
      };
      const row = {
        id,
        organizationId: 'org',
        accountId: id,
        action,
        platform: 'TIKTOK',
        payload,
        status: 'QUEUED',
        approvalStatus: 'APPROVED',
        attemptCount: 0,
        maxAttempts: 1,
        workflowId: undefined,
        cancelledAt: null,
        pausedAt: null,
        campaign: null,
        account: {
          status: 'READY',
          username: 'nguyentran',
          browserProfile: { id: 'profile', metadata: { externalProfiles: { morelogin: 'env-1' } }, sessions: [] },
          proxyBinding: null,
        },
      };
      const prisma = {
        task: {
          findUnique: async () => row,
          findUniqueOrThrow: async () => row,
          updateMany: async () => ({ count: 1 }),
          update: async () => ({}),
        },
        platformAccount: { update: async () => ({}), updateMany: async () => ({ count: 0 }) },
        browserProfile: { update: async () => ({}), updateMany: async () => ({ count: 0 }) },
        browserSession: {
          create: async () => ({ id: 'browser-session' }),
          updateMany: async () => ({ count: 1 }),
          update: async () => ({}),
        },
        taskRun: { create: async () => ({ id: 'run' }), update: async () => ({}) },
        $transaction: async (input: any) => typeof input === 'function' ? input(prisma) : Promise.all(input),
      };
      const service = new BrowserTaskActivities(
        prisma as never,
        { withLease: async (_: string, callback: any) => callback() } as never,
        { workerId: 'worker' } as never,
        { restore: async () => undefined, capture: async () => undefined } as never,
        { temporaryPath: async () => 'fixture.har', captureScreenshot: async () => undefined, captureFailure: async () => undefined, captureTrace: async () => { captureTraces += 1; }, captureConsoleLog: async () => undefined, captureHar: async () => undefined } as never,
        {} as never,
        {
          get: (name: string) => {
            if (name === 'browserEngine') return browserEngine;
            if (name === 'browserCloseDelayMs') return 0;
            if (name === 'nodeEnv') return 'development';
            return undefined;
          },
        } as never,
        { withProfile: async (_: unknown, callback: any) => callback({ page, context, profileId: 'profile', slot: 0 }) } as never,
        {} as never,
      );
      await service.executeBrowserTask({ taskId: id });
      return { routePatterns, traceStarts, traceStops, captureTraces };
    };

    const replyMoreLogin = await runTikTokFixture(
      'REPLY_TIKTOK_COMMENTS',
      { name: 'Campaign reply', videoUrls: ['https://www.tiktok.com/@a/video/1'], text: 'hi', maxReplies: 1, intervalSeconds: 10 },
      'morelogin',
    );
    assert.deepEqual(replyMoreLogin.routePatterns, []);
    assert.equal(replyMoreLogin.traceStarts, 0);
    assert.equal(replyMoreLogin.traceStops, 0);
    assert.equal(replyMoreLogin.captureTraces, 0);

    const dmChrome = await runTikTokFixture(
      'MESSAGE_TIKTOK_FOLLOWERS',
      { name: 'Campaign dm', username: '@target', text: 'hi', maxFollowers: 1, intervalSeconds: 10 },
      'chrome',
    );
    assert.deepEqual(dmChrome.routePatterns, ['**/v2/message/get_by_user_init**']);
    assert.equal(dmChrome.traceStarts, 1);
    assert.equal(dmChrome.traceStops + dmChrome.captureTraces, 1);
  } finally {
    Context.current = original;
  }
});

test('sync uses bulk $executeRaw upsert in chunks when available and preserves deduplicated group names', async () => {
  const rawCalls: any[] = [];
  let upsertCalls = 0;
  const tx = {
    $executeRaw: async (query: unknown) => {
      rawCalls.push(query);
      return 1;
    },
    facebookGroupMembership: {
      upsert: async () => {
        upsertCalls += 1;
      },
    },
  };
  const prisma = { $transaction: async (callback: any) => callback(tx) };
  const service = new BrowserTaskActivities(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const groups = [
    ...Array.from({ length: 250 }, (_, index) => ({
      groupUrl: `https://www.facebook.com/groups/${index + 1}/`,
      groupName: `Group ${index + 1}`,
    })),
    { groupUrl: 'https://m.facebook.com/groups/1/?ref=share', groupName: null },
  ];
  await (service as any).persistFacebookResult(
    { organizationId: '00000000-0000-4000-8000-000000000010', accountId: id, action: 'SYNC_FACEBOOK_GROUPS' },
    { ok: true, data: { syncSource: 'JOINED_GROUPS_PAGE', complete: true, groups } },
  );
  assert.equal(upsertCalls, 0);
  assert.equal(rawCalls.length, 2);
});

test('multi-group post persistence updates lastPostAt for all posted groups even on partial failure', async () => {
  const updates: any[] = [];
  const prisma = {
    facebookGroupMembership: {
      updateMany: async (input: any) => { updates.push(input); return { count: 2 }; },
    },
  };
  const service = new BrowserTaskActivities(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  await (service as any).persistFacebookResult(
    { id, organizationId: 'org', accountId: id, action: 'POST_FACEBOOK_GROUP', payload: { groupUrl: 'https://www.facebook.com/groups/1/' } },
    {
      ok: false,
      data: {
        groupUrl: 'https://www.facebook.com/groups/1/',
        groups: [
          { groupUrl: 'https://www.facebook.com/groups/1/', publicationStatus: 'PUBLISHED', postUrl: 'https://www.facebook.com/groups/1/posts/99/' },
          { groupUrl: 'https://www.facebook.com/groups/2/', publicationStatus: 'PENDING_APPROVAL', crossPosted: true },
          { groupUrl: 'https://www.facebook.com/groups/3/', publicationStatus: 'FAILED', reason: 'Composer missing' },
        ],
      },
    },
  );
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].where.groupUrl, {
    in: ['https://www.facebook.com/groups/1/', 'https://www.facebook.com/groups/2/'],
  });
});

test('failure screenshots deduplicate repeated errors within a campaign while capturing unique ones', async () => {
  const storedArtifacts: any[] = [];
  let captureCalls = 0;
  const service = new BrowserTaskActivities(
    {
      artifact: {
        findMany: async () => storedArtifacts,
      },
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {
      captureFailure: async (taskId: string, _runId: string, _page: unknown, options: any) => {
        captureCalls += 1;
        assert.equal(options?.format, 'jpeg');
        assert.equal(options?.fullPage, false);
        const createdAt = new Date('2026-12-15T10:00:00.000Z');
        const id = `00000000-0000-4000-8000-${String(captureCalls).padStart(12, '0')}`;
        return { id, storageUri: `artifacts/tasks/${taskId}/failure.jpg`, createdAt };
      },
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );

  const resolver = (service as any).resolveOrCaptureFailureScreenshot.bind(service);
  const firstMeta = await resolver({
    taskId: 'task-1',
    taskRunId: 'run-1',
    campaignId: 'camp-1',
    reason: 'Có hộp thoại cần thao tác thủ công; chưa xác nhận tham gia.',
    page: {},
  });
  assert.equal(firstMeta?.shared, false);
  assert.equal(firstMeta?.artifactId, '00000000-0000-4000-8000-000000000001');
  assert.equal(captureCalls, 1);

  storedArtifacts.push({
    id: firstMeta.artifactId,
    taskId: 'task-1',
    createdAt: new Date(firstMeta.capturedAt),
    task: { payload: { groupUrl: 'https://www.facebook.com/groups/2005588846122641/' } },
    taskRun: { result: { failureScreenshot: firstMeta } },
  });

  // Same normalized error on task-2 reuses task-1's screenshot without capturing a second image.
  const secondMeta = await resolver({
    taskId: 'task-2',
    taskRunId: 'run-2',
    campaignId: 'camp-1',
    reason: '  Có hộp thoại cần thao tác thủ công; chưa xác nhận tham gia. ',
    page: {},
  });
  assert.equal(secondMeta?.shared, true);
  assert.equal(secondMeta?.artifactId, firstMeta.artifactId);
  assert.equal(secondMeta?.sourceTaskId, 'task-1');
  assert.equal(secondMeta?.sourceTarget, 'https://www.facebook.com/groups/2005588846122641/');
  assert.equal(captureCalls, 1);

  // Different error captures a separate screenshot.
  const thirdMeta = await resolver({
    taskId: 'task-3',
    taskRunId: 'run-3',
    campaignId: 'camp-1',
    reason: 'Nhóm yêu cầu trả lời câu hỏi hoặc xác nhận quy tắc.',
    page: {},
  });
  assert.equal(thirdMeta?.shared, false);
  assert.equal(thirdMeta?.artifactId, '00000000-0000-4000-8000-000000000002');
  assert.equal(captureCalls, 2);

  assert.equal(
    normalizeFailureErrorKey('Failed at https://www.facebook.com/groups/123/?ref=share'),
    normalizeFailureErrorKey('failed at https://www.facebook.com/groups/999/'),
  );
  assert.equal(extractFailureTargetLabel({ groupName: 'Tarot Online', groupUrl: 'https://www.facebook.com/groups/1/' }), 'Tarot Online');
});
