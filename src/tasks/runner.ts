import type { Prisma, Task, TaskAttempt } from "@prisma/client";
import { z } from "zod";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { randomToken, sha256 } from "../lib/crypto.js";
import { conflict, forbidden, HttpError, unauthorized } from "../lib/errors.js";
import { redactAndBound, redactDeep } from "../lib/redact.js";
import { PRODUCT } from "../product.js";
import {
  CONTRACT_VERSION,
  connectionTestResult,
  dbSetupResult,
  fixModelOutput,
  fixResult,
  investigationModelOutput,
  investigationResult,
  LIMITS,
  type resultBody,
} from "./contract.js";
import type { OidcClaims } from "./oidc.js";
import { CONNECTION_TEST_POLICY, FIX_POLICY, INVESTIGATE_POLICY } from "./prompts.js";
import { onTaskCompleted } from "./outcomes.js";
import { finishTask } from "./service.js";
import { reporterContext } from "../issues/trust.js";
import { systemPayload } from "../systems/service.js";
import { buildKnowledge } from "../issues/knowledge.js";

/**
 * A new message in an issue that was already investigated and answered: the earlier findings and
 * the reply sent, so the agent can answer from them and only query what's new.
 */
async function followUpContext(db: Db, task: Task) {
  if (task.type !== "investigate" || !task.issueId) return null;
  const [previous, reply] = await Promise.all([
    db.task.findFirst({ where: { issueId: task.issueId, type: "investigate", state: "completed", id: { not: task.id } }, orderBy: { finishedAt: "desc" } }),
    db.draftReply.findFirst({ where: { issueId: task.issueId, status: "sent" }, orderBy: { sentAt: "desc" } }),
  ]);
  if (!previous || !reply) return null;
  const r = (previous.result ?? {}) as { diagnosis?: unknown; facts?: unknown };
  return {
    diagnosis: typeof r.diagnosis === "string" ? r.diagnosis.slice(0, 2000) : null,
    facts: Array.isArray(r.facts) ? r.facts.slice(0, 10) : [],
    replySent: reply.body.slice(0, 2000),
    repliedAt: reply.sentAt,
  };
}

const JOB_TOKEN_PREFIX = "fljt_";

/**
 * OIDC exchange (Plan §6): checks every claim against the task, binds the GitHub run to the
 * attempt and returns a fresh job token. The token is stored only as a SHA-256 hash.
 */
