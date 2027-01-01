import { Prisma, type Task, type TaskState, type TaskType } from "@prisma/client";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { conflict, HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { PRODUCT } from "../product.js";
import { failureHelp } from "../setup/failure-help.js";
import { GitHubError, type GitHubApi } from "../integrations/github/client.js";
import { LIMITS } from "./contract.js";

// Task lifecycle (Plan §12). Every state change goes through guarded updates
// (`updateMany where state in [...]`), so concurrent callers can't both win.

export const ACTIVE_STATES: TaskState[] = ["created", "dispatched", "running"];
export const FINAL_STATES: TaskState[] = ["completed", "failed", "cancelled", "expired"];

type Actor = { type: "user"; id: string } | { type: "system" } | { type: "runner"; id?: string };

const actorFields = (a: Actor) => ({ actorType: a.type, actorId: "id" in a ? (a.id ?? null) : null });

export interface CreateTaskInput {
  workspaceId: string;
  repositoryId: string;
  type: TaskType;
  issueId?: string | null;
  parentTaskId?: string | null;
  instructions: Prisma.InputJsonValue;
  idempotencyKey: string;
  actor: Actor;
}

const modeFor = (type: TaskType) => (type === "fix" ? "fix" : "investigate") as "fix" | "investigate";

/**
 * Creates a task, or returns the existing one for the same idempotency key in the same workspace.
 * Investigations may only run in the workspace's investigation-home repo (the one with the DB secret).
 */
export async function createTask(db: Db, input: CreateTaskInput): Promise<{ task: Task; created: boolean }> {
  const existing = await db.task.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
  if (existing) {
    if (existing.workspaceId !== input.workspaceId) throw conflict("Idempotency key already used");
    return { task: existing, created: false };
  }
  const repo = await db.repository.findFirst({
    where: { id: input.repositoryId, workspaceId: input.workspaceId },
    include: { installation: true },
  });
  if (!repo) throw notFound("Repository not found");
  if (!repo.enabled || repo.installation.status !== "active") {
    throw new HttpError(409, "repository_unavailable", "This repository is disabled or its GitHub installation is not active");
  }
  // The workspace home, or any repo of a system (its own workflow and secrets run the job).
  if (input.type === "investigate" && !repo.isInvestigationHome && !repo.systemId) {
    throw new HttpError(409, "not_investigation_home", "Investigations run only in the investigation-home repository");
  }
  if (input.issueId) {
    const issue = await db.issue.findFirst({ where: { id: input.issueId, workspaceId: input.workspaceId } });
    if (!issue) throw notFound("Issue not found");
  }

  try {
    const task = await db.$transaction(async (tx) => {
      const t = await tx.task.create({
        data: {
          workspaceId: input.workspaceId,
          repositoryId: repo.id,
          issueId: input.issueId ?? null,
          parentTaskId: input.parentTaskId ?? null,
          type: input.type,
          mode: modeFor(input.type),
          instructions: input.instructions,
          baseBranch: repo.defaultBranch,
          idempotencyKey: input.idempotencyKey,
          createdByUserId: input.actor.type === "user" ? input.actor.id : null,
        },
      });
      await audit(tx, {
        workspaceId: input.workspaceId,
        ...actorFields(input.actor),
        action: "task.created",
        targetType: "task",
        targetId: t.id,
        metadata: { type: t.type, repository: repo.fullName, issueId: t.issueId },
      });
      return t;
    });
    return { task, created: true };
  } catch (err) {
    // Lost a race on the idempotency key: return the winner.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await db.task.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (winner && winner.workspaceId === input.workspaceId) return { task: winner, created: false };
    }
    throw err;
  }
}

/**
 * Starts a new attempt and dispatches the workflow. Earlier attempts are superseded, so their
 * job tokens stop working for anything but a 409. On dispatch failure the task fails with a
 * category the setup page can explain.
 */
