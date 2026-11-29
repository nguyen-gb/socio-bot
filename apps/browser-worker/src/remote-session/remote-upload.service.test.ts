import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { RemoteUploadService } from './remote-upload.service';

const id = '00000000-0000-4000-8000-000000000001';
const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const asset = { id, contentType: 'image/png', storageUri: 'fixture', sizeBytes: BigInt(bytes.length), checksum: createHash('sha256').update(bytes).digest('hex') };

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
