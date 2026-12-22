import { logger } from "../lib/logger.js";

/**
 * Tiny in-process background queue (enough for the MVP; Plan §5.2 step 3 says async is fine in-process).
 * Work is fire-and-forget from the request's point of view. Tests call idle() to wait for it.
 * Limitation: work in flight is lost if the process restarts; the sweeper and manual retry cover that.
 */
export class BackgroundQueue {
  private pending = new Set<Promise<void>>();

  push(label: string, fn: () => Promise<unknown>): void {
    const p = (async () => {
      try {
        await fn();
      } catch (err) {
        logger.error({ job: label, err: { message: (err as Error)?.message } }, "background job failed");
      }
    })();
    this.pending.add(p);
    void p.finally(() => this.pending.delete(p));
  }

  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }
}
