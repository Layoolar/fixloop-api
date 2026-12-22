import type { GitHubInstallation } from "@prisma/client";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { GitHubApi } from "./integrations/github/client.js";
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
  github: GitHubApi;
  /** Called after an inbound message is stored (wired to triage). */
  onInboundMessage?: (issueId: string) => void;
  /** Schedules (re-)triage of an issue. */
  triage?: { schedule(issueId: string): void };
  /** Handles verified GitHub webhook events other than installation events (workflow_run, pull_request). */
  onGitHubEvent?: (event: string, payload: Record<string, unknown>, installation: GitHubInstallation) => Promise<void>;
}
