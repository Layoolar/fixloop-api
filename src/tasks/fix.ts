import type { Task } from "@prisma/client";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound } from "../lib/errors.js";
import type { GitHubApi } from "../integrations/github/client.js";
import { recordMerge } from "./deploys.js";
import { ACTIVE_STATES, createTask, dispatchTask } from "./service.js";

type Actor = { type: "user"; id: string } | { type: "system" };

/**
 * Creates and dispatches a fix task in one repository (Plan §5.3).
 * The newest completed investigation is the parent: its diagnosis and facts go into the instructions.
 * If a fix is already running for this issue in that repo, that one is returned.
 */
export async function startFix(
  db: Db,
  github: GitHubApi,
  input: { workspaceId: string; issueId: string; repositoryId?: string | null; actor: Actor; nonce: string; notes?: string | null },
): Promise<{ task: Task; created: boolean }> {
  const issue = await db.issue.findFirst({ where: { id: input.issueId, workspaceId: input.workspaceId } });
  if (!issue) throw notFound("Issue not found");
  const repositoryId = input.repositoryId ?? issue.targetRepoId ?? issue.suggestedRepoId;
  if (!repositoryId) throw badRequest("Pick the repository to fix");
  const repo = await db.repository.findFirst({ where: { id: repositoryId, workspaceId: input.workspaceId } });
  if (!repo) throw badRequest("Unknown repository");

  const active = await db.task.findFirst({
    where: { issueId: issue.id, repositoryId: repo.id, type: "fix", state: { in: ACTIVE_STATES } },
    orderBy: { createdAt: "desc" },
  });
  if (active) return { task: active, created: false };

  const investigation = await db.task.findFirst({
    where: { issueId: issue.id, type: "investigate", state: "completed" },
    orderBy: { finishedAt: "desc" },
  });
  const inv = (investigation?.result ?? null) as { diagnosis?: unknown; facts?: unknown; hypotheses?: unknown } | null;

  const { task, created } = await createTask(db, {
    workspaceId: input.workspaceId,
    repositoryId: repo.id,
    type: "fix",
    issueId: issue.id,
    parentTaskId: investigation?.id ?? null,
    idempotencyKey: `${issue.id}:fix:${repo.id}:${input.nonce}`,
    instructions: {
      kind: "fix",
      issueSummary: issue.summary,
      category: issue.category,
      severity: issue.severity,
      diagnosis: typeof inv?.diagnosis === "string" ? inv.diagnosis : null,
      facts: Array.isArray(inv?.facts) ? (inv.facts as object[]) : [],
      hypotheses: Array.isArray(inv?.hypotheses) ? (inv.hypotheses as object[]) : [],
      notes: input.notes ?? null,
    },
    actor: input.actor,
  });
  if (!created) return { task, created };
  if (issue.targetRepoId !== repo.id) await db.issue.update({ where: { id: issue.id }, data: { targetRepoId: repo.id } });
  return { task: await dispatchTask(db, github, task.id, input.actor), created };
}

interface PullRequestPayload {
  action?: string;
  number?: number;
  pull_request?: { number?: number; merged?: boolean; state?: string; head?: { ref?: string }; merge_commit_sha?: string | null; merged_at?: string | null };
  repository?: { id?: number; full_name?: string };
}

/**
 * pull_request webhook: keeps prStatus of Fixloop PRs current. Other PRs are ignored.
 * Returns the fixes that went live with this merge (deploy signal "merge").
 */
export async function handlePullRequest(db: Db, payload: PullRequestPayload, installationRef: string): Promise<{ result: "ignored" | "updated"; live: string[] }> {
  const pr = payload.pull_request;
  const repoId = payload.repository?.id;
  const number = pr?.number ?? payload.number;
  if (!pr || !repoId || !number || !["opened", "reopened", "closed"].includes(payload.action ?? "")) return { result: "ignored", live: [] };
  const status = payload.action === "closed" ? (pr.merged ? "merged" : "closed") : "open";

  // PRs of a change set (any repo of the fix, including other repos of the system).
  let live: string[] = [];
  if (payload.repository?.full_name) {
    const rows = await db.taskPullRequest.findMany({
      where: { repository: payload.repository.full_name, number, status: { not: "merged" }, task: { repository: { installationRef } } },
    });
    for (const row of rows) await db.taskPullRequest.update({ where: { id: row.id }, data: { status } });
    if (status === "merged" && rows.length) {
      live = await recordMerge(db, rows.map((r) => r.id), pr.merge_commit_sha ?? null, pr.merged_at ? new Date(pr.merged_at) : new Date());
    }
  }

  const task = await db.task.findFirst({
    where: { type: "fix", prNumber: number, repository: { githubRepoId: BigInt(repoId), installationRef } },
  });
  if (!task || task.prStatus === status) return { result: "ignored", live };
  // A merged PR stays merged even if an older "closed" event arrives late.
  if (task.prStatus === "merged") return { result: "ignored", live };
  await db.task.update({ where: { id: task.id }, data: { prStatus: status } });
  await audit(db, {
    workspaceId: task.workspaceId,
    actorType: "system",
    action: `pr.${status}`,
    targetType: "task",
    targetId: task.id,
    metadata: { prNumber: number, issueId: task.issueId },
  });
  return { result: "updated", live };
}