export async function dispatchTask(db: Db, github: GitHubApi, taskId: string, actor: Actor): Promise<Task> {
  const task = await db.task.findUniqueOrThrow({
    where: { id: taskId },
    include: { repository: { include: { installation: true } } },
  });
  if (task.state !== "created") throw conflict(`Task is ${task.state}, not created`, "invalid_state");

  const last = await db.taskAttempt.findFirst({ where: { taskId }, orderBy: { number: "desc" } });
  const number = (last?.number ?? 0) + 1;
  const attempt = await db.$transaction(async (tx) => {
    await tx.taskAttempt.updateMany({
      where: { taskId, state: { in: ["dispatched", "running"] } },
      data: { state: "superseded", finishedAt: new Date() },
    });
    return tx.taskAttempt.create({ data: { taskId, number } });
  });

  const repo = task.repository;
  try {
    const run = await github.dispatchWorkflow(
      Number(repo.installation.installationId),
      repo.fullName,
      PRODUCT.workflowFile,
      task.baseBranch,
      { task_id: task.id, attempt: String(number), mode: task.mode },
    );
    await db.taskAttempt.update({
      where: { id: attempt.id },
      data: { githubRunId: run.runId ? BigInt(run.runId) : null, githubRunUrl: run.runUrl ?? null },
    });
    const moved = await db.task.updateMany({
      where: { id: task.id, state: "created" },
      data: { state: "dispatched", dispatchedAt: new Date() },
    });
    if (moved.count === 0) throw conflict("Task changed while dispatching", "invalid_state");
    await db.taskEvent.create({
      data: { taskId: task.id, attemptId: attempt.id, type: "progress", message: `Dispatched attempt ${number}` },
    });
    await audit(db, {
      workspaceId: task.workspaceId,
      ...actorFields(actor),
      action: "task.dispatched",
      targetType: "task",
      targetId: task.id,
      metadata: { attempt: number, runId: run.runId ?? null },
    });
    if (task.issueId) await markIssueWorking(db, task.issueId, task.type);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const status = err instanceof GitHubError ? err.status : 0;
    const category = status === 404 ? "workflow_missing" : status === 403 ? "dispatch_forbidden" : status === 422 ? "dispatch_rejected" : "dispatch_failed";
    const summary =
      status === 404
        ? `.github/workflows/${PRODUCT.workflowFile} was not found on ${task.baseBranch} in ${repo.fullName}`
        : `Could not start the workflow: ${(err as Error).message}`.slice(0, 500);
    logger.warn({ taskId: task.id, category }, "dispatch failed");
    await db.taskAttempt.update({ where: { id: attempt.id }, data: { state: "finished", finishedAt: new Date() } });
    await finishTask(db, task.id, ["created"], { state: "failed", failureCategory: category, failureSummary: summary }, { type: "system" });
    if (category === "workflow_missing") {
      await db.repository.update({ where: { id: repo.id }, data: { workflowStatus: "missing", lastCheckedAt: new Date() } });
    }
  }
  return db.task.findUniqueOrThrow({ where: { id: task.id } });
}

/** Moves the issue to the working status for this task type. */
async function markIssueWorking(db: Db, issueId: string, type: TaskType): Promise<void> {
  if (type === "investigate") {
    await db.issue.updateMany({ where: { id: issueId, status: "open" }, data: { status: "investigating" } });
  } else if (type === "fix") {
    await db.issue.updateMany({
      where: { id: issueId, status: { in: ["open", "investigating", "awaiting_approval", "replied", "pr_opened"] } },
      data: { status: "fix_in_progress" },
    });
  }
}

/**
 * Moves a task to a final state if it is still in one of `from`. Returns false if another
 * caller got there first. Also releases the issue when nothing else is working on it.
 */
export async function finishTask(
  db: Db,
  taskId: string,
  from: TaskState[],
  data: { state: TaskState } & Omit<Prisma.TaskUpdateManyMutationInput, "state">,
  actor: Actor,
): Promise<boolean> {
  const moved = await db.task.updateMany({
    where: { id: taskId, state: { in: from } },
    data: { ...data, finishedAt: new Date() },
  });
  if (moved.count === 0) return false;
  const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  await audit(db, {
    workspaceId: task.workspaceId,
    ...actorFields(actor),
    action: `task.${data.state}`,
    targetType: "task",
    targetId: task.id,
    metadata: { failureCategory: task.failureCategory },
  });
  if (data.state !== "completed" && task.issueId) await releaseIssue(db, task.issueId);
  return true;
}

/** An issue stuck in investigating / fix_in_progress goes back to open once no task is active. */
export async function releaseIssue(db: Db, issueId: string): Promise<void> {
  const active = await db.task.count({ where: { issueId, state: { in: ACTIVE_STATES } } });
  if (active > 0) return;
  await db.issue.updateMany({
    where: { id: issueId, status: { in: ["investigating", "fix_in_progress"] } },
    data: { status: "open" },
  });
}

export async function cancelTask(db: Db, workspaceId: string, taskId: string, userId: string): Promise<Task> {
  const task = await db.task.findFirst({ where: { id: taskId, workspaceId } });
  if (!task) throw notFound("Task not found");
  const ok = await finishTask(db, task.id, ACTIVE_STATES, { state: "cancelled", failureCategory: "cancelled_by_user" }, { type: "user", id: userId });
  if (!ok) throw conflict(`Task is already ${task.state}`, "invalid_state");
  await db.taskAttempt.updateMany({
    where: { taskId, state: { in: ["dispatched", "running"] } },
    data: { state: "superseded", finishedAt: new Date() },
  });
  return db.task.findUniqueOrThrow({ where: { id: task.id } });
}

