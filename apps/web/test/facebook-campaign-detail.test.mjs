import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const output = await mkdtemp(join(tmpdir(), 'socio-campaign-detail-test-'));
after(() => rm(output, { recursive: true, force: true }));
execFileSync(process.execPath, [join(dirname(require.resolve('typescript')), 'tsc.js'),
  fileURLToPath(new URL('../lib/facebook-campaign-detail.ts', import.meta.url)), '--outDir', output,
  '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck'], { stdio: 'pipe', cwd: output });
const { collectCampaignPhoneNumbers, extractFailureScreenshot, formatSyncCountLabel, getGroupPostLink, getLatestJobOutcome, getTaskGroupUrls, isMultiGroupPostResult, isPartialSyncJob, matchesDetailStatusFilter, summarizeCampaignTasks } = require(join(output, 'facebook-campaign-detail.js'));

test('retried/requeued task hides stale previous run result and error', () => {
  const outcome = getLatestJobOutcome({
    status: 'SCHEDULED',
    attemptCount: 0,
    lastError: 'Old error',
    runs: [{ result: { membershipStatus: 'UNKNOWN', sideEffectStarted: false, phoneNumbers: ['0901234567'] } }],
  });
  assert.equal(outcome.status, 'SCHEDULED');
  assert.equal(outcome.displayTag, 'SCHEDULED');
  assert.equal(outcome.result, undefined);
  assert.equal(outcome.error, undefined);
});

test('succeeded task shows specific outcome status without duplicating SUCCEEDED', () => {
  assert.equal(getLatestJobOutcome({
    status: 'SUCCEEDED',
    attemptCount: 1,
    lastError: 'Stale error from earlier run',
    runs: [{ result: { membershipStatus: 'JOINED' } }],
  }).displayTag, 'JOINED');

  const skipped = getLatestJobOutcome({
    status: 'SUCCEEDED',
    attemptCount: 1,
    runs: [{ result: { membershipStatus: 'SKIPPED_DUPLICATE' } }],
  });
  assert.equal(skipped.displayTag, 'SKIPPED_DUPLICATE');
  assert.equal(skipped.error, undefined);

  assert.equal(getLatestJobOutcome({
    status: 'SUCCEEDED',
    attemptCount: 1,
    runs: [{ result: {} }],
  }).displayTag, 'SUCCEEDED');
});

test('failed or requires-action task shows single task status without noisy UNKNOWN tag', () => {
  const outcome = getLatestJobOutcome({
    status: 'REQUIRES_ACTION',
    attemptCount: 1,
    lastError: 'Nhóm yêu cầu trả lời câu hỏi.',
    runs: [{ result: { membershipStatus: 'REQUIRES_ACTION' } }],
  });
  assert.equal(outcome.displayTag, 'REQUIRES_ACTION');
  assert.equal(outcome.error, 'Nhóm yêu cầu trả lời câu hỏi.');

  const failedUnknown = getLatestJobOutcome({
    status: 'FAILED',
    attemptCount: 1,
    lastError: 'Timeout',
    runs: [{ result: { membershipStatus: 'UNKNOWN' } }],
  });
  assert.equal(failedUnknown.displayTag, 'FAILED');
  assert.equal(failedUnknown.error, 'Timeout');
});

test('status filter and phone aggregation reflect only latest valid runs', () => {
  assert.equal(matchesDetailStatusFilter('SUCCEEDED', 'SUCCEEDED'), true);
  assert.equal(matchesDetailStatusFilter('REQUIRES_ACTION', 'ISSUES'), true);
  assert.equal(matchesDetailStatusFilter('FAILED', 'ISSUES'), true);
  assert.equal(matchesDetailStatusFilter('SCHEDULED', 'ACTIVE'), true);
  assert.equal(matchesDetailStatusFilter('SUCCEEDED', 'ISSUES'), false);

  const phones = collectCampaignPhoneNumbers([
    { status: 'SUCCEEDED', attemptCount: 1, runs: [{ result: { phoneNumbers: ['0901111111', '0902222222'] } }] },
    { status: 'SUCCEEDED', attemptCount: 1, runs: [{ result: { phoneNumbers: ['0902222222', '0903333333'] } }] },
    { status: 'SCHEDULED', attemptCount: 0, runs: [{ result: { phoneNumbers: ['0999999999'] } }] },
  ]);
  assert.deepEqual(phones, ['0901111111', '0902222222', '0903333333']);
});

test('getTaskGroupUrls collects primary, additionalGroups, and outcome group URLs cleanly', () => {
  const urls = getTaskGroupUrls({
    status: 'SUCCEEDED',
    attemptCount: 1,
    payload: {
      groupUrl: 'https://www.facebook.com/groups/1/',
      additionalGroups: [
        { groupUrl: 'https://www.facebook.com/groups/2/', groupName: 'Group 2' },
        { groupUrl: 'https://www.facebook.com/groups/3/', groupName: 'Group 3' },
      ],
    },
    runs: [{
      result: {
        publicationStatus: 'PUBLISHED',
        groupsRequested: 3,
        groupsPosted: 3,
        crossPostedCount: 2,
        groups: [
          { groupUrl: 'https://www.facebook.com/groups/1/', publicationStatus: 'PUBLISHED' },
          { groupUrl: 'https://www.facebook.com/groups/2/', publicationStatus: 'PUBLISHED', crossPosted: true },
          { groupUrl: 'https://www.facebook.com/groups/3/', publicationStatus: 'PUBLISHED', crossPosted: true },
        ],
      },
    }],
  });
  assert.deepEqual(urls, [
    'https://www.facebook.com/groups/1/',
    'https://www.facebook.com/groups/2/',
    'https://www.facebook.com/groups/3/',
  ]);
});

