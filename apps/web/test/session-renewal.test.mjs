import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const output = await mkdtemp(join(tmpdir(), 'socio-session-renewal-'));
after(() => rm(output, { recursive: true, force: true }));
execFileSync(process.execPath, [join(dirname(require.resolve('typescript')), 'tsc.js'),
  fileURLToPath(new URL('../lib/session-renewal.ts', import.meta.url)), '--outDir', output,
  '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck'], { stdio: 'pipe', cwd: output });
const { renewalPromptState } = require(join(output, 'session-renewal.js'));

test('opens at five minutes and counts down to automatic refusal after 30 seconds', () => {
  const expiry = 600_000;
  assert.deepEqual(renewalPromptState(299_999, expiry), { deadline: undefined, remaining: 0 });
  const opened = renewalPromptState(300_000, expiry);
  assert.deepEqual(opened, { deadline: 330_000, remaining: 30 });
  assert.equal(renewalPromptState(301_000, expiry, opened.deadline).remaining, 29);
  assert.equal(renewalPromptState(329_001, expiry, opened.deadline).remaining, 1);
  assert.equal(renewalPromptState(330_000, expiry, opened.deadline).remaining, 0);
  assert.equal(renewalPromptState(400_000, expiry, opened.deadline).remaining, 0);
});

test('refusal stays dismissed and expiry or a delayed timer never restarts the prompt', () => {
  assert.equal(renewalPromptState(305_000, 600_000, 0).remaining, 0);
  assert.equal(renewalPromptState(600_000, 600_000).remaining, 0);
  assert.equal(renewalPromptState(500_000, 600_000, 330_000).remaining, 0);
  assert.equal(renewalPromptState(300_000, NaN).remaining, 0);
  // A new expiry has a separate persisted key and gets a fresh prompt.
  assert.equal(renewalPromptState(2_100_000, 2_400_000).remaining, 30);
});
