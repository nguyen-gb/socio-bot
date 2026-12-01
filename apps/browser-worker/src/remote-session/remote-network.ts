import { randomUUID } from 'node:crypto';
import type { CDPSession } from 'playwright';
import { withDeadline } from '@socio/browser-runtime';

const LIMIT = 150;
const BODY_LIMIT = 64 * 1024;
interface Entry {
  id: string; rawId: string; url: string; method: string; resourceType: string;
  start: number; status?: number; mimeType?: string; duration?: number; size?: number;
  ended?: boolean; error?: string; redirect?: boolean; fromCache?: boolean;
  requestHeaders: Record<string, string>; responseHeaders: Record<string, string>;
  postData?: string; hasPostData?: boolean; decodedSize: number;
}
function headers(values: Record<string, unknown> = {}): Record<string, string> {
  let remaining = 16 * 1024;
  return Object.fromEntries(Object.entries(values).slice(0, 100).flatMap(([key, value]) => {
    if (remaining <= 0) return [];
    const text = String(value).slice(0, Math.min(4096, remaining));
    remaining -= key.length + text.length;
    return [[key.slice(0, 256), text]];
  }));
}

/** Read-only, opt-in diagnostics for ONE tab; never exposes arbitrary CDP commands. */
export class RemoteNetwork {
  private entries = new Map<string, Entry>();
  private current = new Map<string, string>();
  private listeners: Array<[string, (event: any) => void]> = [];
  private timer?: ReturnType<typeof setInterval>;
  private dirty = false;
  private closed = false;
  private lease = Date.now() + 45_000;
  private detailPending = false;
  constructor(private cdp: CDPSession, private tabId: string,
    private emit: (message: { type: string; [key: string]: unknown }) => void) {}

  async start() {
    this.listen('Network.requestWillBeSent', event => {
      const previous = this.lookup(event.requestId);
      if (previous && event.redirectResponse) {
        this.response(previous, event.redirectResponse);
        previous.redirect = true; previous.ended = true;
        previous.duration = Math.max(0, (event.timestamp - previous.start) * 1000);
      }
      const entry: Entry = { id: randomUUID(), rawId: event.requestId, url: String(event.request.url).slice(0, 4096),
        method: String(event.request.method).slice(0, 32), resourceType: event.type ?? 'Other', start: event.timestamp,
        requestHeaders: headers(event.request.headers), responseHeaders: {}, decodedSize: 0,
        postData: event.request.postData?.slice(0, BODY_LIMIT), hasPostData: event.request.hasPostData };
      this.entries.set(entry.id, entry); this.current.set(entry.rawId, entry.id);
      while (this.entries.size > LIMIT) {
        const old = this.entries.values().next().value!;
        this.entries.delete(old.id);
        if (this.current.get(old.rawId) === old.id) this.current.delete(old.rawId);
      }
      this.dirty = true;
    });
    this.listen('Network.responseReceived', event => {
      const entry = this.lookup(event.requestId);
      if (entry) { this.response(entry, event.response); this.dirty = true; }
    });
    this.listen('Network.dataReceived', event => {
      const entry = this.lookup(event.requestId);
      if (entry) entry.decodedSize += event.dataLength;
    });
    this.listen('Network.loadingFinished', event => this.finish(event));
    this.listen('Network.loadingFailed', event => this.finish(event));
    try {
      await withDeadline(this.cdp.send('Network.enable', {
        maxTotalBufferSize: 4 * 1024 * 1024, maxResourceBufferSize: 512 * 1024, maxPostDataSize: BODY_LIMIT,
      }), 3000, 'Không bật được Network trong thời gian chờ.');
      this.state();
      this.timer = setInterval(() => {
        if (Date.now() > this.lease) { void this.dispose(); return; }
        if (this.dirty) this.snapshot();
      }, 500);
      this.timer.unref();
    } catch (error) { await this.dispose(); throw error; }
  }
  private listen(name: string, listener: (event: any) => void) {
    this.listeners.push([name, listener]); this.cdp.on(name as any, listener);
  }
  private lookup(rawId: string) { return this.entries.get(this.current.get(rawId) ?? ''); }
  private response(entry: Entry, response: any) {
    entry.status = response.status; entry.mimeType = response.mimeType;
    entry.responseHeaders = headers(response.headers);
    entry.fromCache = Boolean(response.fromDiskCache || response.fromServiceWorker);
  }
  private finish(event: any) {
    const entry = this.lookup(event.requestId);
    if (!entry) return;
    entry.ended = true; entry.size = event.encodedDataLength;
    entry.duration = Math.max(0, (event.timestamp - entry.start) * 1000);
    entry.error = event.errorText ? String(event.errorText).slice(0, 1024) : undefined;
    this.dirty = true;
  }
  private snapshot() {
    if (this.closed) return;
    this.dirty = false;
    this.emit({ type: 'networkState', tabId: this.tabId, recording: true, entries: [...this.entries.values()].map(entry => ({
      id: entry.id, url: entry.url.slice(0, 1024), method: entry.method, resourceType: entry.resourceType,
      status: entry.status, duration: entry.duration, size: entry.size, error: entry.error,
      ended: entry.ended, fromCache: entry.fromCache,
    })) });
  }
  get active() { return !this.closed; }
  state() { this.lease = Date.now() + 45_000; this.snapshot(); }
  clear() { this.entries.clear(); this.current.clear(); this.state(); }

