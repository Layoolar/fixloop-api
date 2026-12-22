import type { Config } from "./config.js";
import { getPrisma } from "./db.js";
import type { AppDeps } from "./deps.js";
import { createTelegramClient } from "./integrations/telegram/client.js";
import { BackgroundQueue } from "./jobs/queue.js";
import { createAnthropicTriageClient } from "./triage/client.js";
import { TriageScheduler } from "./triage/service.js";

/** Wires real clients together for the running server. Tests build their own deps with fakes. */
export function buildDeps(config: Config): AppDeps {
  const db = getPrisma();
  const queue = new BackgroundQueue();
  const deps: AppDeps = { db, config, queue, telegram: createTelegramClient() };

  const triage = new TriageScheduler(
    db,
    createAnthropicTriageClient({ apiKey: config.ANTHROPIC_API_KEY, model: config.TRIAGE_MODEL }),
    queue,
  );
  deps.triage = triage;
  deps.onInboundMessage = (issueId) => triage.schedule(issueId);
  return deps;
}
