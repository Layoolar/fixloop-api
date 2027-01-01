import type { Prisma, Task } from "@prisma/client";
import type { Db } from "../db.js";
import { HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import type { GitHubApi } from "../integrations/github/client.js";
import type { TriageOutcome } from "../triage/service.js";
import { ACTIVE_STATES, createTask, dispatchTask } from "./service.js";
import { chainTarget, systemForIssue } from "../systems/service.js";
import { looksLikeIssue } from "../triage/detect.js";

type Actor = { type: "user"; id: string } | { type: "system" };

/**
 * Creates and dispatches an investigate task in the workspace's investigation-home repo.
 * If one is already active for the issue, that one is returned instead of starting another.
 */
export async function startInvestigation(
  db: Db,
  github: GitHubApi,
  input: { workspaceId: string; issueId: string; actor: Actor; nonce: string; notes?: string | null },
): Promise<{ task: Task; created: boolean }> {
  const issue = await db.issue.findFirst({ where: { id: input.issueId, workspaceId: input.workspaceId } });
  if (!issue) throw notFound("Issue not found");
  const active = await db.task.findFirst({
    where: { issueId: issue.id, type: "investigate", state: { in: ACTIVE_STATES } },
    orderBy: { createdAt: "desc" },
  });
  if (active) return { task: active, created: false };

  const system = await systemForIssue(db, input.workspaceId, issue.systemId);
  const hub = system?.hubRepoId
    ? await db.repository.findFirst({ where: { id: system.hubRepoId, workspaceId: input.workspaceId, enabled: true, installation: { status: "active" } } })
    : null;
  const home =
    hub ??
    (await db.repository.findFirst({
      where: { workspaceId: input.workspaceId, isInvestigationHome: true, enabled: true, installation: { status: "active" } },
    }));
  if (!home) {
    throw new HttpError(409, "no_investigation_home", "Pick an investigation-home repository in Setup first");
  }
  const triage = (issue.triage ?? {}) as { suggested_next_step?: string };
  const { task, created } = await createTask(db, {
    workspaceId: input.workspaceId,
    repositoryId: home.id,
    type: "investigate",
    issueId: issue.id,
    idempotencyKey: `${issue.id}:investigate:${home.id}:${input.nonce}`,
    instructions: {
      kind: "investigate",
      issueSummary: issue.summary,
      category: issue.category,
      severity: issue.severity,
      triageNextStep: typeof triage.suggested_next_step === "string" ? triage.suggested_next_step : null,
      notes: input.notes ?? null,
    },
    actor: input.actor,
  });
  if (created) return { task: await dispatchTask(db, github, task.id, input.actor), created };
  return { task, created };
}

/**
 * After an investigation finished: without hub access, a hop that points at another repo of the
 * system starts a follow-up investigation there with the findings so far. Never throws.
 */
export async function continueInvestigation(db: Db, github: GitHubApi, taskId: string): Promise<Task | null> {
  try {
    const task = await db.task.findUnique({ where: { id: taskId } });
    if (!task || task.state !== "completed" || !task.issueId) return null;
    const result = (task.result ?? {}) as Record<string, unknown>;
    const next = await chainTarget(db, task, result);
    if (!next) return null;
    const prior = task.instructions as Record<string, unknown>;
    const previous = Array.isArray(prior.previousFindings) ? (prior.previousFindings as unknown[]) : [];
    const { task: follow, created } = await createTask(db, {
      workspaceId: task.workspaceId,
      repositoryId: next.id,
      type: "investigate",
      issueId: task.issueId,
      parentTaskId: task.id,
      idempotencyKey: `${task.issueId}:investigate:${next.id}:chain-${task.id}`,
      instructions: {
        ...prior,
        // What earlier repos found, oldest first. Data from the customer's own runners.
        previousFindings: [
          ...previous,
          {
            repository: (await db.repository.findUnique({ where: { id: task.repositoryId } }))?.fullName ?? null,
            diagnosis: typeof result.diagnosis === "string" ? result.diagnosis : null,
            facts: Array.isArray(result.facts) ? result.facts : [],
            handoffNotes: typeof result.handoff_notes === "string" ? result.handoff_notes : null,
          },
        ],
      } as Prisma.InputJsonObject,
      actor: { type: "system" },
    });
    if (!created) return follow;
    await db.issue.updateMany({ where: { id: task.issueId, status: { in: ["open", "awaiting_approval"] } }, data: { status: "investigating" } });
    return await dispatchTask(db, github, follow.id, { type: "system" });
  } catch (err) {
    logger.warn({ taskId, err: { message: (err as Error).message } }, "chained investigation failed to start");
    return null;
  }
}

/** Triage callback: start an investigation when triage asks for one and the workspace allows it. */
export async function autoInvestigate(db: Db, github: GitHubApi, issueId: string, outcome: TriageOutcome): Promise<void> {
  if (outcome.status !== "ok" || !outcome.result.needs_investigation) return;
  const issue = await db.issue.findUnique({ where: { id: issueId }, include: { workspace: true } });
  if (!issue || !issue.workspace.autoInvestigate || issue.status !== "open") return;
  const latest = await db.message.findFirst({ where: { conversationId: issue.conversationId }, orderBy: { sentAt: "desc" } });
  // After a reply, "thanks" or "ok" needs no new run.
  if (issue.firstReplyAt) {
    const last = await db.message.findFirst({ where: { issueId, direction: "inbound" }, orderBy: { sentAt: "desc" } });
    if (last && !looksLikeIssue(last.text)) return;
  }
  try {
    await startInvestigation(db, github, {
      workspaceId: issue.workspaceId,
      issueId,
      actor: { type: "system" },
      // One automatic investigation per newest message: re-triage of the same state won't start another.
      nonce: `auto-${latest?.id ?? "none"}`,
    });
  } catch (err) {
    logger.info({ issueId, reason: (err as Error).message }, "auto-investigate skipped");
  }
}