test('getGroupPostLink only shows Xem bài when postUrl belongs to the item group', () => {
  assert.equal(getGroupPostLink({
    groupUrl: 'https://www.facebook.com/groups/1/',
    postUrl: 'https://www.facebook.com/groups/1/posts/99/',
    crossPosted: false,
  }), 'https://www.facebook.com/groups/1/posts/99/');

  assert.equal(getGroupPostLink({
    groupUrl: 'https://www.facebook.com/groups/2/',
    postUrl: 'https://www.facebook.com/groups/2/permalink/555/',
    crossPosted: true,
  }), 'https://www.facebook.com/groups/2/permalink/555/');

  // Legacy/accidental primary-group link copied onto a cross-posted group must be hidden.
  assert.equal(getGroupPostLink({
    groupUrl: 'https://www.facebook.com/groups/2/',
    postUrl: 'https://www.facebook.com/groups/1/posts/99/',
    crossPosted: true,
  }), undefined);

  assert.equal(getGroupPostLink({
    groupUrl: 'https://www.facebook.com/groups/2/',
    postUrl: null,
    crossPosted: true,
  }), undefined);
});

test('SYNC partial result is never misclassified as a multi-group post and displays gentle PARTIAL_SYNC summary', () => {
  const partialSyncJob = {
    status: 'REQUIRES_ACTION',
    attemptCount: 1,
    lastError: 'Đã quét 195/201 nhóm nhưng danh sách không tải thêm; đã dừng để tránh lặp vô hạn. Hãy đồng bộ lại.',
    runs: [{
      result: {
        syncSource: 'JOINED_GROUPS_PAGE',
        complete: false,
        groupCount: 195,
        expectedGroupCount: 201,
        groups: Array.from({ length: 195 }, (_, index) => ({
          groupUrl: `https://www.facebook.com/groups/${index + 1}/`,
          groupName: `Group ${index + 1}`,
        })),
      },
    }],
  };

  assert.equal(isMultiGroupPostResult(partialSyncJob.runs[0].result), false);
  assert.equal(isPartialSyncJob(partialSyncJob), true);
  assert.equal(formatSyncCountLabel(partialSyncJob.runs[0].result), '195/201');
  assert.equal(getLatestJobOutcome(partialSyncJob).displayTag, 'PARTIAL_SYNC');

  const summary = summarizeCampaignTasks([partialSyncJob]);
  assert.deepEqual(summary, {
    total: 1,
    succeededCount: 0,
    partialSyncCount: 1,
    hardIssueCount: 0,
    activeCount: 0,
    syncedGroups: 195,
    expectedGroups: 201,
  });

  // Zero-group or challenged syncs still require hard manual attention.
  const emptyPartial = {
    status: 'REQUIRES_ACTION',
    attemptCount: 1,
    runs: [{ result: { syncSource: 'JOINED_GROUPS_PAGE', complete: false, groupCount: 0 } }],
  };
  assert.equal(isPartialSyncJob(emptyPartial), false);
  assert.equal(getLatestJobOutcome(emptyPartial).displayTag, 'REQUIRES_ACTION');

  const challengedSync = {
    status: 'REQUIRES_ACTION',
    attemptCount: 1,
    runs: [{ result: { syncSource: 'JOINED_GROUPS_PAGE', complete: false, groupCount: 20, accountChallenged: true } }],
  };
  assert.equal(isPartialSyncJob(challengedSync), false);
  assert.equal(getLatestJobOutcome(challengedSync).displayTag, 'REQUIRES_ACTION');

  // Multi-group POST result still detects as a post batch.
  assert.equal(isMultiGroupPostResult({
    groupsRequested: 3,
    groupsPosted: 3,
    groups: [{ groupUrl: 'https://www.facebook.com/groups/1/', publicationStatus: 'PUBLISHED' }],
  }), true);
});

test('extractFailureScreenshot preserves direct and shared metadata and resets on retry', () => {
  assert.deepEqual(extractFailureScreenshot({
    failureScreenshot: {
      artifactId: 'art-1',
      shared: true,
      errorKey: 'modal blocked',
      sourceTaskId: 'task-1',
      sourceTarget: 'https://www.facebook.com/groups/2005588846122641/',
      capturedAt: '2026-12-15T10:00:00.000Z',
    },
  }), {
    artifactId: 'art-1',
    shared: true,
    errorKey: 'modal blocked',
    sourceTaskId: 'task-1',
    sourceTarget: 'https://www.facebook.com/groups/2005588846122641/',
    capturedAt: '2026-12-15T10:00:00.000Z',
  });

  assert.equal(extractFailureScreenshot({ failureScreenshot: {} }), undefined);
  assert.equal(extractFailureScreenshot(null), undefined);

  const requeued = getLatestJobOutcome({
    status: 'SCHEDULED',
    attemptCount: 0,
    lastError: 'Old error',
    runs: [{ result: { failureScreenshot: { artifactId: 'art-1', shared: false } } }],
  });
  assert.equal(requeued.result, undefined);
});
