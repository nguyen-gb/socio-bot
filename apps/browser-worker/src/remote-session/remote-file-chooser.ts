import { randomUUID } from 'node:crypto';
import type { FileChooser, Page } from 'playwright';
import type { PlatformMediaFile } from '@socio/platform-core';

/** Only a user-opened chooser may receive files; never search for an arbitrary input. */
export class RemoteFileChooser {
  private pending?: { id: string; tabId: string; chooser: FileChooser; expiresAt: number };
  private timer?: ReturnType<typeof setTimeout>;
  constructor(private emit: (message: { type: string; [key: string]: unknown }) => void,
    private activeTab: () => string) {}

  attach(page: Page, tabId: string): () => void {
    const opened = (chooser: FileChooser) => {
      if (this.activeTab() !== tabId) return;
      this.clear();
      this.pending = { id: randomUUID(), tabId, chooser, expiresAt: Date.now() + 5 * 60_000 };
      this.timer = setTimeout(() => this.clear(), 5 * 60_000);
      this.timer.unref();
      this.state();
    };
    // Includes iframe navigation: it is safer to ask the user to select again.
    const invalidated = () => { if (this.pending?.tabId === tabId) this.clear(); };
    page.on('filechooser', opened);
    page.on('framenavigated', invalidated);
    page.on('close', invalidated);
    return () => {
      invalidated();
      page.off('filechooser', opened);
      page.off('framenavigated', invalidated);
      page.off('close', invalidated);
    };
  }

  state() {
    if (!this.pending) return;
    if (Date.now() >= this.pending.expiresAt) { this.clear(); return; }
    const { id, tabId, chooser } = this.pending;
    this.emit({ type: 'fileChooser', chooserId: id, tabId, multiple: chooser.isMultiple() });
  }

  clear(id?: string) {
    if (!this.pending || (id && this.pending.id !== id)) return;
    const previous = this.pending;
    this.pending = undefined;
    clearTimeout(this.timer);
    this.emit({ type: 'fileChooserClosed', chooserId: previous.id });
    void previous.chooser.element().dispose().catch(() => undefined);
  }

  assertCurrent(id: string, tabId: string, count: number) {
    const pending = this.pending;
    if (!pending || pending.id !== id || pending.tabId !== tabId || this.activeTab() !== tabId
      || pending.chooser.page().isClosed() || Date.now() >= pending.expiresAt) {
      throw new Error('Ô chọn file đã hết hiệu lực. Hãy bấm chọn ảnh/video trên trang một lần nữa.');
    }
    if (count < 1 || count > 10 || (!pending.chooser.isMultiple() && count > 1)) {
      throw new Error('Số file không phù hợp với ô chọn file (tối đa 10 file).');
    }
    return pending;
  }

  async apply(id: string, tabId: string, files: PlatformMediaFile[]) {
    const pending = this.assertCurrent(id, tabId, files.length);
    const element = pending.chooser.element();
    const valid = await element.evaluate(input => input instanceof HTMLInputElement
      && input.isConnected && input.type === 'file' && !input.disabled && !input.webkitdirectory);
    this.assertCurrent(id, tabId, files.length);
    if (!valid) throw new Error('Ô chọn file không còn khả dụng hoặc yêu cầu chọn thư mục.');
    const accept = (await element.getAttribute('accept') ?? '').toLowerCase().split(',').map(type => type.trim()).filter(Boolean);
    this.assertCurrent(id, tabId, files.length);
    if (accept.length && files.some(file => !accept.some(type => type === file.mimeType
      || type === '*/*' || (type.endsWith('/*') && file.mimeType.startsWith(type.slice(0, -1)))
      || (type.startsWith('.') && (file.name.toLowerCase().endsWith(type)
        || (type === '.jpeg' && file.mimeType === 'image/jpeg')))))) {
      throw new Error('Ô upload này trên trang không nhận loại file đã chọn. Hãy mở đúng nút chọn ảnh/video.');
    }
    // Consume before awaiting so retries cannot attach files twice.
    this.pending = undefined;
    clearTimeout(this.timer);
    try { await pending.chooser.setFiles(files, { timeout: 15_000 }); }
    finally {
      this.emit({ type: 'fileChooserClosed', chooserId: id });
      await element.dispose().catch(() => undefined);
    }
  }
}