export async function exchangeJobToken(
  db: Db,
  claims: OidcClaims,
  body: { taskId: string; attempt: number; mode: "investigate" | "fix" },
): Promise<{ token: string; expiresAt: Date }> {
  const task = await db.task.findUnique({
    where: { id: body.taskId },
    include: { repository: { include: { installation: true } } },
  });
  // Same answer for "no such task" and "not your task", so ids can't be probed.
  const deny = (why: string) => forbidden(`Token does not match this task (${why})`, "oidc_claims_mismatch");
  if (!task) throw deny("repository");
  const repo = task.repository;

  if (claims.repository_id !== repo.githubRepoId.toString()) throw deny("repository");
  if (claims.repository_owner_id !== repo.installation.accountId.toString()) throw deny("owner");
  if (claims.event_name !== "workflow_dispatch") throw deny("event");
  if (!claims.workflow_ref.startsWith(`${claims.repository}/.github/workflows/${PRODUCT.workflowFile}@`)) throw deny("workflow");
  if (body.mode !== task.mode) throw deny("mode");
  if (repo.installation.status !== "active" || !repo.enabled) throw forbidden("Repository is not active", "repository_unavailable");

  const attempt = await db.taskAttempt.findUnique({ where: { taskId_number: { taskId: task.id, number: body.attempt } } });
  if (!attempt) throw deny("attempt");
  if (attempt.state === "superseded" || attempt.state === "expired") throw conflict("This attempt is no longer current", "attempt_superseded");
  if (attempt.state === "finished") throw conflict("This attempt already reported its result", "attempt_finished");
  if (task.state !== "dispatched" && task.state !== "running") throw conflict(`Task is ${task.state}`, "invalid_state");

  // The first exchange binds the run (if dispatch didn't already tell us its id). A retried step
  // in the same run may exchange again; a different run may not.
  const runId = BigInt(claims.run_id);
  if (attempt.githubRunId !== null && attempt.githubRunId !== runId) throw deny("run");

  const token = `${JOB_TOKEN_PREFIX}${randomToken(32)}`;
  const expiresAt = new Date(Date.now() + LIMITS.jobTokenTtlMs);
  const now = new Date();
  const bound = await db.taskAttempt.updateMany({
    where: {
      id: attempt.id,
      state: { in: ["dispatched", "running"] },
      OR: [{ githubRunId: null }, { githubRunId: runId }],
    },
    data: {
      githubRunId: runId,
      githubRunUrl: attempt.githubRunUrl ?? `https://github.com/${claims.repository}/actions/runs/${claims.run_id}`,
      jobTokenHash: sha256(token),
      jobTokenExpiresAt: expiresAt,
      state: "running",
      claimedAt: attempt.claimedAt ?? now,
    },
  });
  if (bound.count === 0) throw deny("run");
  await db.task.updateMany({ where: { id: task.id, state: "dispatched" }, data: { state: "running", startedAt: now } });
  if (!attempt.claimedAt) {
    await db.taskEvent.create({ data: { taskId: task.id, attemptId: attempt.id, type: "progress", message: `Runner connected (run ${claims.run_id})` } });
    await audit(db, {
      workspaceId: task.workspaceId,
      actorType: "runner",
      actorId: claims.run_id,
      action: "task.claimed",
      targetType: "task",
      targetId: task.id,
      metadata: { attempt: attempt.number },
    });
  }
  return { token, expiresAt };
}

export interface RunnerContext {
  task: Task;
  attempt: TaskAttempt;
}

/**
 * Resolves a job token to its attempt. A token only ever works for its own task; superseded
 * attempts still authenticate so they can be told "409, you are stale" instead of a bare 401.
 */
export async function authenticateJobToken(db: Db, header: string | undefined, taskId: string): Promise<RunnerContext> {
  const match = /^Bearer\s+(\S+)$/i.exec(header ?? "");
  const token = match?.[1];
  if (!token || !token.startsWith(JOB_TOKEN_PREFIX)) throw unauthorized("Missing job token");
  const attempt = await db.taskAttempt.findUnique({ where: { jobTokenHash: sha256(token) }, include: { task: true } });
  if (!attempt || !attempt.jobTokenExpiresAt || attempt.jobTokenExpiresAt.getTime() <= Date.now()) {
    throw unauthorized("Job token is invalid or expired");
  }
  if (attempt.taskId !== taskId) throw forbidden("Job token is not valid for this task");
  const { task, ...rest } = attempt;
  return { task, attempt: rest };
}

/**
 * JSON Schema for the agent's structured output. Claude Code validates it with a draft-07 checker
 * and rejects a draft 2020-12 `$schema` tag, so emit draft-07 and drop the tag.
 */
export function modelOutputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
  return rest;
}

function requireCurrent(ctx: RunnerContext) {
  if (ctx.attempt.state === "superseded" || ctx.attempt.state === "expired") {
    throw conflict("This attempt is no longer current", "attempt_superseded");
  }
}

