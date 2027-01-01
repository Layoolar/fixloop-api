import type { Repository } from "@prisma/client";
import type { AppDeps } from "../deps.js";
import type { Db } from "../db.js";
import { GitHubError } from "../integrations/github/client.js";
import { randomToken } from "../lib/crypto.js";
import { logger } from "../lib/logger.js";
import { audit } from "../lib/audit.js";
import { PRODUCT } from "../product.js";
import { createTask, dispatchTask } from "../tasks/service.js";

// Easy setup (Easy-Setup-Plan §3 Level 2): pick what people would otherwise have to choose,
// and notice the helper file without a "Check" button.

const BACKEND_WORDS = /(^|[-_.])(api|backend|server|core|platform|monolith)([-_.]|$)/;
const SERVICE_WORDS = /(^|[-_.])(service|svc|worker|app)([-_.]|$)/;
const FRONTEND_WORDS = /(^|[-_.])(frontend|front|web|ui|site|website|landing|docs|mobile|ios|android|client|dashboard|www|blog|design)([-_.]|$)/;
const BACKEND_LANGS = new Set(["go", "python", "java", "kotlin", "ruby", "php", "c#", "rust", "elixir", "scala", "clojure", "erlang"]);
const MIXED_LANGS = new Set(["typescript", "javascript"]);
const FRONT_LANGS = new Set(["html", "css", "scss", "swift", "dart", "objective-c", "vue", "svelte", "astro", "mdx"]);

/** How likely a repo is to be the one that talks to the database. */
export function homeScore(r: Pick<Repository, "fullName" | "language">): number {
  const name = r.fullName.split("/").pop()!.toLowerCase();
  let s = 0;
  if (BACKEND_WORDS.test(name)) s += 3;
  if (SERVICE_WORDS.test(name)) s += 1;
  if (FRONTEND_WORDS.test(name)) s -= 3;
  const lang = r.language?.toLowerCase();
  if (lang && BACKEND_LANGS.has(lang)) s += 2;
  else if (lang && MIXED_LANGS.has(lang)) s += 1;
  else if (lang && FRONT_LANGS.has(lang)) s -= 2;
  return s;
}

/**
 * The main app among enabled repos: the only one, or the single best score.
 * Returns the tied repos when two or more share the best score, so the person picks.
 */
export function pickHome<T extends Pick<Repository, "id" | "fullName" | "language">>(repos: T[]): { home: T } | { tied: T[] } | null {
  if (repos.length === 0) return null;
  if (repos.length === 1) return { home: repos[0]! };
  const scored = repos.map((r) => ({ r, s: homeScore(r) })).sort((a, b) => b.s - a.s);
  const best = scored[0]!.s;
  const tied = scored.filter((x) => x.s === best).map((x) => x.r);
  return tied.length === 1 ? { home: tied[0]! } : { tied };
}

/** Sets the main app when none is set and the choice is clear. Returns the repo it picked, if any. */
export async function autoPickHome(db: Db, workspaceId: string): Promise<Repository | null> {
  const enabled = await db.repository.findMany({ where: { workspaceId, enabled: true, installation: { status: "active" } }, orderBy: { fullName: "asc" } });
  if (enabled.some((r) => r.isInvestigationHome)) return null;
  const pick = pickHome(enabled);
  if (!pick || !("home" in pick)) return null;
  const home = await db.repository.update({ where: { id: pick.home.id }, data: { isInvestigationHome: true } });
  await audit(db, { workspaceId, actorType: "system", action: "repository.updated", targetType: "repository", targetId: home.id, metadata: { fields: ["isInvestigationHome"], automatic: true } });
  return home;
}

/** Instructions for a connection test; it also describes the repo unless a person wrote the description. */
export function connectionTestInstructions(repo: Pick<Repository, "descriptionSource">) {
  return { kind: "connection_test", describe: repo.descriptionSource !== "user" };
}

/** Starts a connection test on a repo (by a person, or automatically). */
export async function startConnectionTest(
  deps: Pick<AppDeps, "db" | "github">,
  repo: Repository,
  actor: { type: "user"; id: string } | { type: "system" },
) {
  const { task } = await createTask(deps.db, {
    workspaceId: repo.workspaceId,
    repositoryId: repo.id,
    type: "connection_test",
    idempotencyKey: `${repo.id}:connection_test:${randomToken(12)}`,
    instructions: connectionTestInstructions(repo),
    actor,
  });
  return dispatchTask(deps.db, deps.github, task.id, actor);
}

const RECHECK_MS = 15_000;

/** Secrets that give the runner Claude: an API key, a subscription token or the trial pass. */
export const CLAUDE_SECRETS = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "FIXLOOP_PROXY_TOKEN"] as const;

