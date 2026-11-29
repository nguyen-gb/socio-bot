import assert from 'node:assert/strict';
import test from 'node:test';
import { LoginSessionsService } from './login-sessions.service';

function setup() {
  const row = {
    id: 'session', mode: 'LOGIN', status: 'RUNNING', debugEndpoint: null,
    workflowId: 'login-session/renewable/session',
    startedAt: new Date(), expiresAt: new Date(Date.now() + 4 * 60_000),
  };
  let writes = 0;
  let race: (() => void) | undefined;
  const prisma = { browserSession: {
    findFirst: async ({ where }: any) => where.profile.organizationId === 'org' ? { ...row } : null,
    updateMany: async ({ where, data }: any) => {
      race?.();
      if (where.profile.organizationId !== 'org' || !where.status.in.includes(row.status)
        || row.expiresAt.getTime() !== where.expiresAt.equals.getTime()
        || row.expiresAt <= where.expiresAt.gt) return { count: 0 };
      writes += 1;
      Object.assign(row, data);
      return { count: 1 };
    },
  } };
  return {
    service: new LoginSessionsService(prisma as never, {} as never, {} as never), row,
    get writes() { return writes; },
    raceWith: (fn: () => void) => { race = fn; },
  };
}

test('renewal adds 30 minutes once even across concurrent tabs and repeated requests', async () => {
  const ctx = setup();
  const before = ctx.row.expiresAt.toISOString();
  const results = await Promise.all([
    ctx.service.renew('org', 'session', before), ctx.service.renew('org', 'session', before),
  ]);
  assert.equal(ctx.writes, 1);
  assert.equal(ctx.row.expiresAt.getTime(), Date.parse(before) + 30 * 60_000);
  assert.ok(results.every(result => result.expiresAt.getTime() === ctx.row.expiresAt.getTime()));
  await ctx.service.renew('org', 'session', before);
  assert.equal(ctx.writes, 1);
});

test('renewal rejects other tenants, automation, closed/expired and old workflows', async () => {
  const foreign = setup();
  await assert.rejects(foreign.service.renew('other-org', 'session', foreign.row.expiresAt.toISOString()));
  assert.equal(foreign.writes, 0);
  for (const change of [
    { mode: 'AUTOMATION' }, { status: 'CLOSING' }, { status: 'CLOSED' }, { status: 'STARTING' },
    { expiresAt: new Date(Date.now() - 1_000) }, { expiresAt: new Date(Date.now() + 10 * 60_000) },
    { workflowId: 'login-session/old' }, { startedAt: new Date(Date.now() - 24 * 60 * 60_000) },
  ]) {
    const ctx = setup();
    Object.assign(ctx.row, change);
    await assert.rejects(ctx.service.renew('org', 'session', ctx.row.expiresAt.toISOString()));
    assert.equal(ctx.writes, 0);
  }
});

test('a close request winning the race cannot be overwritten by renewal', async () => {
  const ctx = setup();
  ctx.raceWith(() => { ctx.row.status = 'CLOSING'; });
  await assert.rejects(ctx.service.renew('org', 'session', ctx.row.expiresAt.toISOString()));
  assert.equal(ctx.writes, 0);
  assert.equal(ctx.row.status, 'CLOSING');
});
