import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { RemoteSessionGateway } from './remote-session.gateway';

const id = '00000000-0000-4000-8000-000000000001';
const command = JSON.stringify({ type: 'uploadImages', chooserId: id, tabId: id, mediaIds: [id] });
function fixture(reject = false) {
  const calls: string[] = [], outputs: any[] = [], relayed: any[] = [];
  const gateway = new RemoteSessionGateway({ get: () => false } as never, {
    load: async (session: string, ids: string[]) => {
      calls.push('load'); assert.equal(session, id); assert.deepEqual(ids, [id]); return [];
    },
  } as never);
  const registered = {
    clients: new Set([{ readyState: WebSocket.OPEN, send: (raw: string) => outputs.push(JSON.parse(raw)) }]),
    browser: {
      activeId: id, run: (work: () => Promise<void>) => work(),
      files: {
        assertCurrent: () => { calls.push('validate'); if (reject) throw new Error('stale chooser'); },
        apply: async () => { calls.push('apply'); }, clear: () => { calls.push('clear'); },
      },
    },
  };
  (gateway as any).sessions.set(id, registered);
  (gateway as any).publisher = { publish: async (channel: string, message: string) => relayed.push([channel, JSON.parse(message)]) };
  return { gateway, calls, outputs, relayed };
}

test('relay upload resolves media on the owning worker and acknowledges both transports', async () => {
  const f = fixture();
  await (f.gateway as any).handleRelayMessage(`socio:remote:${id}:input`, command);
  assert.deepEqual(f.calls, ['validate', 'load', 'apply']);
  assert.deepEqual(f.outputs, [{ type: 'fileUploadResult', chooserId: id, ok: true }]);
  assert.deepEqual(f.relayed, [[`socio:remote:${id}:output`, f.outputs[0]]]);
});

test('invalid chooser rejects before fetching images and returns a failure acknowledgement', async () => {
  const f = fixture(true);
  await (f.gateway as any).handleRelayMessage(`socio:remote:${id}:input`, command);
  assert.deepEqual(f.calls, ['validate', 'clear']);
  assert.equal(f.outputs[0].ok, false);
  assert.equal(f.outputs[0].message, 'stale chooser');
});
