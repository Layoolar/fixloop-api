import type { DraftReply } from "@prisma/client";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { conflict, HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import type { AppDeps } from "../deps.js";
import { CHANNEL_INCLUDE, ChannelError, channelActive, channelName, isHelpdesk, replyTarget, sendText } from "../channels/send.js";
import { resolutionText } from "../issues/knowledge.js";
import { PRODUCT } from "../product.js";

// Draft replies (Plan §5.2 steps 6-7). Nothing reaches the end user without a human approving it.

export const MAX_REPLY_CHARS = 4000;
const EDITABLE = ["draft", "send_failed"] as const;

async function findDraft(db: Db, workspaceId: string, draftId: string) {
  const draft = await db.draftReply.findFirst({ where: { id: draftId, workspaceId } });
  if (!draft) throw notFound("Draft not found");
  return draft;
}

export async function editDraft(db: Db, workspaceId: string, draftId: string, body: string, userId: string): Promise<DraftReply> {
  const draft = await findDraft(db, workspaceId, draftId);
  const updated = await db.draftReply.updateMany({ where: { id: draft.id, status: { in: [...EDITABLE] } }, data: { body } });
  if (updated.count === 0) throw conflict(`A ${draft.status} draft cannot be edited`, "invalid_state");
  await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "draft.edited", targetType: "draft", targetId: draft.id });
  return db.draftReply.findUniqueOrThrow({ where: { id: draft.id } });
}

export async function createManualDraft(db: Db, workspaceId: string, issueId: string, body: string, userId: string): Promise<DraftReply> {
  const issue = await db.issue.findFirst({ where: { id: issueId, workspaceId } });
  if (!issue) throw notFound("Issue not found");
  const draft = await db.draftReply.create({ data: { workspaceId, issueId, body } });
  await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "draft.created", targetType: "draft", targetId: draft.id, metadata: { manual: true } });
  return draft;
}

export async function discardDraft(db: Db, workspaceId: string, draftId: string, userId: string): Promise<DraftReply> {
  const draft = await findDraft(db, workspaceId, draftId);
  const updated = await db.draftReply.updateMany({ where: { id: draft.id, status: { in: [...EDITABLE] } }, data: { status: "discarded" } });
  if (updated.count === 0) throw conflict(`A ${draft.status} draft cannot be discarded`, "invalid_state");
  const pending = await db.draftReply.count({ where: { issueId: draft.issueId, status: { in: [...EDITABLE] } } });
  if (pending === 0) {
    await db.issue.updateMany({ where: { id: draft.issueId, status: "awaiting_approval" }, data: { status: "open" } });
  }
  await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "draft.discarded", targetType: "draft", targetId: draft.id });
  return db.draftReply.findUniqueOrThrow({ where: { id: draft.id } });
}

type SendDeps = Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config">;

/** What a helpdesk gets as a private note: the findings, then the suggested reply to send. */
export async function helpdeskNote(deps: Pick<AppDeps, "db" | "config">, draft: DraftReply): Promise<string> {
  const task = draft.taskId ? await deps.db.task.findUnique({ where: { id: draft.taskId } }) : null;
  const result = (task?.result ?? {}) as { diagnosis?: unknown; facts?: unknown };
  const facts = Array.isArray(result.facts) ? (result.facts as Array<{ statement?: unknown }>).map((f) => f.statement).filter((s): s is string => typeof s === "string") : [];
  const parts = [
    draft.kind === "fixed_notice" ? `${PRODUCT.name}: the fix is live. Suggested message to the customer:` : `${PRODUCT.name} findings (private note, the customer does not see this)`,
  ];
  if (draft.kind !== "fixed_notice") {
    if (typeof result.diagnosis === "string" && result.diagnosis.trim()) parts.push(result.diagnosis.trim());
    if (facts.length) parts.push(`Facts:\n${facts.slice(0, 8).map((f) => `- ${f}`).join("\n")}`);
    parts.push("Suggested reply (send it from here if it looks right):");
  }
  parts.push(draft.body.trim());
  parts.push(`Open in ${PRODUCT.name}: ${deps.config.PUBLIC_APP_URL}/issues/${draft.issueId}`);
  return parts.join("\n\n");
}

/**
 * Approve and send. The draft is claimed atomically (draft|send_failed -> approved), so two
 * clicks send once. The reply goes through the customer's channel as a reply to the end user's
 * latest message; for a helpdesk ticket it becomes a private note with the findings. A failed
 * send is recorded with a safe error and can be retried. userId null = posted automatically.
 */
