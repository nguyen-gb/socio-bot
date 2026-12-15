import { createServer, type Server } from 'node:http';
import { Injectable, OnModuleDestroy, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { remoteBrowserCommandSchema } from '@socio/contracts';
import { verifyRemoteSessionToken } from '@socio/remote-session-auth';
import type { CDPSession, Page } from 'playwright';
import WebSocket, { WebSocketServer } from 'ws';
import Redis from 'ioredis';
import { withDeadline } from '@socio/browser-runtime';
import type { WorkerEnvironment } from '../config/environment';
import { RemoteBrowser } from './remote-browser';
import { LatestFrame } from './latest-frame';
import { RemoteUploadService } from './remote-upload.service';

interface RegisteredSession {
  browser: RemoteBrowser;
  clients: Set<WebSocket>;
  latestFrame?: string;
  lastCommandError?: { message: string; at: number };
  relayFrames?: LatestFrame;
  pendingMove?: { raw: string; targetTabId?: string };
  pendingWheel?: { x: number; y: number; deltaX: number; deltaY: number; targetTabId?: string };
}

interface InputViewport {
  width: number;
  height: number;
}

const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 720;
const SESSION_PROTOCOL_PREFIX = 'socio-remote.';

@Injectable()
export class RemoteSessionGateway implements OnModuleDestroy {
  private readonly inputQueues = new WeakMap<CDPSession, Promise<void>>();
  private readonly mouseStates = new WeakMap<CDPSession, { x: number; y: number; down: boolean; button: 'left' | 'middle' | 'right'; clickCount: number }>();
  private readonly inputViewports = new WeakMap<CDPSession, InputViewport>();
  private readonly sessions = new Map<string, RegisteredSession>();
  private readonly port: number;
  private readonly secret: string;
  private server?: Server;
  private webSocketServer?: WebSocketServer;
  private readonly redisUrl: string;
  private readonly relayEnabled: boolean;
  private publisher?: Redis;
  private subscriber?: Redis;
  private readonly relayedClients = new Map<string, Set<WebSocket>>();
  private readonly frameWriters = new WeakMap<WebSocket, LatestFrame>();

  private sendFrame(client: WebSocket, frame: string): Promise<void> {
    if (client.readyState !== WebSocket.OPEN) return Promise.resolve();
    let writer = this.frameWriters.get(client);
    if (!writer) {
      writer = new LatestFrame(data => new Promise<void>((resolve, reject) => {
        if (client.readyState !== WebSocket.OPEN) { resolve(); return; }
        client.send(data, error => error ? reject(error) : resolve());
      }));
      this.frameWriters.set(client, writer);
      client.once('close', () => writer!.close());
    }
    writer.offer(frame);
    return writer.whenIdle();
  }

  constructor(config: ConfigService<WorkerEnvironment, true>, @Optional() private readonly uploads?: RemoteUploadService) {
    this.port = config.get('remoteSessionPort', { infer: true });
    this.secret = config.get('remoteSessionSecret', { infer: true });
    this.redisUrl = config.get('redisUrl', { infer: true });
    this.relayEnabled = config.get('remoteSessionRedisRelay', { infer: true });
  }

  async start(): Promise<void> {
    if (this.server) return;

    if (this.relayEnabled) {
      this.publisher = new Redis(this.redisUrl, { lazyConnect: true });
      this.subscriber = new Redis(this.redisUrl, { lazyConnect: true });
      await Promise.all([this.publisher.connect(), this.subscriber.connect()]);
      this.subscriber.on('message', (channel, message) => {
        void this.handleRelayMessage(channel, message).catch(() => undefined);
      });
    }

    this.server = createServer((request, response) => {
      if (request.url === '/health') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (request.url === '/metrics') {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' });
        response.end(
          `# TYPE socio_worker_remote_sessions gauge\nsocio_worker_remote_sessions ${this.sessions.size.toString()}\n`,
        );
        return;
      }
      response.writeHead(404);
      response.end();
    });
    this.webSocketServer = new WebSocketServer({
      server: this.server,
      handleProtocols: (protocols) =>
        [...protocols].find((protocol) => protocol.startsWith(SESSION_PROTOCOL_PREFIX)) || false,
    });
    this.webSocketServer.on('connection', (socket, request) => {
      void this.acceptConnection(
        socket,
        request.url ?? '/',
        request.headers['sec-websocket-protocol'],
      );
    });

    await new Promise<void>((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(this.port, '0.0.0.0', () => resolve());
    });
  }

  async register(sessionId: string, page: Page): Promise<void> {
    if (this.sessions.has(sessionId)) {
      throw new Error(`Remote session ${sessionId} is already registered`);
    }

    let browser!: RemoteBrowser;
    browser = new RemoteBrowser(page, message => {
      if (message['type'] === 'tabChanging') {
        registered.latestFrame = undefined;
        registered.relayFrames?.clear();
        for (const client of registered.clients) this.frameWriters.get(client)?.clear();
      }
      const encoded = JSON.stringify(message);
      if (message['type'] === 'frame') {
        registered.latestFrame = encoded;
        const width = typeof message['inputWidth'] === 'number' ? message['inputWidth'] : undefined;
        const height = typeof message['inputHeight'] === 'number' ? message['inputHeight'] : undefined;
        if (width && height) this.inputViewports.set(browser.cdp, { width, height });
        const waits: Array<Promise<void>> = [];
        for (const client of registered.clients) waits.push(this.sendFrame(client, encoded));
        if (registered.relayFrames) {
          registered.relayFrames.offer(encoded);
          waits.push(registered.relayFrames.whenIdle());
        }
        return waits.length ? Promise.all(waits).then(() => undefined) : undefined;
      }
      for (const client of registered.clients) if (client.readyState === WebSocket.OPEN
        && (message['type'] !== 'networkState' || client.bufferedAmount < 512 * 1024)) client.send(encoded);
      void this.publisher?.publish(relayChannel(sessionId, 'output'), encoded);
    }, cdp => this.queueCommand(cdp, '{"type":"release"}'));
    const registered: RegisteredSession = { browser, clients: new Set(),
      relayFrames: this.publisher ? new LatestFrame(frame => this.publisher!.publish(relayChannel(sessionId, 'output'), frame)) : undefined };
    this.sessions.set(sessionId, registered);
    await this.subscriber?.subscribe(relayChannel(sessionId, 'input'));
    await browser.start(page);
  }

  getPlatformPage(sessionId: string, home: string): Page | undefined {
    const browser = this.sessions.get(sessionId)?.browser;
    const host = new URL(home).hostname.replace(/^www\./, '');
    const matches = (page: Page | undefined) => { if (!page || page.isClosed()) return false; const name = new URL(page.url()).hostname; return name === host || name.endsWith(`.${host}`); };
    return matches(browser?.activePage) ? browser!.activePage : [...(browser?.pages.values() ?? [])].find(matches);
  }

  async unregister(sessionId: string): Promise<void> {
    const registered = this.sessions.get(sessionId);
    if (registered) {
      registered.relayFrames?.close();
      this.sessions.delete(sessionId);
      await this.subscriber?.unsubscribe(relayChannel(sessionId, 'input'));
      for (const client of registered.clients) {
        client.close(1000, 'Session closed');
      }
      await registered.browser.dispose();
      await this.publisher?.publish(relayChannel(sessionId, 'output'), JSON.stringify({ type: 'sessionClosed' }));
    }
    for (const client of this.relayedClients.get(sessionId) ?? []) {
      client.close(1000, 'Session closed');
    }
    this.relayedClients.delete(sessionId);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled(
      [...new Set([...this.sessions.keys(), ...this.relayedClients.keys()])].map((id) => this.unregister(id)),
    );
    await new Promise<void>((resolve) => {
      if (!this.webSocketServer) return resolve();
      this.webSocketServer.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
    await Promise.allSettled([
      this.subscriber?.quit() ?? Promise.resolve(),
      this.publisher?.quit() ?? Promise.resolve(),
    ]);
  }

  private async acceptConnection(
    socket: WebSocket,
    rawUrl: string,
    rawProtocol: string | string[] | undefined,
  ): Promise<void> {
    const url = new URL(rawUrl, `http://localhost:${this.port.toString()}`);
    const match = /^\/sessions\/([0-9a-f-]+)$/i.exec(url.pathname);
    const sessionId = match?.[1];
    const offeredProtocol = (Array.isArray(rawProtocol) ? rawProtocol : rawProtocol?.split(','))
      ?.map((value) => value.trim())
      .find((value) => value.startsWith(SESSION_PROTOCOL_PREFIX));
    const token = offeredProtocol?.slice(SESSION_PROTOCOL_PREFIX.length);
    if (
      !sessionId ||
      !token ||
      !verifyRemoteSessionToken(sessionId, token, this.secret)
    ) {
      socket.close(1008, 'Invalid or expired session token');
      return;
    }

    const registered = this.sessions.get(sessionId);
    if (!registered) {
      await this.attachRelay(socket, sessionId);
      return;
    }

    registered.clients.add(socket);
    socket.send(
      JSON.stringify({
        type: 'ready',
        width: VIEWPORT_WIDTH,
        height: VIEWPORT_HEIGHT,
      }),
    );
    if (registered.latestFrame) this.sendFrame(socket, registered.latestFrame);
    void this.dispatchSession(registered, '{"type":"browserState"}');
    socket.on('close', () => {
      registered.clients.delete(socket);
      void this.dispatchSession(registered, '{"type":"release"}');
    });
    socket.on('message', (data) => {
      void this.dispatchSession(registered, data.toString());
    });
  }

  private async attachRelay(socket: WebSocket, sessionId: string): Promise<void> {
    if (!this.publisher || !this.subscriber) {
      socket.close(1013, 'Browser session is not ready');
      return;
    }
    const clients = this.relayedClients.get(sessionId) ?? new Set<WebSocket>();
    if (clients.size === 0) {
      await this.subscriber.subscribe(relayChannel(sessionId, 'output'));
    }
    clients.add(socket);
    this.relayedClients.set(sessionId, clients);
    socket.send(
      JSON.stringify({
        type: 'ready',
        width: VIEWPORT_WIDTH,
        height: VIEWPORT_HEIGHT,
        relayed: true,
      }),
    );
    await this.publisher.publish(relayChannel(sessionId, 'input'), '{"type":"browserState"}');
    socket.on('message', (data) => {
      void this.publisher?.publish(
        relayChannel(sessionId, 'input'),
        data.toString(),
      );
    });
    socket.once('close', () => {
      clients.delete(socket);
      void this.publisher?.publish(relayChannel(sessionId, 'input'), '{"type":"release"}').catch(() => undefined);
      if (clients.size === 0) {
        this.relayedClients.delete(sessionId);
        void this.subscriber?.unsubscribe(relayChannel(sessionId, 'output'));
      }
    });
  }

  private async handleRelayMessage(channel: string, message: string): Promise<void> {
    const parsed = /^socio:remote:([0-9a-f-]+):(input|output)$/i.exec(channel);
    if (!parsed) return;
    const sessionId = parsed[1]!;
    if (parsed[2] === 'input') {
      const local = this.sessions.get(sessionId);
      if (local) await this.dispatchSession(local, message);
      return;
    }
    const output = JSON.parse(message) as { type: string };
    for (const client of this.relayedClients.get(sessionId) ?? []) {
      if (client.readyState === WebSocket.OPEN) {
        if (output.type === 'sessionClosed') client.close(1000, 'Session closed');
        else if (output.type === 'frame') this.sendFrame(client, message);
        else if (output.type === 'tabChanging') {
          this.frameWriters.get(client)?.clear();
          client.send(message);
        }
        else if (output.type !== 'networkState' || client.bufferedAmount < 512 * 1024) client.send(message);
      }
    }
  }

  private async dispatchSession(registered: RegisteredSession, raw: string) {
    try {
      const payload = JSON.parse(raw);
      const parsed = remoteBrowserCommandSchema.safeParse(payload);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        const command = payload && typeof payload === 'object' && 'type' in payload
          ? String((payload as { type?: unknown }).type ?? 'không xác định')
          : 'không xác định';
        const location = issue?.path.length ? ` tại ${issue.path.join('.')}` : '';
        throw new Error(`Lệnh ${command} không hợp lệ${location}: ${issue?.message ?? 'payload không đúng định dạng'}`);
      }
      // Replace consecutive queued pointer moves or wheel scrolls, without
      // reordering them across down/up, keys, navigation or a tab switch.
      const moving = parsed.data.type === 'mouse' && parsed.data.action === 'move';
      if (moving && registered.pendingMove && registered.pendingMove.targetTabId === payload.targetTabId) {
        registered.pendingMove.raw = raw;
        return;
      }
      if (parsed.data.type === 'wheel' && registered.pendingWheel && registered.pendingWheel.targetTabId === payload.targetTabId) {
        registered.pendingWheel.x = parsed.data.x;
        registered.pendingWheel.y = parsed.data.y;
        registered.pendingWheel.deltaX = clampWheelDelta(registered.pendingWheel.deltaX + parsed.data.deltaX);
        registered.pendingWheel.deltaY = clampWheelDelta(registered.pendingWheel.deltaY + parsed.data.deltaY);
        return;
      }
      const pendingMove = moving ? { raw, targetTabId: payload.targetTabId as string | undefined } : undefined;
      const pendingWheel = parsed.data.type === 'wheel'
        ? {
            x: parsed.data.x,
            y: parsed.data.y,
            deltaX: clampWheelDelta(parsed.data.deltaX),
            deltaY: clampWheelDelta(parsed.data.deltaY),
            targetTabId: payload.targetTabId as string | undefined,
          }
        : undefined;
      registered.pendingMove = pendingMove;
      registered.pendingWheel = pendingWheel;
      await registered.browser.run(async () => {
        if (pendingMove) {
          if (registered.pendingMove === pendingMove) registered.pendingMove = undefined;
          if (pendingMove.targetTabId && pendingMove.targetTabId !== registered.browser.activeId) return;
          await this.queueCommand(registered.browser.cdp, pendingMove.raw);
          return;
        }
        if (pendingWheel) {
          if (registered.pendingWheel === pendingWheel) registered.pendingWheel = undefined;
          if (pendingWheel.targetTabId && pendingWheel.targetTabId !== registered.browser.activeId) return;
          await this.queueCommand(
            registered.browser.cdp,
            JSON.stringify({
              type: 'wheel',
              x: pendingWheel.x,
              y: pendingWheel.y,
              deltaX: pendingWheel.deltaX,
              deltaY: pendingWheel.deltaY,
            }),
          );
          return;
        }
        // A click queued for the previous tab must never reach the new tab.
        if (payload.targetTabId && payload.targetTabId !== registered.browser.activeId && parsed.data.type !== 'release') return;
        if (parsed.data.type === 'uploadImages') {
          const command = parsed.data;
          const sessionId = [...this.sessions].find(([, value]) => value === registered)?.[0];
          let error: string | undefined;
          try {
            if (!sessionId || !this.uploads) throw new Error('Dịch vụ upload chưa sẵn sàng.');
            registered.browser.files.assertCurrent(command.chooserId, command.tabId, command.mediaIds.length);
            const files = await withDeadline(this.uploads.load(sessionId, command.mediaIds), 30_000,
              'Đọc file quá thời gian chờ. Hãy chọn file lại sau khi kiểm tra kết nối storage.');
            await registered.browser.files.apply(command.chooserId, command.tabId, files);
          } catch (caught) {
            error = (caught instanceof Error ? caught.message.split('\n')[0] : undefined) || 'Không thể đưa file vào trang.';
            registered.browser.files.clear(command.chooserId);
          }
          const message = JSON.stringify({ type: 'fileUploadResult', chooserId: command.chooserId, ok: !error, message: error });
          for (const client of registered.clients) if (client.readyState === WebSocket.OPEN) client.send(message);
          if (sessionId) await this.publisher?.publish(relayChannel(sessionId, 'output'), message);
          return;
        }
        if (!(await registered.browser.command(parsed.data))) await this.queueCommand(registered.browser.cdp, raw);
        if (parsed.data.type === 'browserState' && registered.latestFrame) {
          for (const client of registered.clients) this.sendFrame(client, registered.latestFrame);
          registered.relayFrames?.offer(registered.latestFrame);
        }
      });
    } catch (error) {
      const errorText = error instanceof Error ? (error.message.split('\n')[0] ?? 'Thao tác thất bại') : 'Thao tác thất bại';
      const now = Date.now();
      const lastError = registered.lastCommandError;
      if (lastError?.message === errorText && now - lastError.at < 3_000) return;
      registered.lastCommandError = { message: errorText, at: now };
      const message = JSON.stringify({ type: 'commandError', message: errorText });
      for (const client of registered.clients) if (client.readyState === WebSocket.OPEN) client.send(message);
      const id = [...this.sessions].find(([, value]) => value === registered)?.[0];
      if (id) await this.publisher?.publish(relayChannel(id, 'output'), message);
    }
  }

  private queueCommand(cdp: CDPSession, rawMessage: string): Promise<void> {
    // Mouse down/move/up and key pairs must remain ordered even over a relay.
    const next = (this.inputQueues.get(cdp) ?? Promise.resolve())
      .then(() => this.handleCommand(cdp, rawMessage));
    this.inputQueues.set(cdp, next.catch(() => undefined));
    return next;
  }

  private async handleCommand(cdp: CDPSession, rawMessage: string): Promise<void> {
    let payload: unknown;
    try {
      payload = JSON.parse(rawMessage);
    } catch {
      return;
    }
    const parsed = remoteBrowserCommandSchema.safeParse(payload);
    if (!parsed.success) return;

    const command = parsed.data;
    const viewport = this.inputViewports.get(cdp) ?? { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT };
    const mouse = this.mouseStates.get(cdp) ?? { x: 0, y: 0, down: false, button: 'left' as const, clickCount: 1 };
    this.mouseStates.set(cdp, mouse);
    if (command.type === 'release') {
      if (mouse.down) {
        mouse.down = false;
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: mouse.x, y: mouse.y, button: mouse.button, buttons: 0, clickCount: mouse.clickCount });
      }
      return;
    }
    if (command.type === 'wheel' || command.type === 'mouse') {
      mouse.x = Math.min(viewport.width - 1, Math.max(0, Math.round(command.x * viewport.width)));
      mouse.y = Math.min(viewport.height - 1, Math.max(0, Math.round(command.y * viewport.height)));
      if (command.type === 'wheel') {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mouse.x, y: mouse.y, deltaX: command.deltaX, deltaY: command.deltaY, modifiers: 0 });
      } else {
        if (command.action === 'down') {
          mouse.down = true;
          mouse.button = command.button;
          mouse.clickCount = command.clickCount;
        }
        if (command.action === 'up') mouse.down = false;
        const button = command.action === 'move' && !mouse.down ? 'none' : mouse.button;
        const buttons = mouse.down ? mouseButtonMask(mouse.button) : 0;
        const modifiers = (command.alt ? 1 : 0) | (command.ctrl ? 2 : 0) | (command.meta ? 4 : 0) | (command.shift ? 8 : 0);
        await cdp.send('Input.dispatchMouseEvent', {
          type: command.action === 'down' ? 'mousePressed' : command.action === 'up' ? 'mouseReleased' : 'mouseMoved',
          x: mouse.x, y: mouse.y, button,
          buttons, clickCount: command.action === 'move' ? 0 : mouse.clickCount,
          modifiers,
        });
      }
      return;
    }
    if (command.type === 'click') {
      const x = Math.min(viewport.width - 1, Math.max(0, Math.round(command.x * viewport.width)));
      const y = Math.min(viewport.height - 1, Math.max(0, Math.round(command.y * viewport.height)));
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: command.button,
        clickCount: 1,
      });
      await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: command.button,
        clickCount: 1,
      });
      return;
    }

    if (command.type === 'text') {
      await cdp.send('Input.insertText', { text: command.text });
      return;
    }

    if (command.type !== 'key') return;
    const key = command.key === 'Space' ? ' ' : command.key;
    const keyCode = keyCodeFor(key);
    const modifiers = (command.alt ? 1 : 0) | (command.ctrl ? 2 : 0) | (command.meta ? 4 : 0) | (command.shift ? 8 : 0);
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code: codeFor(key),
      windowsVirtualKeyCode: keyCode,
      modifiers,
    });
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code: codeFor(key),
      windowsVirtualKeyCode: keyCode,
      modifiers,
    });
  }
}

function relayChannel(sessionId: string, direction: 'input' | 'output'): string {
  return `socio:remote:${sessionId}:${direction}`;
}

function clampWheelDelta(value: number): number {
  return Math.max(-4000, Math.min(4000, value));
}

function mouseButtonMask(button: 'left' | 'middle' | 'right'): number {
  return { left: 1, right: 2, middle: 4 }[button];
}

function keyCodeFor(key: string): number {
  const named: Record<string, number> = {
    Backspace: 8, Tab: 9, Enter: 13, Escape: 27, ' ': 32, PageUp: 33,
    PageDown: 34, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38,
    ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46,
  };
  if (named[key] !== undefined) return named[key];
  if (/^F(?:[1-9]|1[0-2])$/.test(key)) return 111 + Number(key.slice(1));
  if (/^[a-z]$/i.test(key)) return key.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(key)) return key.charCodeAt(0);
  return 0;
}

function codeFor(key: string): string {
  if (/^[a-z]$/i.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  return {
    ' ': 'Space', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight',
    '\\': 'Backslash', ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period',
    '/': 'Slash', '`': 'Backquote',
  }[key] ?? key;
}
