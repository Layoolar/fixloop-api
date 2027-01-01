import type { GitHubInstallation } from "@prisma/client";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { GitHubApi } from "./integrations/github/client.js";
import type { TelegramApi } from "./integrations/telegram/client.js";
import type { SlackApi } from "./integrations/slack/client.js";
import type { HelpdeskApi } from "./integrations/helpdesk/client.js";
import type { TrackerApi } from "./integrations/trackers/client.js";
import type { WhatsAppApi } from "./integrations/whatsapp/client.js";
import type { BackgroundQueue } from "./jobs/queue.js";
import type { RateLimiter } from "./lib/rate-limit.js";
import type { OidcVerifier } from "./tasks/oidc.js";
import type { CrawlIo } from "./knowledge/crawl.js";
import type { QuickAnswerClient } from "./replies/quick.js";
import type { SupabaseApi } from "./integrations/supabase/client.js";
import type { ShopTransport } from "./shops/transport.js";
import type { SetupHelperClient } from "./setup/helper.js";
import type { EmailSender } from "./setup/nudges.js";

/**
 * Everything the app needs from the outside world. Tests pass fakes for external services.
 */
export interface AppDeps {
  db: Db;
  config: Config;
  queue: BackgroundQueue;
  telegram: TelegramApi;
  slack: SlackApi;
  helpdesk: HelpdeskApi;
  trackers: TrackerApi;
  whatsapp: WhatsAppApi;
  github: GitHubApi;
  /** Verifies GitHub Actions OIDC tokens for the runner exchange. */
  oidc: OidcVerifier;
  /** Called after an inbound message is stored (wired to triage). */
  onInboundMessage?: (issueId: string) => void;
  /** Schedules (re-)triage of an issue. */
  triage?: { schedule(issueId: string): void };
  /** Called after a runner posts a final result for a task. */
  onTaskFinished?: (taskId: string) => void;
  /** Extra handling for verified GitHub webhook events (tasks already handle workflow_run). */
  onGitHubEvent?: (event: string, payload: Record<string, unknown>, installation: GitHubInstallation) => Promise<void>;
  /** Network access for website import; tests pass a fake. Defaults to the real network. */
  crawlIo?: CrawlIo;
  /** Writes quick answers from Knowledge on our side; absent without a model key. */
  quickAnswers?: QuickAnswerClient;
  /** Setup helper chat; absent without a model key. */
  setupHelper?: SetupHelperClient;
  /** Setup nudge emails; absent without RESEND_API_KEY and EMAIL_FROM. */
  email?: EmailSender;
  /** Trial Claude proxy: how we reach Anthropic; tests pass a fake. Defaults to fetch. */
  modelFetch?: typeof fetch;
  /** Supabase Management API ("Connect Supabase"); defaults to the real one. */
  supabase?: SupabaseApi;
  /** How we call a shop's plugin; tests pass a fake shop. Defaults to the guarded HTTPS caller. */
  shopTransport?: ShopTransport;
  /** Shared request counter; tests pass their own. */
  rateLimiter?: RateLimiter;
}