export async function approveAndSend(deps: SendDeps, workspaceId: string, draftId: string, userId: string | null): Promise<DraftReply> {
  const { db } = deps;
  const draft = await findDraft(db, workspaceId, draftId);
  const issue = await db.issue.findFirstOrThrow({
    where: { id: draft.issueId, workspaceId },
    include: { conversation: { include: CHANNEL_INCLUDE } },
  });
  const conversation = issue.conversation;
  if (!channelActive(conversation)) {
    throw new HttpError(409, "integration_inactive", `The ${channelName(conversation)} for this conversation is disconnected`);
  }
  if (conversation.whatsapp?.listenOnly) {
    throw new HttpError(409, "listen_only", "This WhatsApp line only listens: reply to the customer from your usual channel");
  }
  const note = isHelpdesk(conversation);
  const actor = userId ? { actorType: "user" as const, actorId: userId } : { actorType: "system" as const };
  if (!draft.body.trim()) throw new HttpError(400, "empty_reply", "The reply is empty");

  const claimed = await db.draftReply.updateMany({
    where: { id: draft.id, status: { in: [...EDITABLE] } },
    data: { status: "approved", approvedByUserId: userId, sendError: null },
  });
  if (claimed.count === 0) throw conflict(`This draft is already ${draft.status === "draft" ? "being sent" : draft.status}`, "invalid_state");
  await audit(db, { workspaceId, ...actor, action: "draft.approved", targetType: "draft", targetId: draft.id });

  // Reply to the latest message of this issue (in a group, other issues' messages are interleaved).
  const lastInbound = await db.message.findFirst({
    where: { issueId: issue.id, direction: "inbound" },
    // Chat timestamps are whole seconds; the stored time breaks ties.
    orderBy: [{ sentAt: "desc" }, { createdAt: "desc" }],
  });
  const text = note ? await helpdeskNote(deps, draft) : draft.body;

  let sent: { messageId: string };
  try {
    sent = await sendText(deps, conversation, { text, replyTo: replyTarget(conversation, lastInbound) });
  } catch (err) {
    const safe = err instanceof ChannelError ? err.message : `Could not reach the ${channelName(conversation)}`;
    logger.warn({ draftId: draft.id, err: { message: safe } }, "reply send failed");
    await db.draftReply.update({ where: { id: draft.id }, data: { status: "send_failed", sendError: safe } });
    await audit(db, { workspaceId, actorType: "system", action: "draft.send_failed", targetType: "draft", targetId: draft.id, metadata: { error: safe } });
    return db.draftReply.findUniqueOrThrow({ where: { id: draft.id } });
  }

  const now = new Date();
  await db.$transaction(async (tx) => {
    await tx.draftReply.update({
      where: { id: draft.id },
      data: { status: "sent", sentAt: now, externalMessageId: sent.messageId },
    });
    await tx.message.create({
      data: {
        workspaceId,
        conversationId: issue.conversationId,
        issueId: issue.id,
        direction: "outbound",
        externalMessageId: sent.messageId,
        text,
        sentAt: now,
        idempotencyKey: `out:${draft.id}`,
      },
    });
    await tx.conversation.update({ where: { id: issue.conversationId }, data: { lastMessageAt: now } });
    // A private note is not a reply to the customer; the team answers from the helpdesk.
    if (!issue.firstReplyAt && !note) await tx.issue.updateMany({ where: { id: issue.id, firstReplyAt: null }, data: { firstReplyAt: now } });
    if (draft.kind === "fixed_notice") {
      // The loop is closed: the reporter was told it's fixed.
      await tx.issue.updateMany({ where: { id: issue.id, status: { not: "closed" } }, data: { status: "resolved", resolvedAt: issue.resolvedAt ?? now } });
    } else {
      await tx.issue.updateMany({
        where: { id: issue.id, status: { in: ["open", "investigating", "awaiting_approval"] } },
        data: { status: "replied" },
      });
    }
    await audit(tx, { workspaceId, ...actor, action: note ? "draft.noted" : "draft.sent", targetType: "draft", targetId: draft.id, metadata: { issueId: issue.id } });
  });
  if (draft.kind === "fixed_notice") await db.issue.update({ where: { id: issue.id }, data: { resolution: await resolutionText(db, issue.id) } });
  return db.draftReply.findUniqueOrThrow({ where: { id: draft.id } });
}

export function serializeDraft(d: DraftReply) {
  return {
    id: d.id,
    issueId: d.issueId,
    taskId: d.taskId,
    kind: d.kind,
    body: d.body,
    /** The team changed what the machine wrote. */
    edited: d.originalBody !== null && d.originalBody !== d.body,
    /** "investigation" (GitHub), "quick" (from Knowledge) or null (a person). */
    origin: d.origin,
    /** For the team only, never sent. */
    teamNote: d.teamNote,
    status: d.status,
    approvedByUserId: d.approvedByUserId,
    sendError: d.sendError,
    // The reply waiting for "who is this?" to be confirmed, and who the investigation thinks it is.
    ifVerified: d.ifVerifiedBody ? { body: d.ifVerifiedBody } : null,
    identityCandidates: (d.identityCandidates as Array<{ customer_ref: string; name: string | null; reason: string }> | null) ?? [],
    sentAt: d.sentAt,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}
