import { randomUUID } from 'node:crypto';
import type { BrowserContext, CDPSession, Page } from 'playwright';
import { withDeadline } from '@socio/browser-runtime';
import type { RemoteBrowserCommand } from '@socio/contracts';
import { RemoteFileChooser } from './remote-file-chooser';
import { RemoteNetwork } from './remote-network';

/** One interactive browser context, never tabs from another profile/session. */
export class RemoteBrowser {
  readonly pages = new Map<string, Page>();
  activeId = '';
  cdp!: CDPSession;
  readonly files: RemoteFileChooser;
  private network?: RemoteNetwork;
  private fileListeners = new Map<Page, () => void>();
  private context: BrowserContext;
  private tail = Promise.resolve();
  private disposed = false;
  private timer?: ReturnType<typeof setInterval>;
  private lastState = '';
  private statePending = false;
  private listeners = new Map<Page, () => void>();
  private inputViewport = { width: 1280, height: 720 };
  private viewportRefresh?: Promise<void>;
  private viewportCheckedAt = 0;
  private lastFrameAckAt = 0;
  private onPage = (page: Page) => { this.track(page); void this.run(() => this.activate(page)).catch(() => undefined); };
  constructor(page: Page, private emit: (message: { type: string; [key: string]: unknown }) => unknown, private release: (cdp: CDPSession) => Promise<void>) {
    this.context = page.context();
    this.files = new RemoteFileChooser(emit, () => this.activeId);
  }
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.tail.then(() => { if (this.disposed) throw new Error('Phiên đã đóng'); return work(); });
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }
  async start(page: Page) {
    for (const tab of this.context.pages()) this.track(tab);
    this.context.on('page', this.onPage);
    await this.activate(page);
    // Status polling must never hold up keyboard/mouse input, or accumulate
    // behind a slow tab title/navigation request.
    this.timer = setInterval(() => { void this.state().catch(() => undefined); }, 2500);
    this.timer.unref();
  }
  private track(page: Page): string {
    for (const [id, existing] of this.pages) if (existing === page) return id;
    const id = randomUUID(); this.pages.set(id, page);
    this.fileListeners.set(page, this.files.attach(page, id));
    const closed = () => { this.fileListeners.get(page)?.(); this.fileListeners.delete(page); this.pages.delete(id); this.listeners.delete(page); void this.run(async () => {
      if (this.activeId === id) await this.activate([...this.pages.values()].find(p => !p.isClosed()) ?? await this.context.newPage());
      else await this.state(true);
    }).catch(() => undefined); };
    this.listeners.set(page, closed); page.on('close', closed);
    return id;
  }
  async activate(page: Page) {
    if (page.isClosed()) return;
    const id = this.track(page);
    if (this.activeId === id) { await this.state(true); return; }
    this.files.clear();
    await this.network?.dispose(); this.network = undefined;
    if (this.cdp) {
      await this.release(this.cdp).catch(() => undefined);
      await withDeadline(this.cdp.detach(), 2000, 'Detach timed out').catch(() => undefined);
    }
    this.activeId = id;
    this.lastFrameAckAt = 0;
    this.emit({ type: 'tabChanging', activeTabId: id });
    // Never overwrite the browser's configured or native viewport with 1280x720:
    // doing so contradicts desktop/native window dimensions while screencast
    // already scales frames to maxWidth: 1280, maxHeight: 720.
    const configuredViewport = typeof page.viewportSize === 'function'
      ? page.viewportSize()
      : null;
    if (configuredViewport) {
      this.inputViewport = { width: configuredViewport.width, height: configuredViewport.height };
    }
    await page.bringToFront();
    const cdp = await this.context.newCDPSession(page); this.cdp = cdp;
    await this.refreshInputViewport(page, true);
    cdp.on('Page.screencastFrame', event => {
      // A headed Chrome window can finish maximizing after the session starts,
      // and users can resize it later. Keep input coordinates tied to the live
      // CSS viewport via CDP without running page.evaluate inside the document.
      void this.refreshInputViewport(page);
      if (this.disposed || this.cdp !== cdp) {
        void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => undefined);
        return;
      }
      const delivered = this.emit({
        type: 'frame',
        tabId: id,
        data: event.data,
        width: 1280,
        height: 720,
        inputWidth: this.inputViewport.width,
        inputHeight: this.inputViewport.height,
      });
      void this.acknowledgeScreencastFrame(cdp, event.sessionId, delivered);
    });
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 720, everyNthFrame: 2 });
    await this.state(true);
  }
  private async acknowledgeScreencastFrame(
    cdp: CDPSession,
    sessionId: number,
    delivered: unknown,
  ): Promise<void> {
    if (delivered && typeof (delivered as PromiseLike<unknown>).then === 'function') {
      await Promise.race([
        Promise.resolve(delivered).catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 400)),
      ]);
    }
    const waitMs = 55 - (Date.now() - this.lastFrameAckAt);
    if (waitMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
    }
    if (this.disposed || this.cdp !== cdp) return;
    this.lastFrameAckAt = Date.now();
    await cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => undefined);
  }
  private async refreshInputViewport(page: Page, force = false): Promise<void> {
    if (!force && (Date.now() - this.viewportCheckedAt < 4000 || this.viewportRefresh)) return;
    this.viewportCheckedAt = Date.now();
    const refresh = (async () => {
      const metrics = await this.cdp?.send('Page.getLayoutMetrics').catch(() => undefined) as
        | { cssLayoutViewport?: { clientWidth?: number; clientHeight?: number }; layoutViewport?: { clientWidth?: number; clientHeight?: number } }
        | undefined;
      const layout = metrics?.cssLayoutViewport ?? metrics?.layoutViewport;
      if (layout?.clientWidth && layout?.clientHeight) {
        this.inputViewport = {
          width: Math.max(1, Math.round(layout.clientWidth)),
          height: Math.max(1, Math.round(layout.clientHeight)),
        };
        return;
      }
      const fixedViewport = typeof page.viewportSize === 'function' ? page.viewportSize() : null;
      if (fixedViewport) {
        this.inputViewport = { width: fixedViewport.width, height: fixedViewport.height };
        return;
      }
      const evaluated = await page.evaluate(() => ({
        width: Math.max(1, Math.round(window.innerWidth)),
        height: Math.max(1, Math.round(window.innerHeight)),
      })).catch(() => undefined);
      if (evaluated) this.inputViewport = evaluated;
    })();
    const tracked = refresh.finally(() => {
      if (this.viewportRefresh === tracked) this.viewportRefresh = undefined;
    });
    this.viewportRefresh = tracked;
    await tracked;
  }
  async state(force = false) {
    if (this.disposed || this.statePending) return;
    this.statePending = true;
    const cdp = this.cdp, activeId = this.activeId;
    try {
    const tabs = await Promise.all([...this.pages].filter(([, p]) => !p.isClosed()).map(async ([id, p]) => ({ id, url: p.url(), title: await withDeadline(p.title(), 1500, 'Title timed out').catch(() => '') })));
    const history = await withDeadline(cdp.send('Page.getNavigationHistory'), 1500, 'History timed out').catch(() => ({ currentIndex: 0, entries: [] }));
    if (this.disposed || cdp !== this.cdp || activeId !== this.activeId) return;
    const state = { type: 'browserState', activeTabId: this.activeId, tabs, canGoBack: history.currentIndex > 0, canGoForward: history.currentIndex < history.entries.length - 1 };
    const encoded = JSON.stringify(state);
    if (force || encoded !== this.lastState) { this.lastState = encoded; this.emit(state); }
    } finally { this.statePending = false; }
  }
  get activePage() { return this.pages.get(this.activeId); }
  async command(command: RemoteBrowserCommand): Promise<boolean> {
    const page = this.activePage;
    if (command.type === 'network') {
      if (command.action === 'stop') { await this.network?.dispose(); this.network = undefined; }
      else if (command.action === 'start' && page) {
        if (!this.network?.active) {
          this.network = new RemoteNetwork(await this.context.newCDPSession(page), this.activeId, this.emit);
          await this.network.start();
        } else this.network.state();
      } else if (command.action === 'clear') this.network?.clear();
      else this.network?.state();
      return true;
    }
    if (command.type === 'networkDetail') { void this.network?.detail(command.requestId).catch(() => undefined); return true; }
    if (command.type === 'browserState') { this.files.state(); void this.state(true).catch(() => undefined); return true; }
    if (command.type === 'cancelFileChooser') { this.files.clear(command.chooserId); return true; }
    if (command.type === 'newTab') {
      if (this.pages.size >= 20) throw new Error('Tối đa 20 tab trong một phiên');
      await this.activate(await this.context.newPage());
    } else if (command.type === 'selectTab' || command.type === 'closeTab') {
      const target = this.pages.get(command.tabId!);
      if (!target || target.isClosed()) throw new Error('Tab đã đóng hoặc không thuộc phiên này');
      if (command.type === 'selectTab') await this.activate(target);
      else {
        if (this.pages.size === 1) await this.activate(await this.context.newPage());
        else if (target === page) await this.activate([...this.pages.values()].find(p => p !== target && !p.isClosed())!);
        await target.close({ runBeforeUnload: false });
      }
    } else if (command.type === 'navigate' && page) {
      // Interactive navigation has no campaign settle/retry delay. Dispatch
      // without waiting for page load; the live stream shows loading normally.
      const result = await this.cdp.send('Page.navigate', { url: command.url });
      if (result.errorText) throw new Error(result.errorText);
    } else if (command.type === 'navigation' && page) {
      if (command.action === 'reload') {
        await this.cdp.send('Page.reload');
      } else {
        const history = await this.cdp.send('Page.getNavigationHistory');
        const entry = history.entries[history.currentIndex + (command.action === 'back' ? -1 : 1)];
        if (entry) await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
      }
    } else if (command.type === 'clipboard' && page) {
      const selectedText = await page.evaluate(() => {
        const active = document.activeElement;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
          const start = active.selectionStart;
          const end = active.selectionEnd;
          if (start !== null && end !== null && end > start) return active.value.slice(start, end);
        }
        return window.getSelection()?.toString() ?? '';
      }).catch(() => '');
      await page.keyboard.press(`${process.platform === 'darwin' ? 'Meta' : 'Control'}+${command.action === 'copy' ? 'C' : 'X'}`);
      this.emit({ type: 'clipboard', action: command.action, text: selectedText });
    } else return false;
    void this.state(true).catch(() => undefined); return true;
  }
  async dispose() {
    this.disposed = true; clearInterval(this.timer);
    await this.network?.dispose(); this.network = undefined;
    this.files.clear();
    for (const cleanup of this.fileListeners.values()) cleanup();
    this.fileListeners.clear();
    this.context.off('page', this.onPage);
    for (const [page, listener] of this.listeners) page.off('close', listener);
    this.listeners.clear();
    if (this.cdp) await withDeadline(this.cdp.detach(), 2000, 'Detach timed out').catch(() => undefined);
  }
}
