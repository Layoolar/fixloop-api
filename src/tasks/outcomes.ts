import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { releaseIssue } from "./service.js";
import { chainTarget } from "../systems/service.js";

/**
 * What a completed task means for the rest of the product (Plan §5.2 step 6, §5.3 step 5).
 * Runs right after the runner's result is stored.
 */
export async function onTaskCompleted(db: Db, taskId: string): Promise<void> {
  const task = await db.task.findUniqueOrThrow({ where: { id: taskId } });
  const result = (task.result ?? {}) as Record<string, unknown>;

  if (task.type === "connection_test") {
    // The workflow ran, so the file is there.
    await db.repository.update({ where: { id: task.repositoryId }, data: { workflowStatus: "present", lastCheckedAt: new Date() } });
    // A description written in the runner replaces GitHub's, never one a person typed.
    const description = typeof result.repo_description === "string" ? result.repo_description.trim().slice(0, 300) : "";
    if (description) {
      await db.repository.updateMany({
        where: { id: task.repositoryId, OR: [{ descriptionSource: null }, { descriptionSource: { not: "user" } }] },
        data: { description, descriptionSource: "runner" },
      });
    }
    return;
  }
  if (!task.issueId) return;

  if (task.type === "investigate") {
    // Handing over to another repo of the system: the follow-up writes the draft.
    if (await chainTarget(db, task, result)) return;
    const body = typeof result.draft_reply === "string" ? result.draft_reply.trim() : "";
    if (!body) {
      await releaseIssue(db, task.issueId);
      return;
    }
    await db.$transaction(async (tx) => {
      // An older machine-written draft nobody touched is replaced by the new one
      // (an investigation's, or a quick answer from Knowledge nobody edited).
      const quick = await tx.draftReply.findMany({ where: { issueId: task.issueId!, status: "draft", kind: "reply", origin: "quick" }, select: { id: true, body: true, originalBody: true } });
      await tx.draftReply.updateMany({
        where: {
          issueId: task.issueId!,
          status: "draft",
          kind: "reply",
          OR: [{ taskId: { not: null } }, { id: { in: quick.filter((d) => d.body === d.originalBody).map((d) => d.id) } }],
        },
        data: { status: "discarded" },
      });
      const identity = result.identity as { candidates?: Array<{ customer_ref: string; name: string | null; reason: string }>; draft_if_verified?: string | null } | null | undefined;
      const candidates = identity?.candidates?.filter((c) => c.customer_ref?.trim()).slice(0, 3) ?? [];
      const draft = await tx.draftReply.create({
        data: {
          workspaceId: task.workspaceId,
          issueId: task.issueId!,
          taskId: task.id,
          origin: "investigation",
          body: body.slice(0, 4000),
          originalBody: body.slice(0, 4000),
          // Held back until a support agent confirms who the reporter is (POST /api/issues/:id/vouch).
          ifVerifiedBody: candidates.length && identity?.draft_if_verified?.trim() ? identity.draft_if_verified.trim().slice(0, 4000) : null,
          identityCandidates: candidates.length ? candidates : undefined,
        },
      });
      await tx.issue.updateMany({
        where: { id: task.issueId!, status: { in: ["investigating", "open"] } },
        data: { status: "awaiting_approval" },
      });
      await audit(tx, {
        workspaceId: task.workspaceId,
        actorType: "system",
        action: "draft.created",
        targetType: "draft",
        targetId: draft.id,
        metadata: { taskId: task.id, issueId: task.issueId },
      });
    });
    return;
  }

  if (task.type === "fix") {
    const changeSet = Array.isArray(result.pull_requests) ? result.pull_requests.length : 0;
    if (task.prNumber || changeSet) {
      await db.issue.updateMany({ where: { id: task.issueId, status: { in: ["fix_in_progress", "open", "investigating"] } }, data: { status: "pr_opened" } });
    } else {
      await releaseIssue(db, task.issueId);
    }
  }
}
