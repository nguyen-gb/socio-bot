/** Bound image delivery to one in flight plus the newest pending frame.
 * Control messages do not use this queue and must never be dropped. */
export class LatestFrame {
  private pending?: string;
  private busy = false;
  private closed = false;
  private idlePromise?: Promise<void>;
  constructor(private readonly deliver: (frame: string) => Promise<unknown>) {}

  offer(frame: string) {
    if (this.closed) return;
    this.pending = frame;
    if (!this.busy) {
      this.idlePromise = this.flush();
    }
  }
  clear() { this.pending = undefined; }
  close() { this.closed = true; this.clear(); }
  whenIdle(): Promise<void> { return this.idlePromise ?? Promise.resolve(); }

  private async flush() {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      while (!this.closed && this.pending !== undefined) {
        const frame = this.pending;
        this.pending = undefined;
        await this.deliver(frame);
      }
    } catch { this.clear(); }
    finally {
      this.busy = false;
      this.idlePromise = undefined;
    }
  }
}
