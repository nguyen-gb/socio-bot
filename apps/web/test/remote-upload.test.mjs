import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const output = await mkdtemp(join(tmpdir(), 'socio-upload-'));
after(() => rm(output, { recursive: true, force: true }));
execFileSync(process.execPath, [join(dirname(require.resolve('typescript')), 'tsc.js'),
  fileURLToPath(new URL('../app/sessions/remote-upload-validation.ts', import.meta.url)), '--outDir', output,
  '--module', 'commonjs', '--target', 'es2022', '--skipLibCheck'], { stdio: 'pipe', cwd: output });
const { remoteUploadError } = require(join(output, 'remote-upload-validation.js'));
const MB = 1024 * 1024;
const image = { type: 'image/png', size: 10 * MB };
const video = { type: 'video/mp4', size: 25 * MB };
test('remote UI accepts images and MP4 within per-file and batch limits', () => {
  assert.equal(remoteUploadError([image, video], true), '');
  assert.equal(remoteUploadError([video], false), '');
  assert.equal(remoteUploadError(Array(4).fill(video), true), '');
  assert.match(remoteUploadError(Array(5).fill(video), true), /100 MB/);
  assert.match(remoteUploadError([image, video], false), /1 file/);
  assert.match(remoteUploadError(Array(11).fill(image), true), /10 file/);
});
test('remote UI rejects oversized, empty and unsupported media', () => {
  for (const file of [{ ...video, size: video.size + 1 }, { ...image, size: image.size + 1 }, { ...video, size: 0 }]) {
    assert.match(remoteUploadError([file], true), /25 MB/);
  }
  assert.match(remoteUploadError([{ type: 'video/quicktime', size: 100 }], true), /MP4/);
});
