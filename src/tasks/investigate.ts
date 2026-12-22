import type { Task } from "@prisma/client";
import type { Db } from "../db.js";
import { HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import type { GitHubApi } from "../integrations/github/client.js";
import type { TriageOutcome } from "../triage/service.js";
import { ACTIVE_STATES, createTask, dispatchTask } from "./service.js";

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

  const home = await db.repository.findFirst({
    where: { workspaceId: input.workspaceId, isInvestigationHome: true, enabled: true, installation: { status: "active" } },
  });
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

/** Triage callback: start an investigation when triage asks for one and the workspace allows it. */
export async function autoInvestigate(db: Db, github: GitHubApi, issueId: string, outcome: TriageOutcome): Promise<void> {
  if (outcome.status !== "ok" || !outcome.result.needs_investigation) return;
  const issue = await db.issue.findUnique({ where: { id: issueId }, include: { workspace: true } });
  if (!issue || !issue.workspace.autoInvestigate || issue.status !== "open") return;
  const latest = await db.message.findFirst({ where: { conversationId: issue.conversationId }, orderBy: { sentAt: "desc" } });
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