/** Retry = the same task, a new attempt and a new dispatch. Only from a final, unsuccessful state. */
export async function retryTask(db: Db, github: GitHubApi, workspaceId: string, taskId: string, userId: string): Promise<Task> {
  const task = await db.task.findFirst({ where: { id: taskId, workspaceId }, include: { repository: { include: { installation: true } } } });
  if (!task) throw notFound("Task not found");
  if (!task.repository.enabled || task.repository.installation.status !== "active") {
    throw new HttpError(409, "repository_unavailable", "This repository is disabled or its GitHub installation is not active");
  }
  const reset = await db.task.updateMany({
    where: { id: task.id, state: { in: ["failed", "expired", "cancelled"] } },
    data: {
      state: "created",
      failureCategory: null,
      failureSummary: null,
      result: Prisma.DbNull,
      dispatchedAt: null,
      startedAt: null,
      finishedAt: null,
    },
  });
  if (reset.count === 0) throw conflict(`A ${task.state} task cannot be retried`, "invalid_state");
  await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "task.retried", targetType: "task", targetId: task.id });
  return dispatchTask(db, github, task.id, { type: "user", id: userId });
}

/**
 * Expires tasks nobody picked up (workflow missing, secret missing, runner queue) and tasks
 * running past their mode's timeout plus grace. Runs every minute.
 */
export async function sweepTasks(db: Db, now = new Date()): Promise<{ expired: number }> {
  const unclaimedBefore = new Date(now.getTime() - LIMITS.unclaimedTimeoutMs);
  const candidates = await db.task.findMany({
    where: {
      OR: [
        { state: "created", createdAt: { lt: unclaimedBefore } },
        { state: "dispatched", dispatchedAt: { lt: unclaimedBefore } },
        { state: "running" },
      ],
    },
    select: { id: true, state: true, mode: true, startedAt: true },
  });
  let expired = 0;
  for (const t of candidates) {
    let category: string | null = null;
    let summary = "";
    if (t.state === "created" || t.state === "dispatched") {
      category = "not_claimed";
      summary = "The workflow did not start within 10 minutes. Check that the workflow file exists on the default branch and that Actions are enabled.";
    } else if (t.startedAt) {
      const limit = LIMITS.modeTimeoutMs[t.mode] + LIMITS.graceMs;
      if (now.getTime() - t.startedAt.getTime() > limit) {
        category = "timed_out";
        summary = "The job ran past its time limit without reporting a result.";
      }
    }
    if (!category) continue;
    const ok = await finishTask(db, t.id, [t.state], { state: "expired", failureCategory: category, failureSummary: summary }, { type: "system" });
    if (ok) {
      expired += 1;
      await db.taskAttempt.updateMany({
        where: { taskId: t.id, state: { in: ["dispatched", "running"] } },
        data: { state: "expired", finishedAt: now },
      });
    }
  }
  return { expired };
}

type ChangeSetPr = { repository: string; number: number; url: string; branch: string; mergeOrder: number; status: string; mergedAt?: Date | null; deployedAt?: Date | null };
export function serializeTask(t: Task & { repository?: { fullName: string }; pullRequests?: ChangeSetPr[] }) {
  const prs = [...(t.pullRequests ?? [])].sort((a, b) => a.mergeOrder - b.mergeOrder);
  return {
    id: t.id,
    issueId: t.issueId,
    repositoryId: t.repositoryId,
    repository: t.repository?.fullName,
    type: t.type,
    mode: t.mode,
    state: t.state,
    parentTaskId: t.parentTaskId,
    result: t.result,
    failureCategory: t.failureCategory,
    failureSummary: t.failureSummary,
    failureHelp: t.state === "failed" || t.state === "expired" ? failureHelp(t.failureCategory) : null,
    pr: t.prNumber ? { number: t.prNumber, url: t.prUrl, branch: t.prBranch, status: t.prStatus } : null,
    // Every PR of the fix, in merge order; a cross-repo fix has several ("2 of 3 merged").
    changeSet: prs.length
      ? {
          pullRequests: prs.map((p) => ({ repository: p.repository, number: p.number, url: p.url, branch: p.branch, mergeOrder: p.mergeOrder, status: p.status, mergedAt: p.mergedAt, deployedAt: p.deployedAt })),
          merged: prs.filter((p) => p.status === "merged").length,
          total: prs.length,
        }
      : null,
    createdAt: t.createdAt,
    dispatchedAt: t.dispatchedAt,
    startedAt: t.startedAt,
    finishedAt: t.finishedAt,
  };
}
