import type { Db } from "../db.js";
import { PRODUCT } from "../product.js";
import { failureHelp } from "./failure-help.js";

export type StepState = "done" | "todo" | "action_needed";

export interface SetupStep {
  key: "telegram" | "github" | "repositories" | "workflow" | "connection_test";
  state: StepState;
  detail: string;
  /** What to do next, when the step isn't done. */
  fix?: string;
  copy?: string;
}

/**
 * Setup progress, computed from what is actually connected (Plan §5.1). Nothing is stored
 * separately, so progress is "saved" by construction and can't drift from reality.
 */
export async function setupStatus(db: Db, workspaceId: string): Promise<{ steps: SetupStep[]; complete: boolean }> {
  const [telegram, installs, repos, otherChannels] = await Promise.all([
    db.telegramIntegration.findMany({ where: { workspaceId, status: { not: "removed" } } }),
    db.gitHubInstallation.findMany({ where: { workspaceId, status: { not: "removed" } } }),
    db.repository.findMany({ where: { workspaceId }, orderBy: { fullName: "asc" } }),
    // Slack, a helpdesk or WhatsApp also counts as "where issues come in".
    Promise.all([
      db.slackIntegration.findFirst({ where: { workspaceId, status: "active" }, select: { teamName: true } }),
      db.helpdeskConnection.findFirst({ where: { workspaceId, status: "active" }, select: { kind: true } }),
      db.whatsAppIntegration.findFirst({ where: { workspaceId, status: "active" }, select: { id: true } }),
    ]),
  ]);
  const [slackActive, helpdeskActive, whatsappActive] = otherChannels;
  const enabled = repos.filter((r) => r.enabled);
  const home = enabled.find((r) => r.isInvestigationHome);
  const steps: SetupStep[] = [];

  const tgActive = telegram.find((t) => t.status === "active");
  const tgError = telegram.find((t) => t.status === "error");
  steps.push(
    tgActive
      ? { key: "telegram", state: "done", detail: tgActive.kind === "shared" ? `Using the Fixloop bot @${tgActive.botUsername}` : `@${tgActive.botUsername} connected` }
      : slackActive || helpdeskActive || whatsappActive
        ? {
            key: "telegram",
            state: "done",
            detail: slackActive ? `Slack connected${slackActive.teamName ? ` (${slackActive.teamName})` : ""}` : helpdeskActive ? `${helpdeskActive.kind} connected` : "WhatsApp turned on",
          }
        : tgError
        ? { key: "telegram", state: "action_needed", detail: `@${tgError.botUsername} stopped working`, fix: "The bot token was revoked or changed. Disconnect it and connect again with the current token from @BotFather." }
        : { key: "telegram", state: "todo", detail: "No bot connected", fix: "Use the Fixloop bot, or create your own with @BotFather (/newbot) and paste its token." },
  );

  const ghActive = installs.filter((i) => i.status === "active");
  const ghSuspended = installs.find((i) => i.status === "suspended");
  steps.push(
    ghActive.length
      ? { key: "github", state: "done", detail: `Installed on ${ghActive.map((i) => i.accountLogin).join(", ")}` }
      : ghSuspended
        ? { key: "github", state: "action_needed", detail: `Suspended on ${ghSuspended.accountLogin}`, fix: "Unsuspend the GitHub App in your GitHub settings (Settings → Applications → Installed GitHub Apps)." }
        : { key: "github", state: "todo", detail: "GitHub App not installed", fix: "Install the GitHub App and pick the repositories it may use." },
  );

  if (enabled.length === 0) {
    steps.push({ key: "repositories", state: "todo", detail: "No repository enabled", fix: ghActive.length ? "Enable at least one repository below." : "Connect GitHub first." });
  } else if (!home) {
    steps.push({ key: "repositories", state: "action_needed", detail: `${enabled.length} enabled, no investigation home`, fix: "Pick the investigation home: the repo (usually your backend) that will hold the read-only database secret." });
  } else {
    const undescribed = enabled.filter((r) => !r.description).length;
    steps.push({
      key: "repositories",
      state: "done",
      detail: `${enabled.length} enabled · home: ${home.fullName}${undescribed ? ` · ${undescribed} without a description (triage works better with one)` : ""}`,
    });
  }

  const missing = enabled.filter((r) => r.workflowStatus !== "present");
  steps.push(
    enabled.length === 0
      ? { key: "workflow", state: "todo", detail: "Enable a repository first" }
      : missing.length === 0
        ? { key: "workflow", state: "done", detail: `Found in ${enabled.length === 1 ? enabled[0]!.fullName : `all ${enabled.length} repositories`}` }
        : {
            key: "workflow",
            state: missing.some((r) => r.workflowStatus === "missing") ? "action_needed" : "todo",
            detail: `Not found yet in ${missing.map((r) => r.fullName).join(", ")}`,
            fix: `Save the workflow file below as .github/workflows/${PRODUCT.workflowFile} on the default branch, add a Claude secret (CLAUDE_CODE_OAUTH_TOKEN from \`claude setup-token\` to use your Claude subscription, or ANTHROPIC_API_KEY), then click Check workflow file.`,
            copy: "CLAUDE_CODE_OAUTH_TOKEN",
          },
  );

  const tests = await db.task.findMany({
    where: { workspaceId, type: "connection_test", repositoryId: { in: enabled.map((r) => r.id) } },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  const latest = tests[0];
  const passedHome = home && tests.some((t) => t.repositoryId === home.id && t.state === "completed");
  if (passedHome) {
    steps.push({ key: "connection_test", state: "done", detail: `Passed in ${home.fullName}` });
  } else if (latest && (latest.state === "failed" || latest.state === "expired")) {
    const help = failureHelp(latest.failureCategory);
    steps.push({ key: "connection_test", state: "action_needed", detail: help?.title ?? "Last test failed", fix: help?.fix, copy: help?.copy });
  } else if (latest && ["created", "dispatched", "running"].includes(latest.state)) {
    steps.push({ key: "connection_test", state: "todo", detail: "Running in GitHub Actions…" });
  } else {
    steps.push({ key: "connection_test", state: "todo", detail: "Not run yet", fix: home ? `Click Test connection on ${home.fullName}.` : "Pick an investigation home, then click Test connection on it." });
  }

  return { steps, complete: steps.every((s) => s.state === "done") };
}
