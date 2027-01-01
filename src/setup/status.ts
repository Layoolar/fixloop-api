import type { Db } from "../db.js";
import { PRODUCT } from "../product.js";
import { failureHelp, type HelpAction } from "./failure-help.js";
import { pickHome } from "./auto.js";

export type StepState = "done" | "todo" | "action_needed";

export interface SetupStep {
  key: "telegram" | "knowledge" | "try_it" | "github" | "repositories" | "workflow" | "connection_test";
  /** 1 = start answering (no GitHub), 2 = connect your app (Easy-Setup-Plan §3). */
  level: 1 | 2;
  state: StepState;
  /** Where things stand, in plain words. */
  detail: string;
  /** Why it isn't done yet, in one plain sentence (problems only). */
  why?: string;
  /** The one button to show. */
  action?: HelpAction | "connect_channel" | "add_knowledge" | "test_message" | "install_github" | "choose_home" | "run_test";
  /** Developer details: the exact technical fix. */
  fix?: string;
  copy?: string;
  /** Repos to choose between when the main app isn't clear (ids). */
  candidates?: string[];
}

type Check = { name: string; ok: boolean; detail: string };

/**
 * Setup progress, computed from what is actually connected (Plan §5.1). Nothing is stored
 * separately, so progress is "saved" by construction and can't drift from reality.
 * Wording follows Easy-Setup-Plan §6 (plain words; technical details only in `fix`).
 */
type Draft = Omit<SetupStep, "level">;
const LEVEL: Record<SetupStep["key"], 1 | 2> = { telegram: 1, knowledge: 1, try_it: 1, github: 2, repositories: 2, workflow: 2, connection_test: 2 };

export interface SetupStatus {
  steps: SetupStep[];
  /** Every step of both levels is done. A shop needs Level 1 only, unless GitHub was connected too. */
  complete: boolean;
  /** Level 1 is done: customers can reach them and answers come from Knowledge. */
  live: boolean;
  /** A WooCommerce shop is connected, so order questions are answered without Level 2. */
  shop: boolean;
}

/** A database address is saved but the check couldn't use it ("Not configured" means there is none, which is fine). */
function dbBroken(checks: Check[]): boolean {
  const db = checks.find((c) => c.name === "database");
  return !!db && !db.ok && !db.detail.startsWith("Not configured");
}