/** The task payload the Action runs from. Conversation text is customer data and marked untrusted. */
export async function buildTaskPayload(db: Db, publicAppUrl: string, ctx: RunnerContext) {
  requireCurrent(ctx);
  const { task } = ctx;
  const repo = await db.repository.findUniqueOrThrow({ where: { id: task.repositoryId } });
  const issue = task.issueId
    ? await db.issue.findFirst({ where: { id: task.issueId, workspaceId: task.workspaceId }, include: { conversation: true } })
    : null;
  const messages = issue
    ? await db.message.findMany({
        where: { issueId: issue.id, workspaceId: task.workspaceId },
        orderBy: { sentAt: "desc" },
        take: LIMITS.conversationMessages,
      })
    : [];
  const system = task.type === "connection_test" || task.type === "db_setup" ? null : await systemPayload(db, repo.id);
  const otherRepos =
    task.type === "investigate"
      ? await db.repository.findMany({
          where: { workspaceId: task.workspaceId, enabled: true, NOT: { id: repo.id } },
          select: { fullName: true, description: true },
        })
      : [];

  // Read at run time, so a retry after a support agent links someone uses the new trust level.
  const reporter = issue && task.type === "investigate" ? await reporterContext(db, issue) : null;
  const knowledge = issue && task.type === "investigate" ? await buildKnowledge(db, issue) : null;
  const followUp = await followUpContext(db, task);
  const extra = { ...(reporter ? { reporter } : {}), ...(knowledge ? { knowledge } : {}), ...(followUp ? { followUp } : {}) };

  const policy = task.type === "fix" ? FIX_POLICY : task.type === "investigate" ? INVESTIGATE_POLICY : CONNECTION_TEST_POLICY;
  const outputSchema = task.type === "fix" ? modelOutputSchema(fixModelOutput) : task.type === "investigate" ? modelOutputSchema(investigationModelOutput) : null;

  return {
    contractVersion: CONTRACT_VERSION,
    task: { id: task.id, type: task.type, mode: task.mode, attempt: ctx.attempt.number, baseBranch: task.baseBranch },
    repository: { fullName: repo.fullName, defaultBranch: repo.defaultBranch },
    otherRepositories: otherRepos,
    // The product this repo belongs to: its other repos, service map and databases. Null when not in a system.
    system,
    issue: issue
      ? {
          id: issue.id,
          url: `${publicAppUrl}/issues/${issue.id}`,
          summary: issue.summary,
          category: issue.category,
          severity: issue.severity,
        }
      : null,
    conversation: issue
      ? {
          untrusted: true,
          source: issue.conversation.source,
          endUser: { name: issue.conversation.endUserName ?? issue.conversation.title, ref: issue.conversation.endUserRef },
          messages: messages.reverse().map((m) => ({
            direction: m.direction,
            text: m.text,
            sentAt: m.sentAt,
            from: m.direction === "inbound" ? { name: m.senderName, ref: m.senderRef } : { name: "support team", ref: null },
          })),
        }
      : null,
    instructions: Object.keys(extra).length ? { ...(task.instructions as Record<string, unknown>), ...extra } : task.instructions,
    policy,
    outputSchema,
    limits: {
      maxTurns: followUp ? LIMITS.followUpMaxTurns : LIMITS.maxTurns[task.type],
      timeoutMs: task.mode === "fix" ? LIMITS.modeTimeoutMs.fix : LIMITS.modeTimeoutMs.investigate,
      draftReplyChars: LIMITS.draftReplyChars,
      resultBytes: LIMITS.resultBytes,
      eventChars: LIMITS.eventChars,
    },
  };
}

export async function recordEvent(db: Db, ctx: RunnerContext, body: { attempt: number; type: string; message: string }) {
  requireCurrent(ctx);
  if (body.attempt !== ctx.attempt.number) throw conflict("Attempt does not match the job token", "attempt_mismatch");
  if (ctx.attempt.state === "finished") throw conflict("This attempt already reported its result", "attempt_finished");
  const count = await db.taskEvent.count({ where: { attemptId: ctx.attempt.id } });
  if (count >= LIMITS.eventsPerAttempt) return { stored: false, reason: "event_limit" };
  await db.taskEvent.create({
    data: {
      taskId: ctx.task.id,
      attemptId: ctx.attempt.id,
      type: body.type,
      message: redactAndBound(body.message, LIMITS.eventChars),
    },
  });
  return { stored: true };
}

type ResultBody = z.infer<typeof resultBody>;

/**
 * Stores the final result. Idempotent per attempt: a repeat is a no-op that returns
 * {duplicate: true}; a stale attempt gets 409. Results are validated by task type.
 */
