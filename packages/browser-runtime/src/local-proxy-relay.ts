import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { createConnection, isIPv4, isIPv6, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type { RuntimeProxy } from './browser-runtime';

export interface ActiveProxyRelay {
  proxy: RuntimeProxy;
  close(): Promise<void>;
}

interface ParsedSocks5Upstream {
  host: string;
  port: number;
  username: string;
  password: string;
}

const SOCKS5_TIMEOUT_MS = 15_000;

/**
 * Return true when the proxy uses SOCKS5 with credentials.
 * Chromium does not support SOCKS5 username/password authentication natively,
 * so a local HTTP-to-SOCKS5h relay bridges authentication and forces remote DNS
 * resolution (`ATYP = 0x03`).
 */
export function isAuthenticatedSocks5Proxy(proxy?: RuntimeProxy): boolean {
  if (!proxy) return false;
  let parsed: URL;
  try {
    parsed = new URL(proxy.server);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'socks5:' && parsed.protocol !== 'socks5h:') {
    return false;
  }
  const hasInlineCredentials = Boolean(parsed.username || parsed.password);
  const hasExplicitCredentials = Boolean(proxy.username || proxy.password);
  return hasInlineCredentials || hasExplicitCredentials;
}

function parseSocks5Upstream(proxy: RuntimeProxy): ParsedSocks5Upstream {
  const parsed = new URL(proxy.server);
  if (parsed.protocol !== 'socks5:' && parsed.protocol !== 'socks5h:') {
    throw new Error(`Unsupported relay proxy protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = parsed.port ? Number(parsed.port) : 1080;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('Invalid SOCKS5 proxy host or port');
  }
  const username = proxy.username ?? decodeURIComponent(parsed.username);
  const password = proxy.password ?? decodeURIComponent(parsed.password);
  return { host, port, username, password };
}

function parseAuthority(authority: string, defaultPort: number): { host: string; port: number } {
  const trimmed = authority.trim();
  if (trimmed.startsWith('[')) {
    const closing = trimmed.indexOf(']');
    if (closing === -1) throw new Error(`Invalid IPv6 target authority: ${authority}`);
    const host = trimmed.slice(1, closing);
    const rest = trimmed.slice(closing + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : defaultPort;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Invalid target port in ${authority}`);
    }
    return { host, port };
  }
  const colonIndex = trimmed.lastIndexOf(':');
  if (colonIndex !== -1) {
    const host = trimmed.slice(0, colonIndex);
    const port = Number(trimmed.slice(colonIndex + 1));
    if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new Error(`Invalid target port in ${authority}`);
    }
    return { host, port };
  }
  if (!trimmed) throw new Error('Target authority is empty');
  return { host: trimmed, port: defaultPort };
}

function encodeIPv6(ip: string): Buffer {
  const normalized = ip.split('%')[0] ?? ip;
  const [leftRaw, rightRaw] = normalized.split('::');
  const parseGroups = (segment: string): number[] => {
    if (!segment) return [];
    const parts = segment.split(':');
    const groups: number[] = [];
    for (const part of parts) {
      if (part.includes('.')) {
        const octets = part.split('.').map(Number);
        if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) {
          throw new Error(`Invalid IPv4-mapped IPv6 address: ${ip}`);
        }
        groups.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        const value = Number.parseInt(part, 16);
        if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
          throw new Error(`Invalid IPv6 group in ${ip}`);
        }
        groups.push(value);
      }
    }
    return groups;
  };
  const left = parseGroups(leftRaw ?? '');
  const right = rightRaw !== undefined ? parseGroups(rightRaw) : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (rightRaw === undefined && missing !== 0)) {
    throw new Error(`Invalid IPv6 address: ${ip}`);
  }
  const all = [...left, ...Array<number>(missing).fill(0), ...right];
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt16BE(all[i]!, i * 2);
  }
  return out;
}

