import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { TelegramApi } from "./integrations/telegram/client.js";
import type { BackgroundQueue } from "./jobs/queue.js";

/**
 * Everything the app needs from the outside world. Tests pass fakes for external services.
 */
export interface AppDeps {
  db: Db;
  config: Config;
  queue: BackgroundQueue;
  telegram: TelegramApi;
  /** Called after an inbound message is stored (wired to triage in Phase 3). */
  onInboundMessage?: (issueId: string) => void;
}
