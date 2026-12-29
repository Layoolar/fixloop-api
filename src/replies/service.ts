import type { DraftReply } from "@prisma/client";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { conflict, HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { TelegramError, type TelegramApi } from "../integrations/telegram/client.js";
import { botToken } from "../integrations/telegram/shared.js";
import { resolutionText } from "../issues/knowledge.js";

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

/**
 * Approve and send. The draft is claimed atomically (draft|send_failed -> approved), so two
 * clicks send once. The reply goes through the customer's bot as a reply to the end user's
 * latest message. A failed send is recorded with a safe error and can be retried.
 */
export async function approveAndSend(
  db: Db,
  telegram: TelegramApi,
  workspaceId: string,
  draftId: string,
  userId: string,
): Promise<DraftReply> {
  const draft = await findDraft(db, workspaceId, draftId);
  const issue = await db.issue.findFirstOrThrow({
    where: { id: draft.issueId, workspaceId },
    include: { conversation: { include: { integration: true } } },
  });
  const integration = issue.conversation.integration;
  if (integration.status !== "active") {
    throw new HttpError(409, "integration_inactive", "The Telegram bot for this conversation is disconnected");
  }
  if (!draft.body.trim()) throw new HttpError(400, "empty_reply", "The reply is empty");

  const claimed = await db.draftReply.updateMany({
    where: { id: draft.id, status: { in: [...EDITABLE] } },
    data: { status: "approved", approvedByUserId: userId, sendError: null },
  });
  if (claimed.count === 0) throw conflict(`This draft is already ${draft.status === "draft" ? "being sent" : draft.status}`, "invalid_state");
  await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "draft.approved", targetType: "draft", targetId: draft.id });

  // Reply to the latest message of this issue (in a group, other issues' messages are interleaved).
  const lastInbound = await db.message.findFirst({
    where: { issueId: issue.id, direction: "inbound" },
    orderBy: { sentAt: "desc" },
  });
  const replyTo = lastInbound?.externalMessageId ? Number(lastInbound.externalMessageId) : undefined;

  let sent: { messageId: number };
  try {
    sent = await telegram.sendMessage(botToken(integration), {
      chatId: issue.conversation.externalChatId,
      text: draft.body,
      replyToMessageId: Number.isFinite(replyTo) ? replyTo : undefined,
    });
  } catch (err) {
    const safe = err instanceof TelegramError ? err.message.slice(0, 300) : "Could not reach Telegram";
    logger.warn({ draftId: draft.id, err: { message: safe } }, "reply send failed");
    await db.draftReply.update({ where: { id: draft.id }, data: { status: "send_failed", sendError: safe } });
    await audit(db, { workspaceId, actorType: "system", action: "draft.send_failed", targetType: "draft", targetId: draft.id, metadata: { error: safe } });
    return db.draftReply.findUniqueOrThrow({ where: { id: draft.id } });
  }

  const now = new Date();
  await db.$transaction(async (tx) => {
    await tx.draftReply.update({
      where: { id: draft.id },
      data: { status: "sent", sentAt: now, externalMessageId: String(sent.messageId) },
    });
    await tx.message.create({
      data: {
        workspaceId,
        conversationId: issue.conversationId,
        issueId: issue.id,
        direction: "outbound",
        externalMessageId: String(sent.messageId),
        text: draft.body,
        sentAt: now,
        idempotencyKey: `out:${draft.id}`,
      },
    });
    await tx.conversation.update({ where: { id: issue.conversationId }, data: { lastMessageAt: now } });
    if (!issue.firstReplyAt) await tx.issue.updateMany({ where: { id: issue.id, firstReplyAt: null }, data: { firstReplyAt: now } });
    if (draft.kind === "fixed_notice") {
      // The loop is closed: the reporter was told it's fixed.
      await tx.issue.updateMany({ where: { id: issue.id, status: { not: "closed" } }, data: { status: "resolved", resolvedAt: issue.resolvedAt ?? now } });
    } else {
      await tx.issue.updateMany({
        where: { id: issue.id, status: { in: ["open", "investigating", "awaiting_approval"] } },
        data: { status: "replied" },
      });
    }
    await audit(tx, { workspaceId, actorType: "user", actorId: userId, action: "draft.sent", targetType: "draft", targetId: draft.id, metadata: { issueId: issue.id } });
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
