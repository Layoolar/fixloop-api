import type { Config } from "./config.js";
import { getPrisma } from "./db.js";
import type { AppDeps } from "./deps.js";
import { createTelegramClient } from "./integrations/telegram/client.js";
import { createSlackClient } from "./integrations/slack/client.js";
import { createHelpdeskClient } from "./integrations/helpdesk/client.js";
import { createWhatsAppClient } from "./integrations/whatsapp/client.js";
import { createTrackerClient } from "./integrations/trackers/client.js";
import { createGitHubClient } from "./integrations/github/client.js";
import { BackgroundQueue } from "./jobs/queue.js";
import { logger } from "./lib/logger.js";
import { joinIfDuplicate } from "./issues/duplicates.js";
import { runPeriodicChecks } from "./workspace/metrics.js";
import { autoInvestigate } from "./tasks/investigate.js";
import { createOidcVerifier } from "./tasks/oidc.js";
import { sweepTasks } from "./tasks/service.js";
import { cleanupDbSetups, deleteExpiredSessions } from "./setup/db-setup.js";
import { deleteOldShopNonces } from "./shops/service.js";
import { createAnthropicSetupHelper } from "./setup/helper.js";
import { createResendEmail, sendNudges } from "./setup/nudges.js";
import { createBasicTriageClient } from "./triage/basic.js";
import { createAnthropicTriageClient } from "./triage/client.js";
import { TriageScheduler } from "./triage/service.js";
import { createAnthropicQuickAnswerClient, writeQuickAnswer } from "./replies/quick.js";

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
  const deps: AppDeps = {
    db,
    config,
    queue,
    telegram: createTelegramClient(),
    slack: createSlackClient(),
    helpdesk: createHelpdeskClient(),
    whatsapp: createWhatsAppClient(),
    trackers: createTrackerClient(),
    github,
    oidc: createOidcVerifier({ audience: config.OIDC_AUDIENCE }),
    // Quick answers run on our model; without a key there are none (investigations still draft).
    setupHelper: config.ANTHROPIC_API_KEY ? createAnthropicSetupHelper({ apiKey: config.ANTHROPIC_API_KEY, model: config.HELPER_MODEL }) : undefined,
    email: config.RESEND_API_KEY ? createResendEmail({ apiKey: config.RESEND_API_KEY, from: config.EMAIL_FROM }) : undefined,
    quickAnswers: config.ANTHROPIC_API_KEY ? createAnthropicQuickAnswerClient({ apiKey: config.ANTHROPIC_API_KEY, model: config.QUICK_ANSWER_MODEL }) : undefined,
  };

  const triage = new TriageScheduler(
    db,
    // No Fixloop model key: keyword triage, and the investigation (on the customer's credential) does the thinking.
    config.ANTHROPIC_API_KEY
      ? createAnthropicTriageClient({ apiKey: config.ANTHROPIC_API_KEY, model: config.TRIAGE_MODEL })
      : createBasicTriageClient(),
    queue,
    async (issueId, outcome) => {
      // Another report of an open problem joins that issue instead of starting a second investigation.
      if (outcome.status === "ok" && (await joinIfDuplicate(deps, issueId))) return;
      await autoInvestigate(db, github, issueId, outcome);
      // No investigation running (no app connected, or not needed): answer from Knowledge.
      await writeQuickAnswer(deps, issueId, outcome);
    },
  );
  deps.triage = triage;
  deps.onInboundMessage = (issueId) => triage.schedule(issueId);
  return deps;
}

/** Every minute: expires unclaimed and overdue tasks, alerts late replies, sends weekly summaries. Returns a stop function. */
export function startSweeper(deps: AppDeps, intervalMs = 60_000): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    sweepTasks(deps.db)
      .then(async (r) => {
        if (r.expired) logger.info({ expired: r.expired }, "sweeper expired tasks");
        await deleteExpiredSessions(deps).catch(() => 0);
        await deleteOldShopNonces(deps.db).catch(() => 0);
        await sendNudges(deps).catch((err: Error) => logger.warn({ err: { message: err.message } }, "setup nudges failed"));
        await cleanupDbSetups(deps).catch((err: Error) => logger.warn({ err: { message: err.message } }, "db setup cleanup failed"));
        await runPeriodicChecks(deps);
      })
      .catch((err: Error) => logger.error({ err: { message: err.message } }, "sweeper failed"))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
