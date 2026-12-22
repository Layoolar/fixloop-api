import type { Prisma } from "@prisma/client";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { logger } from "../lib/logger.js";
import type { BackgroundQueue } from "../jobs/queue.js";
import type { TriageClient } from "./client.js";
import { triageResultSchema, type TriageResult } from "./schema.js";

export const TRIAGE_MESSAGE_WINDOW = 20;

export type TriageOutcome =
  | { status: "ok"; result: TriageResult }
  | { status: "needs_review" | "failed"; reason: string }
  | { status: "skipped"; reason: string };

/**
 * Runs triage for one issue and stores the outcome. Never guesses: anything that fails
 * validation is stored as needs_review (or failed for API errors) for a human to look at.
 */
export async function triageIssue(db: Db, client: TriageClient, issueId: string): Promise<TriageOutcome> {
  const issue = await db.issue.findUnique({ where: { id: issueId } });
  if (!issue) return { status: "skipped", reason: "issue_not_found" };
  if (issue.status !== "open") return { status: "skipped", reason: `status_${issue.status}` };

  const [messages, repos] = await Promise.all([
    db.message.findMany({
      where: { conversationId: issue.conversationId, workspaceId: issue.workspaceId },
      orderBy: { sentAt: "desc" },
      take: TRIAGE_MESSAGE_WINDOW,
    }),
    db.repository.findMany({
      where: { workspaceId: issue.workspaceId, enabled: true },
      select: { id: true, fullName: true, description: true },
    }),
  ]);
  if (messages.length === 0) return { status: "skipped", reason: "no_messages" };

  const call = await client.classify({
    conversation: messages.reverse().map((m) => ({ direction: m.direction, text: m.text, sentAt: m.sentAt })),
    repositories: repos,
  });

  if (!call.ok) {
    const status = call.reason === "api_error" ? "failed" : "needs_review";
    await db.issue.update({
      where: { id: issue.id },
      data: { triageStatus: status, triage: { error: call.reason, detail: call.detail.slice(0, 200) } },
    });
    await audit(db, {
      workspaceId: issue.workspaceId,
      actorType: "system",
      action: `issue.triage.${status}`,
      targetType: "issue",
      targetId: issue.id,
      metadata: { reason: call.reason },
    });
    return { status, reason: call.reason };
  }

  const parsed = triageResultSchema.safeParse(call.output);
  if (!parsed.success) {
    await db.issue.update({
      where: { id: issue.id },
      data: {
        triageStatus: "needs_review",
        triage: { error: "schema_validation", detail: parsed.error.issues.map((i) => i.path.join(".")).join(",").slice(0, 200) },
      },
    });
    await audit(db, {
      workspaceId: issue.workspaceId,
      actorType: "system",
      action: "issue.triage.needs_review",
      targetType: "issue",
      targetId: issue.id,
      metadata: { reason: "schema_validation" },
    });
    return { status: "needs_review", reason: "schema_validation" };
  }

  const result = parsed.data;
  // The model may only pick a repo we offered. Anything else is dropped, not trusted.
  if (result.suggested_repo_id && !repos.some((r) => r.id === result.suggested_repo_id)) {
    result.suggested_repo_id = null;
  }

  await db.issue.update({
    where: { id: issue.id },
    data: {
      triageStatus: "ok",
      triage: result as unknown as Prisma.InputJsonValue,
      category: result.category,
      severity: result.severity,
      summary: result.summary,
      suggestedRepoId: result.suggested_repo_id,
    },
  });
  await audit(db, {
    workspaceId: issue.workspaceId,
    actorType: "system",
    action: "issue.triaged",
    targetType: "issue",
    targetId: issue.id,
    metadata: { category: result.category, severity: result.severity, needsInvestigation: result.needs_investigation },
  });
  return { status: "ok", result };
}

/**
 * Schedules triage on the background queue. If triage for the same issue is already running,
 * one re-run is queued after it (new messages arrived meanwhile), never more.
 */
export class TriageScheduler {
  private running = new Set<string>();
  private rerun = new Set<string>();

  constructor(
    private readonly db: Db,
    private readonly client: TriageClient,
    private readonly queue: BackgroundQueue,
    private readonly onTriaged?: (issueId: string, outcome: TriageOutcome) => Promise<void> | void,
  ) {}

  schedule(issueId: string): void {
    if (this.running.has(issueId)) {
      this.rerun.add(issueId);
      return;
    }
    this.running.add(issueId);
    this.queue.push(`triage:${issueId}`, async () => {
      try {
        const outcome = await triageIssue(this.db, this.client, issueId);
        logger.info({ issueId, status: outcome.status }, "triage finished");
        await this.onTriaged?.(issueId, outcome);
      } finally {
        this.running.delete(issueId);
        if (this.rerun.delete(issueId)) this.schedule(issueId);
      }
    });
  }
}