export async function setupStatus(db: Db, workspaceId: string): Promise<SetupStatus> {
  const [telegram, installs, repos, otherChannels] = await Promise.all([
    db.telegramIntegration.findMany({ where: { workspaceId, status: { not: "removed" } } }),
    db.gitHubInstallation.findMany({ where: { workspaceId, status: { not: "removed" } } }),
    db.repository.findMany({ where: { workspaceId, installation: { status: { not: "removed" } } }, orderBy: { fullName: "asc" } }),
    // Slack, a helpdesk, WhatsApp or a shop's chat box also counts as "where issues come in".
    Promise.all([
      db.slackIntegration.findFirst({ where: { workspaceId, status: "active" }, select: { teamName: true } }),
      db.helpdeskConnection.findFirst({ where: { workspaceId, status: "active" }, select: { kind: true } }),
      db.whatsAppIntegration.findFirst({ where: { workspaceId, status: "active" }, select: { id: true } }),
      db.shopConnection.findFirst({ where: { workspaceId, status: { not: "removed" } }, select: { siteUrl: true, chatEnabled: true } }),
    ]),
  ]);
  const [slackActive, helpdeskActive, whatsappActive, shop] = otherChannels;
  const shopChat = shop?.chatEnabled ? shop : null;
  const enabled = repos.filter((r) => r.enabled);
  const home = enabled.find((r) => r.isInvestigationHome);
  const steps: Draft[] = [];

  const tgActive = telegram.find((t) => t.status === "active");
  const tgError = telegram.find((t) => t.status === "error");
  steps.push(
    tgActive
      ? { key: "telegram", state: "done", detail: tgActive.kind === "shared" ? `Customers reach you through @${tgActive.botUsername} on Telegram` : `Your Telegram bot @${tgActive.botUsername} is connected` }
      : slackActive || helpdeskActive || whatsappActive || shopChat
        ? {
            key: "telegram",
            state: "done",
            detail: slackActive ? `Slack is connected${slackActive.teamName ? ` (${slackActive.teamName})` : ""}` : helpdeskActive ? `${helpdeskActive.kind} is connected` : whatsappActive ? "WhatsApp is on" : `The chat box is on at ${new URL(shopChat!.siteUrl).host}`,
          }
        : tgError
          ? {
              key: "telegram",
              state: "action_needed",
              detail: `Your Telegram bot @${tgError.botUsername} stopped working`,
              why: "Its token was changed or removed in Telegram.",
              action: "connect_channel",
              fix: "The bot token was revoked or changed. Disconnect it and connect again with the current token from @BotFather.",
            }
          : { key: "telegram", state: "todo", detail: "Pick where your customers message you", action: "connect_channel", fix: "Use the shared bot, WhatsApp or Slack, or create your own bot with @BotFather (/newbot) and paste its token." },
  );

  const [articles, workspace, firstMessage] = await Promise.all([
    db.knowledgeArticle.count({ where: { workspaceId } }),
    db.workspace.findUnique({ where: { id: workspaceId }, select: { siteStatus: true, sitePages: true, siteError: true, siteUrl: true } }),
    db.message.findFirst({ where: { workspaceId, direction: "inbound", conversation: { audience: "customer" } }, select: { id: true } }),
  ]);
  if (workspace?.siteStatus === "crawling") {
    steps.push({ key: "knowledge", state: "todo", detail: "Reading your website… (up to 2 minutes)" });
  } else if (articles > 0) {
    steps.push({
      key: "knowledge",
      state: "done",
      detail: `${PRODUCT.name} knows ${articles} article${articles === 1 ? "" : "s"} about your product${workspace?.siteStatus === "done" && workspace.sitePages ? ` (${workspace.sitePages} from your website)` : ""}`,
    });
  } else if (workspace?.siteStatus === "failed") {
    steps.push({
      key: "knowledge",
      state: "action_needed",
      detail: "We couldn't read your website",
      why: workspace.siteError ?? undefined,
      action: "add_knowledge",
      fix: "Check the address opens in a browser without signing in, or upload files / type a few questions and answers instead.",
    });
  } else {
    steps.push({ key: "knowledge", state: "todo", detail: `Teach ${PRODUCT.name} about your product`, action: "add_knowledge" });
  }
  steps.push(
    firstMessage
      ? { key: "try_it", state: "done", detail: "Your first customer message arrived" }
      : { key: "try_it", state: "todo", detail: "Message yourself a test question", action: "test_message" },
  );

  const ghActive = installs.filter((i) => i.status === "active");
  const ghSuspended = installs.find((i) => i.status === "suspended");
  steps.push(
    ghActive.length
      ? { key: "github", state: "done", detail: `Connected to ${ghActive.map((i) => i.accountLogin).join(", ")} on GitHub` }
      : ghSuspended
        ? {
            key: "github",
            state: "action_needed",
            detail: `Paused on ${ghSuspended.accountLogin}`,
            why: `${PRODUCT.name} was paused in your GitHub settings.`,
            action: "open_app_settings",
            fix: "Unsuspend the GitHub App in your GitHub settings (Settings → Applications → Installed GitHub Apps).",
          }
        : { key: "github", state: "todo", detail: "Not connected to GitHub yet", action: "install_github", fix: "Install the GitHub App and pick the repositories it may use." },
  );

  if (enabled.length === 0) {
    steps.push({
      key: "repositories",
      state: "todo",
      detail: ghActive.length ? "No app code shared with us yet" : "Connect GitHub first",
      ...(ghActive.length ? { action: "install_github" as const, why: "The GitHub connection doesn't include any code yet." } : {}),
      fix: "Give the GitHub App access to at least one repository.",
    });
  } else if (!home) {
    const pick = pickHome(enabled);
    steps.push({
      key: "repositories",
      state: "action_needed",
      detail: "Which one talks to your database?",
      why: "We couldn't tell which of your apps is the main one.",
      action: "choose_home",
      candidates: pick && "tied" in pick ? pick.tied.map((r) => r.id) : enabled.map((r) => r.id),
      fix: "Pick the investigation home: the repo (usually your backend) that will hold the read-only database secret.",
    });
  } else {
    steps.push({
      key: "repositories",
      state: "done",
      detail: enabled.length === 1 ? `Main app: ${home.fullName}` : `Main app: ${home.fullName}, plus ${enabled.length - 1} other part${enabled.length === 2 ? "" : "s"}`,
    });
  }

  // The helper file matters in the main app first; other parts only need it for fixes.
  const needFile = home ? [home] : enabled;
  const missing = needFile.filter((r) => r.workflowStatus !== "present");
  const otherMissing = enabled.filter((r) => r !== home && r.workflowStatus !== "present").length;
  steps.push(
    enabled.length === 0
      ? { key: "workflow", state: "todo", detail: "Share your app code first" }
      : missing.length === 0
        ? {
            key: "workflow",
            state: "done",
            detail: `The helper file is in ${home ? home.fullName : "your code"}${otherMissing ? ` (add it to the other ${otherMissing} too, so they can get fixes)` : ""}`,
          }
        : {
            key: "workflow",
            state: "todo",
            detail: `Add ${PRODUCT.name}'s helper file to ${missing.map((r) => r.fullName).join(", ")}`,
            action: "add_helper_file",
            fix: `Save the workflow file as .github/workflows/${PRODUCT.workflowFile} on the default branch and add a Claude secret (ANTHROPIC_API_KEY, or CLAUDE_CODE_OAUTH_TOKEN from \`claude setup-token\`). We find the file by ourselves within a few seconds.`,
            copy: "ANTHROPIC_API_KEY",
          },
  );

  const tests = await db.task.findMany({
    where: { workspaceId, type: "connection_test", repositoryId: { in: enabled.map((r) => r.id) } },
    orderBy: { createdAt: "desc" },
    take: 50,
  });
  const homeTests = home ? tests.filter((t) => t.repositoryId === home.id) : [];
  const latest = homeTests[0] ?? tests[0];
  const checks = (latest?.state === "completed" ? ((latest.result as { checks?: Check[] } | null)?.checks ?? []) : []) as Check[];
  const claude = checks.find((c) => c.name === "anthropic");
  if (latest && ["created", "dispatched", "running"].includes(latest.state)) {
    steps.push({ key: "connection_test", state: "todo", detail: "Checking everything works… (about 1–2 minutes)" });
  } else if (latest?.state === "completed" && home && latest.repositoryId === home.id && claude?.ok !== false && dbBroken(checks)) {
    const dbCheck = checks.find((c) => c.name === "database")!;
    const help = failureHelp("database_error")!;
    steps.push({
      key: "connection_test",
      state: "action_needed",
      detail: `Claude works, but ${help.title.charAt(0).toLowerCase()}${help.title.slice(1)}`,
      why: help.why,
      action: help.action,
      fix: `${help.fix} What the check said: ${dbCheck.detail}`,
      copy: help.copy,
    });
  } else if (latest?.state === "completed" && home && latest.repositoryId === home.id && claude?.ok !== false) {
    const dbCheck = checks.find((c) => c.name === "database");
    steps.push({
      key: "connection_test",
      state: "done",
      detail: `Everything works in ${home.fullName}${dbCheck?.ok ? ", including your database" : ". Your database isn't connected yet (optional)"}`,
    });
  } else if (latest?.state === "completed" && claude && !claude.ok) {
    steps.push({
      key: "connection_test",
      state: "action_needed",
      detail: "Your Claude key didn't work",
      why: "It may be missing from your GitHub, deleted or expired.",
      action: "add_claude_key",
      fix: `Add or replace the ANTHROPIC_API_KEY (or CLAUDE_CODE_OAUTH_TOKEN) secret, then run the check again. Details: ${claude.detail}`,
      copy: "ANTHROPIC_API_KEY",
    });
  } else if (latest && (latest.state === "failed" || latest.state === "expired")) {
    const help = failureHelp(latest.failureCategory);
    steps.push({ key: "connection_test", state: "action_needed", detail: help?.title ?? "The last check failed", why: help?.why, action: help?.action ?? "retry", fix: help?.fix, copy: help?.copy });
  } else {
    steps.push({
      key: "connection_test",
      state: "todo",
      detail: home?.workflowStatus === "present" ? "Ready to check everything works" : "Starts by itself once the helper file and your Claude key are in place",
      ...(home?.workflowStatus === "present" ? { action: "run_test" as const } : {}),
      fix: home ? `Click Test connection on ${home.fullName}.` : "Pick an investigation home, then click Test connection on it.",
    });
  }

  const out = steps.map((st) => ({ ...st, level: LEVEL[st.key] }));
  const channel = out[0]!;
  const live = channel.state === "done" && out.filter((st) => st.level === 1).every((st) => st.state === "done");
  return { steps: out, complete: out.every((st) => st.state === "done") || (live && !!shop && !installs.length), live, shop: !!shop };
}
