import type { Config } from "./config.js";
import { getPrisma } from "./db.js";
import type { AppDeps } from "./deps.js";
import { createTelegramClient } from "./integrations/telegram/client.js";
import { createGitHubClient } from "./integrations/github/client.js";
import { BackgroundQueue } from "./jobs/queue.js";
import { createAnthropicTriageClient } from "./triage/client.js";
import { TriageScheduler } from "./triage/service.js";

/** Wires real clients together for the running server. Tests build their own deps with fakes. */
export function buildDeps(config: Config): AppDeps {
  const db = getPrisma();
  const queue = new BackgroundQueue();
  const github = createGitHubClient({
    appId: config.GITHUB_APP_ID,
    privateKeyPem: config.GITHUB_APP_PRIVATE_KEY,
    clientId: config.GITHUB_APP_CLIENT_ID,
    clientSecret: config.GITHUB_APP_CLIENT_SECRET,
  });
  const deps: AppDeps = { db, config, queue, telegram: createTelegramClient(), github };

  const triage = new TriageScheduler(
    db,
    createAnthropicTriageClient({ apiKey: config.ANTHROPIC_API_KEY, model: config.TRIAGE_MODEL }),
    queue,
  );
  deps.triage = triage;
  deps.onInboundMessage = (issueId) => triage.schedule(issueId);
  return deps;
}