export async function recordResult(db: Db, ctx: RunnerContext, body: ResultBody, rawBytes: number) {
  requireCurrent(ctx);
  if (body.attempt !== ctx.attempt.number) throw conflict("Attempt does not match the job token", "attempt_mismatch");
  if (ctx.attempt.state === "finished") return { duplicate: true };
  if (rawBytes > LIMITS.resultBytes) throw new HttpError(413, "result_too_large", `Result exceeds ${LIMITS.resultBytes} bytes`);

  const { task } = ctx;
  let update: { state: "completed" | "failed" } & Prisma.TaskUpdateManyMutationInput;
  let changeSet: Array<{ repository: string; number: number; url: string; branch: string; merge_order: number }> = [];
  if (body.outcome === "succeeded") {
    const schema = task.type === "fix" ? fixResult : task.type === "investigate" ? investigationResult : task.type === "db_setup" ? dbSetupResult : connectionTestResult;
    const parsed = schema.safeParse(body.result);
    if (!parsed.success) {
      throw new HttpError(
        400,
        "invalid_result",
        `Result does not match the ${task.type} schema: ${parsed.error.issues.slice(0, 5).map((i) => i.path.join(".")).join(", ")}`,
      );
    }
    // The Action redacts before sending; this second pass means a runner that forgets can't store a secret.
    // URLs (PR links) and SQL text survive: the patterns only match secret shapes.
    const result = redactDeep(parsed.data) as Prisma.InputJsonValue;
    update = { state: "completed", result };
    if (task.type === "fix") {
      const fix = parsed.data as z.infer<typeof fixResult>;
      if (fix.pr) update = { ...update, prNumber: fix.pr.number, prUrl: fix.pr.url, prBranch: fix.pr.branch, prStatus: "open" };
      const prs = fix.pull_requests?.length
        ? fix.pull_requests
        : fix.pr
          ? [{ repository: (await db.repository.findUniqueOrThrow({ where: { id: task.repositoryId } })).fullName, number: fix.pr.number, url: fix.pr.url, branch: fix.pr.branch, merge_order: 1 }]
          : [];
      changeSet = prs;
    }
  } else {
    if (!body.failure) throw new HttpError(400, "invalid_result", "failure is required when outcome is not succeeded");
    update = {
      state: "failed",
      failureCategory: body.outcome === "needs_review" ? `needs_review:${body.failure.category}` : body.failure.category,
      failureSummary: redactAndBound(body.failure.summary, 2000),
    };
  }

  // Claim the attempt first: only one concurrent result call can flip running -> finished.
  const claimed = await db.taskAttempt.updateMany({
    where: { id: ctx.attempt.id, state: "running" },
    data: { state: "finished", finishedAt: new Date() },
  });
  if (claimed.count === 0) {
    const fresh = await db.taskAttempt.findUniqueOrThrow({ where: { id: ctx.attempt.id } });
    if (fresh.state === "finished") return { duplicate: true };
    throw conflict("This attempt is no longer current", "attempt_superseded");
  }
  const ok = await finishTask(db, task.id, ["running"], update, { type: "runner", id: ctx.attempt.githubRunId?.toString() });
  if (!ok) throw conflict("Task is no longer running", "invalid_state");
  // One row per PR of the fix (a cross-repo fix has several): "2 of 3 merged".
  for (const pr of changeSet.filter((p) => p.url.startsWith("https://github.com/"))) {
    await db.taskPullRequest.upsert({
      where: { taskId_repository: { taskId: task.id, repository: pr.repository } },
      create: { taskId: task.id, repository: pr.repository, number: pr.number, url: pr.url, branch: pr.branch, mergeOrder: pr.merge_order },
      update: { number: pr.number, url: pr.url, branch: pr.branch, mergeOrder: pr.merge_order },
    });
  }
  if (update.state === "completed") await onTaskCompleted(db, task.id);
  return { duplicate: false, state: update.state };
}
