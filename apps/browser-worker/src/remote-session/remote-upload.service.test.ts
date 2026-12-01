import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { RemoteUploadService } from './remote-upload.service';

const id = '00000000-0000-4000-8000-000000000001';
const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const asset = { id, contentType: 'image/png', storageUri: 'fixture', sizeBytes: BigInt(bytes.length), checksum: createHash('sha256').update(bytes).digest('hex') };
const videoId = '00000000-0000-4000-8000-000000000002';
const videoBytes = Buffer.from('00000018667479706d703432000000006d70343269736f6d000000086d646174', 'hex');
const videoAsset = { id: videoId, contentType: 'video/mp4', storageUri: 'video', sizeBytes: BigInt(videoBytes.length), checksum: createHash('sha256').update(videoBytes).digest('hex') };

function mediaFixture(assets: any[], storage = async (uri: string) => uri === 'video' ? videoBytes : bytes) {
  return new RemoteUploadService({
    browserSession: { findFirst: async () => ({ profile: { organizationId: 'workspace' } }) },
    mediaAsset: { findMany: async () => assets },
  } as never, { getBytes: storage } as never);
}

test('mixed images and MP4 retain selection order and safe filenames', async () => {
  const files = await mediaFixture([asset, videoAsset]).load('session', [videoId, id]);
  assert.deepEqual(files.map(file => [file.name, file.mimeType]), [[`${videoId}.mp4`, 'video/mp4'], [`${id}.png`, 'image/png']]);
  assert.deepEqual(files[0]?.buffer, videoBytes);
});

test('reject oversized media and batches before reading storage', async () => {
  const storage = async () => { throw new Error('must not read'); };
  for (const oversized of [{ ...asset, sizeBytes: 10n * 1024n * 1024n + 1n }, { ...videoAsset, sizeBytes: 25n * 1024n * 1024n + 1n }]) {
    await assert.rejects(mediaFixture([oversized], storage).load('session', [oversized.id]), /giới hạn dung lượng/);
  }
  const batch = Array.from({ length: 5 }, (_, index) => ({ ...videoAsset, id: `00000000-0000-4000-8000-00000000000${index + 1}`, sizeBytes: 25n * 1024n * 1024n }));
  await assert.rejects(mediaFixture(batch, storage).load('session', batch.map(item => item.id)), /100 MB/);
});

test('reject corrupted video, wrong content and checksum mismatch', async () => {
  for (const bad of [{ ...videoAsset, checksum: 'wrong' }, { ...videoAsset, sizeBytes: 1n }, { ...videoAsset, contentType: 'image/png' }]) {
    await assert.rejects(mediaFixture([bad]).load('session', [videoId]), /không hợp lệ/);
  }
  await assert.rejects(mediaFixture([videoAsset], async () => Buffer.alloc(videoBytes.length)).load('session', [videoId]), /không hợp lệ/);
});

test('upload reads media only from session workspace and rechecks expiry after storage read', async () => {
  let sessionReads = 0;
  const prisma = {
    browserSession: { findFirst: async (query: any) => {
      assert.equal(query.where.id, 'session'); assert.equal(query.where.mode, 'LOGIN');
      assert.deepEqual(query.where.status.in, ['RUNNING', 'IDLE']);
      assert.ok(query.where.expiresAt.gt instanceof Date);
      sessionReads++;
      return { profile: { organizationId: 'workspace' } };
    } },
    mediaAsset: { findMany: async (query: any) => { assert.equal(query.where.organizationId, 'workspace'); return [asset]; } },
  };
  const service = new RemoteUploadService(prisma as never, { getBytes: async () => bytes } as never);
  assert.equal((await service.load('session', [id])).length, 1);
  assert.equal(sessionReads, 2);
});

test('closed/expired session and foreign image fail safely', async () => {
  const objects = { getBytes: async () => { throw new Error('must not read'); } };
  await assert.rejects(new RemoteUploadService({ browserSession: { findFirst: async () => null } } as never, objects as never).load('session', [id]), /không còn/);
  await assert.rejects(new RemoteUploadService({
    browserSession: { findFirst: async () => ({ profile: { organizationId: 'workspace' } }) },
    mediaAsset: { findMany: async () => [] },
  } as never, objects as never).load('session', [id]), /không thuộc workspace/);
});

test('session closed while reading image is rejected before attachment', async () => {
  let reads = 0;
  const service = new RemoteUploadService({
    browserSession: { findFirst: async () => ++reads === 1 ? { profile: { organizationId: 'workspace' } } : null },
    mediaAsset: { findMany: async () => [asset] },
  } as never, { getBytes: async () => bytes } as never);
  await assert.rejects(service.load('session', [id]), /không còn/);
});