/**
 * Whether the repo has a Claude secret (its own or an organization one). null when GitHub doesn't
 * let us see secret names (the optional Secrets permission): then a person starts the test.
 */
export async function hasClaudeSecret(github: AppDeps["github"], installationId: number, fullName: string): Promise<boolean | null> {
  const isClaude = (n: string) => (CLAUDE_SECRETS as readonly string[]).includes(n);
  try {
    if ((await github.listSecretNames(installationId, fullName)).some(isClaude)) return true;
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) return null;
    throw err;
  }
  // Personal accounts have no organization secrets: GitHub answers 404 there.
  return (await github.listOrgSecretNames(installationId, fullName).catch(() => [] as string[])).some(isClaude);
}

/**
 * Starts the connection test on the main app once the helper file and a Claude secret are both
 * there and no test is running. `claudeSaved` skips the secret check right after we saved one.
 * Returns whether a test started. Never throws.
 */
export async function startTestWhenReady(
  deps: Pick<AppDeps, "db" | "github">,
  repo: Repository & { installation: { installationId: bigint | number | string } },
  opts: { claudeSaved?: boolean; actor?: { type: "user"; id: string } | { type: "system" } } = {},
): Promise<boolean> {
  try {
    if (!repo.isInvestigationHome || !repo.enabled || repo.workflowStatus !== "present") return false;
    const active = await deps.db.task.count({ where: { repositoryId: repo.id, type: "connection_test", state: { in: ["created", "dispatched", "running"] } } });
    if (active) return false;
    if (!opts.claudeSaved && (await hasClaudeSecret(deps.github, Number(repo.installation.installationId), repo.fullName)) !== true) return false;
    const { installation: _i, ...plain } = repo;
    await startConnectionTest(deps, plain as Repository, opts.actor ?? { type: "system" });
    return true;
  } catch (err) {
    logger.warn({ repo: repo.fullName, err: { message: (err as Error).message } }, "automatic connection test failed to start");
    return false;
  }
}

/**
 * Looks for the helper file in enabled repos that don't have it yet (at most every 15 seconds per
 * repo). The connection test starts on its own once the main app has the file and a Claude key:
 * when the file appears, or later when the key appears. Never throws.
 */
export async function refreshWorkflows(deps: Pick<AppDeps, "db" | "github">, workspaceId: string, now = Date.now()): Promise<void> {
  const { db, github } = deps;
  try {
    const repos = await db.repository.findMany({
      where: {
        workspaceId,
        enabled: true,
        workflowStatus: { not: "present" },
        installation: { status: "active" },
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(now - RECHECK_MS) } }],
      },
      include: { installation: true },
      take: 20,
    });
    for (const repo of repos) {
      let status: "present" | "missing";
      try {
        status = await github.getWorkflowStatus(Number(repo.installation.installationId), repo.fullName, PRODUCT.workflowFile);
      } catch (err) {
        logger.warn({ repo: repo.fullName, err: { message: (err as Error).message } }, "workflow check failed");
        continue;
      }
      // Only one request wins the change to "present", so the test starts once.
      const changed = await db.repository.updateMany({
        where: { id: repo.id, workflowStatus: { not: "present" } },
        data: { workflowStatus: status, lastCheckedAt: new Date(now) },
      });
      if (status !== "present" || changed.count === 0 || !repo.isInvestigationHome) continue;
      await startTestWhenReady(deps, { ...repo, workflowStatus: "present" });
    }

    // The file is there but no test ever ran, usually because the Claude key came later
    // (added on GitHub's own page). Look for the key at most every 15 seconds.
    const waiting = await db.repository.findMany({
      where: {
        workspaceId,
        enabled: true,
        isInvestigationHome: true,
        workflowStatus: "present",
        installation: { status: "active" },
        tasks: { none: { type: "connection_test" } },
        OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: new Date(now - RECHECK_MS) } }],
      },
      include: { installation: true },
      take: 5,
    });
    for (const repo of waiting) {
      await db.repository.update({ where: { id: repo.id }, data: { lastCheckedAt: new Date(now) } });
      await startTestWhenReady(deps, repo);
    }
  } catch (err) {
    logger.warn({ err: { message: (err as Error).message } }, "refreshWorkflows failed");
  }
}

/** GitHub's "new file" page with the helper file filled in; null when the address would be too long. */
export function helperFileUrl(fullName: string, defaultBranch: string, template: string): string | null {
  const url = `https://github.com/${fullName}/new/${encodeURIComponent(defaultBranch)}?filename=${encodeURIComponent(`.github/workflows/${PRODUCT.workflowFile}`)}&value=${encodeURIComponent(template)}`;
  return url.length <= 8000 ? url : null;
}
