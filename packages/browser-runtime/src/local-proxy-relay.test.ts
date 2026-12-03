import assert from 'node:assert/strict';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createConnection, createServer as createNetServer, type Socket } from 'node:net';
import test from 'node:test';
import { createProxyRelay, isAuthenticatedSocks5Proxy, withProxyRelay } from './local-proxy-relay';

function startMockSocks5Server(options: { expectedUser: string; expectedPass: string }) {
  const connections: Array<{ username: string; password: string; atyp: number; host: string; port: number }> = [];
  const server = createNetServer((client) => {
    let stage: 'greeting' | 'auth' | 'request' | 'connected' = 'greeting';
    let buffer: Buffer = Buffer.alloc(0);
    let remote: Socket | undefined;

    client.on('data', (chunk) => {
      if (stage === 'connected') {
        remote?.write(chunk);
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      if (stage === 'greeting' && buffer.length >= 2) {
        const nmethods = buffer[1]!;
        if (buffer.length < 2 + nmethods) return;
        buffer = buffer.subarray(2 + nmethods);
        client.write(Buffer.from([0x05, 0x02]));
        stage = 'auth';
      }
      if (stage === 'auth' && buffer.length >= 2) {
        const ulen = buffer[1]!;
        if (buffer.length < 3 + ulen) return;
        const plen = buffer[2 + ulen]!;
        if (buffer.length < 3 + ulen + plen) return;
        const username = buffer.subarray(2, 2 + ulen).toString('utf8');
        const password = buffer.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
        buffer = buffer.subarray(3 + ulen + plen);
        if (username !== options.expectedUser || password !== options.expectedPass) {
          connections.push({ username, password, atyp: 0, host: '', port: 0 });
          client.end(Buffer.from([0x01, 0x01]));
          return;
        }
        client.write(Buffer.from([0x01, 0x00]));
        stage = 'request';
      }
      if (stage === 'request' && buffer.length >= 4) {
        const atyp = buffer[3]!;
        let host = '';
        let offset = 4;
        if (atyp === 0x03) {
          if (buffer.length < 5) return;
          const len = buffer[4]!;
          if (buffer.length < 5 + len + 2) return;
          host = buffer.subarray(5, 5 + len).toString('utf8');
          offset = 5 + len;
        } else if (atyp === 0x01) {
          if (buffer.length < 4 + 4 + 2) return;
          host = `${buffer[4]}.${buffer[5]}.${buffer[6]}.${buffer[7]}`;
          offset = 8;
        } else {
          client.end(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const port = buffer.readUInt16BE(offset);
        const remaining = buffer.subarray(offset + 2);
        buffer = Buffer.alloc(0);
        connections.push({ username: options.expectedUser, password: options.expectedPass, atyp, host, port });

        // Connect locally on 127.0.0.1 regardless of the requested domain name so we can verify remote hostname forwarding.
        remote = createConnection({ host: '127.0.0.1', port }, () => {
          stage = 'connected';
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          if (remaining.length > 0) remote!.write(remaining);
        });
        remote.on('data', (data) => client.write(data));
        remote.on('error', () => client.destroy());
        remote.on('close', () => client.destroy());
      }
    });
    client.on('close', () => remote?.destroy());
    client.on('error', () => remote?.destroy());
  });
  return { server, connections };
}

test('identifies authenticated SOCKS5 proxies accurately', () => {
  assert.equal(isAuthenticatedSocks5Proxy(undefined), false);
  assert.equal(isAuthenticatedSocks5Proxy({ server: 'http://proxy.example:8080', username: 'u', password: 'p' }), false);
  assert.equal(isAuthenticatedSocks5Proxy({ server: 'socks5://proxy.example:1080' }), false);
  assert.equal(isAuthenticatedSocks5Proxy({ server: 'socks5://proxy.example:1080', username: 'u', password: 'p' }), true);
  assert.equal(isAuthenticatedSocks5Proxy({ server: 'socks5://u:p@proxy.example:1080' }), true);
  assert.equal(isAuthenticatedSocks5Proxy({ server: 'socks5h://proxy.example:1080', username: 'u', password: 'p' }), true);
});

test('passes through non-SOCKS5 and unauthenticated proxies unchanged', async () => {
  const httpProxy = { server: 'http://proxy.example:8080', username: 'u', password: 'p' };
  const relay = await createProxyRelay(httpProxy);
  assert.deepEqual(relay?.proxy, httpProxy);
  await relay?.close();
});

test('relays plain HTTP and CONNECT tunnels over authenticated SOCKS5 with ATYP=0x03 remote DNS', async () => {
  const target = createHttpServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`ok:${req.url}:${req.headers['proxy-authorization'] ?? 'clean'}`);
  });
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  const targetPort = (target.address() as { port: number }).port;

  const socks = startMockSocks5Server({ expectedUser: 'alice', expectedPass: 's3cr3t' });
  await new Promise<void>((resolve) => socks.server.listen(0, '127.0.0.1', resolve));
  const socksPort = (socks.server.address() as { port: number }).port;

  try {
    await withProxyRelay(
      { server: `socks5://127.0.0.1:${socksPort}`, username: 'alice', password: 's3cr3t' },
      async (effectiveProxy) => {
        assert.ok(effectiveProxy?.server.startsWith('http://127.0.0.1:'));
        const relayUrl = new URL(effectiveProxy!.server);

        // 1. Plain HTTP request through relay using a synthetic domain name (proves ATYP=0x03 remote DNS)
        const httpBody = await new Promise<string>((resolve, reject) => {
          const req = httpRequest({
            host: relayUrl.hostname,
            port: Number(relayUrl.port),
            path: `http://remote-dns.test:${targetPort}/hello?x=1`,
            method: 'GET',
            headers: { host: `remote-dns.test:${targetPort}`, 'proxy-authorization': 'should-strip' },
          }, (res) => {
            let body = '';
            res.on('data', (chunk) => { body += String(chunk); });
            res.on('end', () => resolve(body));
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(httpBody, 'ok:/hello?x=1:clean');

        // 2. HTTP CONNECT tunnel through relay with domain name (proves ATYP=0x03 remote DNS)
        const tunnelStatus = await new Promise<string>((resolve, reject) => {
          const req = httpRequest({
            host: relayUrl.hostname,
            port: Number(relayUrl.port),
            method: 'CONNECT',
            path: `tunnel-dns.test:${targetPort}`,
          });
          req.on('connect', (res, socket) => {
            assert.equal(res.statusCode, 200);
            socket.write(`GET /tunneled HTTP/1.1\r\nHost: tunnel-dns.test:${targetPort}\r\nConnection: close\r\n\r\n`);
            let raw = '';
            socket.on('data', (chunk) => { raw += String(chunk); });
            socket.on('end', () => resolve(raw));
          });
          req.on('error', reject);
          req.end();
        });
        assert.match(tunnelStatus, /ok:\/tunneled:clean/);
      },
    );

    assert.equal(socks.connections.length, 2);
    assert.deepEqual(socks.connections[0], {
      username: 'alice', password: 's3cr3t', atyp: 0x03, host: 'remote-dns.test', port: targetPort,
    });
    assert.deepEqual(socks.connections[1], {
      username: 'alice', password: 's3cr3t', atyp: 0x03, host: 'tunnel-dns.test', port: targetPort,
    });
  } finally {
    await new Promise<void>((resolve) => socks.server.close(() => resolve()));
    await new Promise<void>((resolve) => target.close(() => resolve()));
  }
});

test('returns 502 cleanly when SOCKS5 credentials are rejected', async () => {
  const socks = startMockSocks5Server({ expectedUser: 'alice', expectedPass: 'correct' });
  await new Promise<void>((resolve) => socks.server.listen(0, '127.0.0.1', resolve));
  const socksPort = (socks.server.address() as { port: number }).port;

  try {
    await withProxyRelay(
      { server: `socks5://127.0.0.1:${socksPort}`, username: 'alice', password: 'wrong' },
      async (effectiveProxy) => {
        const relayUrl = new URL(effectiveProxy!.server);
        const status = await new Promise<number>((resolve, reject) => {
          const req = httpRequest({
            host: relayUrl.hostname,
            port: Number(relayUrl.port),
            method: 'CONNECT',
            path: 'example.com:443',
          });
          req.on('connect', (res, socket) => {
            socket.destroy();
            resolve(res.statusCode ?? 0);
          });
          req.on('error', reject);
          req.end();
        });
        assert.equal(status, 502);
      },
    );
  } finally {
    await new Promise<void>((resolve) => socks.server.close(() => resolve()));
  }
});
