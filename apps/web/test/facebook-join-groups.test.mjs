import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const output = await mkdtemp(join(tmpdir(), 'socio-join-groups-test-'));
after(() => rm(output, { recursive: true, force: true }));
execFileSync(process.execPath, [join(dirname(require.resolve('typescript')), 'tsc.js'),
  fileURLToPath(new URL('../lib/facebook-join-groups.ts', import.meta.url)), '--outDir', output,
  '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck'], { stdio: 'pipe', cwd: output });
const { joinGroupOptions, resolveJoinGroupUrls } = require(join(output, 'facebook-join-groups.js'));
const url = id => `https://www.facebook.com/groups/${id}/`;
// Same minimal account shape returned by GET /facebook/groups (no READY status/platform).
const group = (accountId, id, groupName) => ({ accountId, groupUrl: url(id), groupName, account: { id: accountId, username: `Profile ${accountId}` } });
const groups = [group('source-a', '1', 'Nhóm một'), group('source-b', '1', 'Nhóm một'), group('source-b', '2', 'Nhóm hai'), group('runner', '3', 'Nhóm khác')];

test('multiple source profiles merge duplicate groups and remain independent of runner profiles', () => {
  const options = joinGroupOptions(groups, ['source-a', 'source-b']);
  assert.deepEqual(new Set(options.map(option => option.value)), new Set([url('1'), url('2')]));
  assert.match(options.find(option => option.value === url('1')).label, /2 profile nguồn/);
  const values = { accountIds: ['runner'], joinSource: 'SYNCED', joinSourceAccountIds: ['source-a', 'source-b'], joinSelectedGroupUrls: [url('1'), url('2'), url('1')] };
  assert.deepEqual(resolveJoinGroupUrls(values, groups), [url('1'), url('2')]);
  assert.deepEqual(values.accountIds, ['runner']);
});

test('source filters, empty source and stale selections cannot fall back to all groups', () => {
  assert.deepEqual(joinGroupOptions(groups, []), []);
  assert.equal(joinGroupOptions(groups, ['source-a']).length, 1);
  assert.throws(() => resolveJoinGroupUrls({ joinSource: 'SYNCED', joinSourceAccountIds: [] }, groups), /profile nguồn/);
  assert.throws(() => resolveJoinGroupUrls({ joinSource: 'SYNCED', joinSourceAccountIds: ['source-a'], joinSelectedGroupUrls: [url('2')] }, groups), /không còn thuộc/);
  assert.throws(() => resolveJoinGroupUrls({ joinSource: 'SYNCED', joinSourceAccountIds: ['source-a'], joinSelectedGroupUrls: [] }, groups), /ít nhất một nhóm/);
});

test('manual and synced modes cannot leak hidden selections into the campaign', () => {
  const values = { groupUrls: url('3'), joinSourceAccountIds: ['source-a'], joinSelectedGroupUrls: [url('1')] };
  assert.deepEqual(resolveJoinGroupUrls({ ...values, joinSource: 'MANUAL' }, groups), [url('3')]);
  assert.deepEqual(resolveJoinGroupUrls({ ...values, joinSource: 'SYNCED' }, groups), [url('1')]);
});

test('canonicalizes mobile/tracking links and ignores malformed legacy inventory rows', () => {
  const rows = [group('a', '1', 'View group'), { ...group('a', '1', 'Tên thật'), groupUrl: 'https://m.facebook.com/groups/1?ref=test' }, { ...group('a', '2'), groupUrl: 'bad-link' }];
  const options = joinGroupOptions(rows, ['a']);
  assert.equal(options.length, 1);
  assert.match(options[0].label, /Tên thật/);
  assert.deepEqual(resolveJoinGroupUrls({ groupUrls: `${url('1')}\nhttps://m.facebook.com/groups/1?ref=test` }, []), [url('1')]);
  for (const groupUrls of ['https://example.com/groups/1/', 'https://www.facebook.com/groups/1/posts/2/', 'https://www.facebook.com/groups/feed/', '']) {
    assert.throws(() => resolveJoinGroupUrls({ groupUrls }, []));
  }
});

test('allows exactly 100 unique groups and rejects 101 without silently truncating', () => {
  const many = Array.from({ length: 101 }, (_, i) => group('a', String(i + 1)));
  const values = { joinSource: 'SYNCED', joinSourceAccountIds: ['a'], joinSelectedGroupUrls: many.map(row => row.groupUrl) };
  assert.throws(() => resolveJoinGroupUrls(values, many), /100 nhóm/);
  assert.equal(resolveJoinGroupUrls({ ...values, joinSelectedGroupUrls: values.joinSelectedGroupUrls.slice(0, 100) }, many).length, 100);
  assert.throws(() => resolveJoinGroupUrls({ groupUrls: values.joinSelectedGroupUrls.join('\n') }, []), /100 nhóm/);
});