function encodeTargetAddress(host: string, port: number): Buffer {
  const portBuffer = Buffer.alloc(2);
  portBuffer.writeUInt16BE(port, 0);

  if (isIPv4(host)) {
    const octets = host.split('.').map(Number);
    return Buffer.concat([Buffer.from([0x01, ...octets]), portBuffer]);
  }
  if (isIPv6(host)) {
    return Buffer.concat([Buffer.from([0x04]), encodeIPv6(host), portBuffer]);
  }
  // Always use ATYP 0x03 (DOMAINNAME) so DNS resolution happens remotely at the SOCKS5 proxy.
  const domainBytes = Buffer.from(host, 'utf8');
  if (domainBytes.length === 0 || domainBytes.length > 255) {
    throw new Error(`Invalid target hostname length: ${host}`);
  }
  return Buffer.concat([Buffer.from([0x03, domainBytes.length]), domainBytes, portBuffer]);
}

async function openSocks5Tunnel(
  upstream: ParsedSocks5Upstream,
  targetHost: string,
  targetPort: number,
  timeoutMs = SOCKS5_TIMEOUT_MS,
): Promise<{ socket: Socket; trailing: Buffer }> {
  const socket = createConnection({ host: upstream.host, port: upstream.port });
  socket.setNoDelay(true);

  let buffer: Buffer = Buffer.alloc(0);
  let settled = false;
  let waitingNotify: (() => void) | undefined;
  let failure: Error | undefined;

  const fail = (err: Error) => {
    if (settled) return;
    failure = err;
    waitingNotify?.();
  };

  const onData = (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    waitingNotify?.();
  };
  const onError = (err: Error) => fail(err);
  const onClose = () => fail(new Error('SOCKS5 upstream closed connection during handshake'));

  socket.on('data', onData);
  socket.once('error', onError);
  socket.once('close', onClose);

  const timer = setTimeout(() => {
    fail(new Error('SOCKS5 handshake timed out'));
  }, timeoutMs);
  timer.unref?.();

  const readExact = async (bytes: number): Promise<Buffer> => {
    while (buffer.length < bytes) {
      if (failure) throw failure;
      await new Promise<void>((resolve) => {
        waitingNotify = resolve;
      });
      waitingNotify = undefined;
    }
    const slice = buffer.subarray(0, bytes);
    buffer = buffer.subarray(bytes);
    return slice;
  };

  const writeAll = (payload: Buffer): Promise<void> => new Promise((resolve, reject) => {
    socket.write(payload, (err) => (err ? reject(err) : resolve()));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      if (failure) { reject(failure); return; }
      socket.once('connect', resolve);
      const waitErr = (err: Error) => reject(err);
      socket.once('error', waitErr);
    });

    // Greeting: VER=5, NMETHODS=1, METHOD=2 (Username/Password)
    await writeAll(Buffer.from([0x05, 0x01, 0x02]));
    const greetingReply = await readExact(2);
    if (greetingReply[0] !== 0x05 || greetingReply[1] !== 0x02) {
      throw new Error(`SOCKS5 proxy rejected username/password auth (method=${greetingReply[1]})`);
    }

    // RFC 1929 Username/Password sub-negotiation
    const userBytes = Buffer.from(upstream.username, 'utf8');
    const passBytes = Buffer.from(upstream.password, 'utf8');
    if (userBytes.length > 255 || passBytes.length > 255) {
      throw new Error('SOCKS5 proxy credentials exceed 255 bytes');
    }
    await writeAll(Buffer.concat([
      Buffer.from([0x01, userBytes.length]),
      userBytes,
      Buffer.from([passBytes.length]),
      passBytes,
    ]));
    const authReply = await readExact(2);
    if (authReply[1] !== 0x00) {
      throw new Error('SOCKS5 proxy authentication failed');
    }

    // CONNECT request: VER=5, CMD=1 (CONNECT), RSV=0, ATYP+DST.ADDR+DST.PORT
    const addressPart = encodeTargetAddress(targetHost, targetPort);
    await writeAll(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addressPart]));

    const replyHead = await readExact(4);
    if (replyHead[0] !== 0x05 || replyHead[1] !== 0x00) {
      throw new Error(`SOCKS5 CONNECT failed with reply code ${replyHead[1]}`);
    }
    const atyp = replyHead[3];
    if (atyp === 0x01) {
      await readExact(4 + 2);
    } else if (atyp === 0x03) {
      const lenBuf = await readExact(1);
      await readExact(lenBuf[0]! + 2);
    } else if (atyp === 0x04) {
      await readExact(16 + 2);
    } else {
      throw new Error(`Unsupported SOCKS5 reply address type: ${atyp}`);
    }

    settled = true;
    const trailing = buffer;
    buffer = Buffer.alloc(0);
    return { socket, trailing };
  } catch (error) {
    settled = true;
    socket.destroy();
    throw error;
  } finally {
    clearTimeout(timer);
    socket.off('data', onData);
    socket.off('error', onError);
    socket.off('close', onClose);
  }
}

function forwardHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const clean: IncomingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'proxy-connection' || lower === 'proxy-authorization' || lower === 'connection') {
      continue;
    }
    clean[key] = value;
  }
  clean.connection = 'close';
  return clean;
}

function bridgeSockets(client: Duplex, remote: Duplex, head: Buffer, trailing: Buffer): void {
  if (trailing.length > 0) client.write(trailing);
  if (head.length > 0) remote.write(head);
  const cleanup = () => {
    if (!client.destroyed) client.destroy();
    if (!remote.destroyed) remote.destroy();
  };
  client.on('error', cleanup);
  remote.on('error', cleanup);
  client.on('close', cleanup);
  remote.on('close', cleanup);
  client.pipe(remote);
  remote.pipe(client);
}

/**
 * Start an in-process local HTTP proxy relay on 127.0.0.1 when `upstream` is an
 * authenticated SOCKS5 proxy; otherwise return `upstream` directly with a no-op
 * closer.
 */
export async function createProxyRelay(upstream?: RuntimeProxy): Promise<ActiveProxyRelay | undefined> {
  if (!upstream) return undefined;
  if (!isAuthenticatedSocks5Proxy(upstream)) {
    return { proxy: upstream, close: async () => {} };
  }

  const parsedUpstream = parseSocks5Upstream(upstream);
  const openSockets = new Set<Socket>();
  let server: Server;

  server = createServer((req, res) => {
    req.pause();
    void (async () => {
      try {
        const target = new URL(req.url ?? '/');
        const targetPort = target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80;
        const targetHost = target.hostname.replace(/^\[|\]$/g, '');
        const { socket: tunnelSocket, trailing } = await openSocks5Tunnel(parsedUpstream, targetHost, targetPort);
        openSockets.add(tunnelSocket);
        tunnelSocket.once('close', () => openSockets.delete(tunnelSocket));
        if (trailing.length > 0) {
          tunnelSocket.unshift(trailing);
        }

        const outgoing = httpRequest(
          {
            host: targetHost,
            port: targetPort,
            path: `${target.pathname}${target.search}`,
            method: req.method,
            headers: forwardHeaders(req.headers),
            createConnection: () => tunnelSocket,
          },
          (upstreamRes) => {
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, upstreamRes.headers);
            upstreamRes.pipe(res);
          },
        );
        outgoing.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.pipe(outgoing);
        req.resume();
      } catch {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      }
    })();
  });

  server.on('connection', (socket) => {
    openSockets.add(socket);
    socket.once('close', () => openSockets.delete(socket));
  });

  server.on('connect', (req, clientSocket, head) => {
    openSockets.add(clientSocket as Socket);
    clientSocket.once('close', () => openSockets.delete(clientSocket as Socket));
    void (async () => {
      try {
        const { host, port } = parseAuthority(req.url ?? '', 443);
        const { socket: tunnelSocket, trailing } = await openSocks5Tunnel(parsedUpstream, host, port);
        openSockets.add(tunnelSocket);
        tunnelSocket.once('close', () => openSockets.delete(tunnelSocket));
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        bridgeSockets(clientSocket, tunnelSocket, head, trailing);
      } catch {
        if (!clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('Failed to bind local SOCKS5 proxy relay');
  }

  return {
    proxy: { server: `http://127.0.0.1:${address.port.toString()}` },
    close: async () => {
      for (const socket of openSockets) {
        socket.destroy();
      }
      openSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export async function withProxyRelay<T>(
  proxy: RuntimeProxy | undefined,
  callback: (effectiveProxy: RuntimeProxy | undefined) => Promise<T>,
): Promise<T> {
  const relay = await createProxyRelay(proxy);
  try {
    return await callback(relay?.proxy);
  } finally {
    await relay?.close();
  }
}
