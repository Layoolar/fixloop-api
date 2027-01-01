import type { GitHubInstallation } from "@prisma/client";
import type { AppDeps } from "../deps.js";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { logger } from "../lib/logger.js";

// Close the loop (Brainstorm §6): issue -> PR -> merged -> live -> every reporter told it's fixed,
// with a person approving the message. "Live" follows the workspace's deploy signal: the merge
// itself, a successful GitHub deployment to one environment, or a published release.

export const DEFAULT_FIXED_NOTICE =
  "Good news: the problem you reported has been fixed. Thanks for letting us know, and for your patience. If you still see it, just reply here.";

type Deps = Pick<AppDeps, "db" | "github">;

/** A merged PR of a fix: remember the merge commit; with deploySignal = merge it is live now. */
export async function recordMerge(db: Db, rowIds: string[], mergeSha: string | null, at = new Date()): Promise<string[]> {
  const live: string[] = [];
  for (const id of rowIds) {
    const row = await db.taskPullRequest.findUnique({ where: { id }, include: { task: { include: { workspace: true } } } });
    if (!row) continue;
    const onMerge = row.task.workspace.deploySignal === "merge";
    await db.taskPullRequest.update({
      where: { id },
      data: { mergeSha: mergeSha ?? row.mergeSha, mergedAt: row.mergedAt ?? at, ...(onMerge && !row.deployedAt ? { deployedAt: at } : {}) },
    });
    if (onMerge) live.push(row.taskId);
  }
  return [...new Set(live)];
}

interface DeploymentStatusPayload {
  action?: string;
  deployment_status?: { state?: string; environment?: string };
  deployment?: { sha?: string; ref?: string; environment?: string; created_at?: string };
  repository?: { full_name?: string; default_branch?: string };
}

interface ReleasePayload {
  action?: string;
  release?: { tag_name?: string; draft?: boolean; prerelease?: boolean; target_commitish?: string; published_at?: string | null; created_at?: string };
  repository?: { full_name?: string; default_branch?: string };
}

/** What was deployed or released: the commit or tag, and (for the fallback rule) its branch and time. */
interface Shipped {
  ref: string;
  branch: string | null;
  defaultBranch: string | null;
  at: Date;
}

/**
 * The merged Fixloop PRs of this repo that the deployed commit (or tag) includes become live.
 * GitHub's compare API says whether the merge commit is in it ("ahead" or "identical"). It needs the
 * Contents permission; without it, a deploy of the default branch that started after the merge counts.
 */
async function markLive(deps: Deps, inst: GitHubInstallation, repo: string, shipped: Shipped, signal: "deployment" | "release", environment?: string): Promise<string[]> {
  const rows = await deps.db.taskPullRequest.findMany({
    where: {
      repository: repo,
      status: "merged",
      deployedAt: null,
      mergeSha: { not: null },
      task: { workspaceId: inst.workspaceId, workspace: { deploySignal: signal } },
    },
    include: { task: { include: { workspace: true } } },
  });
  const live: string[] = [];
  for (const row of rows) {
    if (signal === "deployment" && row.task.workspace.deployEnvironment.toLowerCase() !== (environment ?? "").toLowerCase()) continue;
    let included: boolean;
    if (shipped.ref === row.mergeSha) included = true;
    else {
      try {
        const status = await deps.github.compareCommits(Number(inst.installationId), repo, row.mergeSha!, shipped.ref);
        included = status === "ahead" || status === "identical";
      } catch (err) {
        logger.info({ repo, err: { message: (err as Error).message } }, "compare unavailable: deploy tracking by branch and time");
        included = !!shipped.branch && shipped.branch === shipped.defaultBranch && !!row.mergedAt && shipped.at >= row.mergedAt;
      }
    }
    if (!included) continue;
    await deps.db.taskPullRequest.update({ where: { id: row.id }, data: { deployedAt: new Date() } });
    live.push(row.taskId);
  }
  return [...new Set(live)];
}

export async function handleDeploymentStatus(deps: Deps, payload: DeploymentStatusPayload, inst: GitHubInstallation): Promise<string[]> {
  const repo = payload.repository?.full_name;
  const sha = payload.deployment?.sha;
  const environment = payload.deployment_status?.environment ?? payload.deployment?.environment;
  if (payload.deployment_status?.state !== "success" || !repo || !sha) return [];
  const d = payload.deployment!;
  const shipped = { ref: sha, branch: d.ref && d.ref !== sha ? d.ref.replace(/^refs\/heads\//, "") : null, defaultBranch: payload.repository?.default_branch ?? null, at: d.created_at ? new Date(d.created_at) : new Date() };
  return markLive(deps, inst, repo, shipped, "deployment", environment);
}

export async function handleRelease(deps: Deps, payload: ReleasePayload, inst: GitHubInstallation): Promise<string[]> {
  const repo = payload.repository?.full_name;
  const tag = payload.release?.tag_name;
  if (!["published", "released"].includes(payload.action ?? "") || payload.release?.draft || payload.release?.prerelease || !repo || !tag) return [];
  const r = payload.release!;
  const when = r.published_at ?? r.created_at;
  const shipped = { ref: tag, branch: r.target_commitish ?? null, defaultBranch: payload.repository?.default_branch ?? null, at: when ? new Date(when) : new Date() };
  return markLive(deps, inst, repo, shipped, "release");
}

/**
 * When every PR of a fix is live: the issue is fixed, and each reporter (the issue and every
 * duplicate that joined it) gets an "it's fixed" draft for a person to approve. Returns the new drafts.
 */
export async function onFixLive(db: Db, taskId: string): Promise<string[]> {
  const task = await db.task.findUnique({ where: { id: taskId }, include: { pullRequests: true, workspace: true } });
  if (!task?.issueId || !task.pullRequests.length || task.pullRequests.some((p) => !p.deployedAt)) return [];
  const issue = await db.issue.findUnique({ where: { id: task.issueId }, include: { duplicates: true } });
  if (!issue) return [];
  const now = new Date();
  const claimed = await db.issue.updateMany({ where: { id: issue.id, fixedAt: null }, data: { fixedAt: now } });
  if (claimed.count === 0) return [];
  const body = (task.workspace.fixedNoticeText?.trim() || DEFAULT_FIXED_NOTICE).slice(0, 4000);
  const drafts: string[] = [];
  for (const target of [issue, ...issue.duplicates]) {
    if (target.status === "closed") continue;
    if (target.id !== issue.id) await db.issue.update({ where: { id: target.id }, data: { fixedAt: target.fixedAt ?? now } });
    const draft = await db.draftReply.create({
      data: { workspaceId: task.workspaceId, issueId: target.id, taskId: task.id, kind: "fixed_notice", body, originalBody: body },
    });
    drafts.push(draft.id);
  }
  await audit(db, {
    workspaceId: task.workspaceId,
    actorType: "system",
    action: "issue.fix_live",
    targetType: "issue",
    targetId: issue.id,
    metadata: { taskId, reporters: drafts.length, signal: task.workspace.deploySignal },
  });
  return drafts;
}