  async detail(id: string) {
    // Do not put response retrieval on the mouse/keyboard queue, or permit unbounded parallel body reads.
    if (this.closed) return;
    if (this.detailPending) {
      this.emit({ type: 'networkDetail', tabId: this.tabId, requestId: id, error: 'Đang đọc response khác. Bấm tải lại chi tiết sau.' });
      return;
    }
    this.detailPending = true;
    try {
      const entry = this.entries.get(id);
      if (!entry) {
        this.emit({ type: 'networkDetail', tabId: this.tabId, requestId: id, error: 'Request đã bị xóa hoặc không thuộc tab đang ghi.' });
        return;
      }
      let body: string | undefined, bodyNotice: string | undefined;
      if (!entry.ended) bodyNotice = 'Request chưa hoàn tất. Bấm tải lại chi tiết sau.';
      else if (entry.redirect) bodyNotice = 'Response chuyển hướng không có nội dung để xem.';
      else if (entry.error) bodyNotice = entry.error;
      else if (!/json|text|javascript|xml|urlencoded/i.test(entry.mimeType ?? '')) bodyNotice = 'Không tải nội dung nhị phân (ảnh/video/font).';
      else if (entry.decodedSize > 512 * 1024 || (entry.size ?? 0) > 512 * 1024) bodyNotice = 'Response lớn hơn 512 KB; chỉ hiển thị thông tin request.';
      else {
        try {
          const result = await withDeadline(this.cdp.send('Network.getResponseBody', { requestId: entry.rawId }), 3000, 'Đọc response quá thời gian chờ.');
          body = (result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body);
          if (body.length > BODY_LIMIT) { body = body.slice(0, BODY_LIMIT); bodyNotice = 'Chỉ hiển thị 65.536 ký tự đầu.'; }
        } catch { bodyNotice = 'Chrome không còn giữ response này (đã điều hướng, bộ đệm đầy hoặc request không có body).'; }
      }
      if (this.closed || this.entries.get(id) !== entry) return;
      this.emit({ type: 'networkDetail', tabId: this.tabId, requestId: id, url: entry.url,
        requestHeaders: entry.requestHeaders, responseHeaders: entry.responseHeaders,
        postData: entry.postData, postDataNotice: entry.hasPostData ? 'Payload tối đa 65.536 ký tự; file upload và một số payload có thể không được Chrome cung cấp.' : undefined,
        body, bodyNotice });
    } finally { this.detailPending = false; }
  }
  async dispose() {
    if (this.closed) return;
    this.closed = true; clearInterval(this.timer);
    for (const [name, listener] of this.listeners) this.cdp.off(name as any, listener);
    this.listeners = []; this.entries.clear(); this.current.clear();
    this.emit({ type: 'networkState', tabId: this.tabId, recording: false, entries: [] });
    await withDeadline(this.cdp.detach(), 2000, 'Network detach timed out').catch(() => undefined);
  }
}
