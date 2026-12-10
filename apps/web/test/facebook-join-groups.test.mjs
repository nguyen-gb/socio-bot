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
const { joinGroupChunks, joinGroupOptions, matchingJoinGroupChunkIndex, resolveJoinGroupUrls } = require(join(output, 'facebook-join-groups.js'));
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

test('splits large group lists into 100-group chunks covering all groups', () => {
  assert.deepEqual(joinGroupChunks([]), []);

  const exact200 = Array.from({ length: 200 }, (_, i) => group('a', String(i + 1)));
  const exactChunks = joinGroupChunks(joinGroupOptions(exact200, ['a']));
  assert.equal(exactChunks.length, 2);
  assert.equal(exactChunks[0].label, 'Phần 1 (1–100)');
  assert.equal(exactChunks[1].label, 'Phần 2 (101–200)');
  assert.equal(exactChunks[0].urls.length, 100);
  assert.equal(exactChunks[1].urls.length, 100);

  const total243 = Array.from({ length: 243 }, (_, i) => group('a', String(i + 1)));
  const options243 = joinGroupOptions(total243, ['a']);
  const chunks243 = joinGroupChunks(options243);
  assert.equal(chunks243.length, 3);
  assert.deepEqual(chunks243.map(c => c.label), ['Phần 1 (1–100)', 'Phần 2 (101–200)', 'Phần 3 (201–243)']);
  assert.deepEqual(chunks243.map(c => c.urls.length), [100, 100, 43]);

  const combined = new Set();
  for (const chunk of chunks243) {
    const resolved = resolveJoinGroupUrls({ joinSource: 'SYNCED', joinSourceAccountIds: ['a'], joinSelectedGroupUrls: chunk.urls }, total243);
    assert.equal(resolved.length, chunk.urls.length);
    for (const item of resolved) combined.add(item);
  }
  assert.equal(combined.size, 243);
});

test('matches selected URLs to active chunk regardless of order', () => {
  const many = Array.from({ length: 243 }, (_, i) => group('a', String(i + 1)));
  const chunks = joinGroupChunks(joinGroupOptions(many, ['a']));
  assert.equal(matchingJoinGroupChunkIndex(undefined, chunks), undefined);
  assert.equal(matchingJoinGroupChunkIndex([], chunks), undefined);
  assert.equal(matchingJoinGroupChunkIndex([...chunks[1].urls].reverse(), chunks), 2);
  assert.equal(matchingJoinGroupChunkIndex(chunks[1].urls.slice(0, 99), chunks), undefined);
  assert.equal(matchingJoinGroupChunkIndex([...chunks[2].urls, chunks[0].urls[0]], chunks), undefined);
});
