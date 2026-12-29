import { Prisma, type Issue } from "@prisma/client";
import { maskPii } from "../../lib/pii.js";
import { z } from "zod";
import type { Db } from "../../db.js";
import { audit } from "../../lib/audit.js";
import { isBotCommand, looksLikeIssue } from "../../triage/detect.js";

export const MAX_MESSAGE_CHARS = 4000;
/** In a group, a sender's next message joins their open issue if it comes within this window. */
export const GROUP_FOLLOW_UP_MS = 2 * 60 * 60 * 1000;

// Only the fields we use. Everything else in the update is ignored (Plan §10: store only what is needed).
const userSchema = z.object({
  id: z.number(),
  is_bot: z.boolean().optional(),
  first_name: z.string().max(256).optional(),
  last_name: z.string().max(256).optional(),
  username: z.string().max(64).optional(),
});
const fileRef = z.object({ file_id: z.string().max(256) });
const messageSchema = z.object({
  message_id: z.number(),
  date: z.number(),
  chat: z.object({ id: z.number(), type: z.string().max(32), title: z.string().max(256).optional() }),
  from: userSchema.optional(),
  reply_to_message: z.object({ message_id: z.number(), from: userSchema.optional() }).optional(),
  // Cut, not rejected: a rejected update would make Telegram retry it forever.
  text: z.string().transform((s) => s.slice(0, MAX_MESSAGE_CHARS)).optional(),
  caption: z.string().transform((s) => s.slice(0, MAX_MESSAGE_CHARS)).optional(),
  photo: z.array(fileRef).optional(),
  document: fileRef.optional(),
  voice: fileRef.optional(),
  video: fileRef.optional(),
  // Sent in the old group when it becomes a supergroup (its id changes).
  migrate_to_chat_id: z.number().optional(),
});
export const updateSchema = z.object({
  update_id: z.number(),
  message: messageSchema.optional(),
  // The bot was added to or removed from a chat (shared bot only).
  my_chat_member: z
    .object({ chat: z.object({ id: z.number(), type: z.string().max(32) }), new_chat_member: z.object({ status: z.string().max(32) }) })
    .optional(),
  // A button under one of the bot's messages was pressed (team group Approve / Edit / Discard).
  callback_query: z
    .object({
      id: z.string().max(128),
      from: userSchema,
      message: z.object({ message_id: z.number(), chat: z.object({ id: z.number(), type: z.string().max(32) }) }).optional(),
      data: z.string().max(64).optional(),
    })
    .optional(),
});
export type TelegramUpdate = z.infer<typeof updateSchema>;

export type IngestResult =
  | { status: "duplicate" }
  | { status: "ignored"; reason: string }
  | {
      status: "stored";
      /** Null for group chatter that isn't part of any issue. */
      issueId: string | null;
      issueCreated: boolean;
      conversationId: string;
      /** False when nothing new needs triage (chatter, or the customer's own staff talking in a client group). */
      needsTriage: boolean;
    };

export const OPEN_STATUSES = ["open", "investigating", "awaiting_approval", "replied", "fix_in_progress", "pr_opened"] as const;
const isOpen = (i: Pick<Issue, "status">) => (OPEN_STATUSES as readonly string[]).includes(i.status);

type IntegrationRef = { id: string; workspaceId: string; botUsername?: string };

export async function ingestTelegramUpdate(db: Db, integration: IntegrationRef, update: TelegramUpdate): Promise<IngestResult> {
  try {
    return await storeUpdate(db, integration, update);
  } catch (err) {
    // Unique violation on the delivery record or message idempotency key = already processed.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return { status: "duplicate" };
    throw err;
  }
}

async function storeUpdate(db: Db, integration: IntegrationRef, update: TelegramUpdate): Promise<IngestResult> {
  const msg = update.message;
  if (!msg) return { status: "ignored", reason: "not_a_message" };
  if (msg.from?.is_bot) return { status: "ignored", reason: "from_bot" };
  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
  if (!isGroup && msg.chat.type !== "private") return { status: "ignored", reason: "unsupported_chat" };

  const attachments = [
    ...(msg.photo?.length ? [{ type: "photo", fileId: msg.photo[msg.photo.length - 1]!.file_id }] : []),
    ...(msg.document ? [{ type: "document", fileId: msg.document.file_id }] : []),
    ...(msg.voice ? [{ type: "voice", fileId: msg.voice.file_id }] : []),
    ...(msg.video ? [{ type: "video", fileId: msg.video.file_id }] : []),
  ];
  const rawText = (msg.text ?? msg.caption ?? "").trim();
  if (!rawText && attachments.length === 0) return { status: "ignored", reason: "empty" };
  // Bare commands ("/start", or ones meant for other bots in a group) are noise, not issues.
  if (rawText && isBotCommand(rawText)) return { status: "ignored", reason: "bot_command" };
  const ws = await db.workspace.findUnique({ where: { id: integration.workspaceId }, select: { piiRedactCards: true, piiRedactContacts: true } });
  const text =
    maskPii(rawText.slice(0, MAX_MESSAGE_CHARS), { cards: ws?.piiRedactCards ?? true, contacts: ws?.piiRedactContacts ?? false }) ||
    `[${attachments.map((a) => a.type).join(", ")}]`;

  const chatId = String(msg.chat.id);
  const sentAt = new Date(msg.date * 1000);
  const senderRef = msg.from ? String(msg.from.id) : null;
  const senderName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ").slice(0, 200) || null;
  const title = isGroup ? (msg.chat.title?.slice(0, 200) ?? null) : null;
  const bot = integration.botUsername?.toLowerCase();
  const addressesBot =
    !!bot && (rawText.toLowerCase().includes(`@${bot}`) || msg.reply_to_message?.from?.username?.toLowerCase() === bot);

  return db.$transaction(async (tx) => {
    // Dedupe by (integration, update_id) in the same transaction, so a failed store can be retried.
    await tx.webhookDelivery.create({
      data: { source: `telegram:${integration.id}`, deliveryId: String(update.update_id) },
    });
    const conversation = await tx.conversation.upsert({
      where: { integrationId_externalChatId: { integrationId: integration.id, externalChatId: chatId } },
      create: {
        workspaceId: integration.workspaceId,
        integrationId: integration.id,
        externalChatId: chatId,
        chatType: isGroup ? "group" : "private",
        title,
        endUserRef: isGroup ? null : senderRef,
        endUserName: isGroup ? null : senderName,
        lastMessageAt: sentAt,
      },
      update: {
        lastMessageAt: sentAt,
        ...(isGroup ? { chatType: "group" as const, ...(title ? { title } : {}) } : senderName ? { endUserName: senderName } : {}),
      },
    });

    // People directory: everyone who writes in is remembered, so a support agent links them once.
    const contact = senderRef
      ? await tx.contact.upsert({
          where: { workspaceId_source_externalRef: { workspaceId: integration.workspaceId, source: "telegram", externalRef: senderRef } },
          create: { workspaceId: integration.workspaceId, externalRef: senderRef, displayName: senderName, username: msg.from?.username ?? null },
          update: { ...(senderName ? { displayName: senderName } : {}), ...(msg.from?.username ? { username: msg.from.username } : {}) },
        })
      : null;
    // The customer's own team talking in a client group: context for an issue, never a new one.
    const staffInClientChat = contact?.role === "internal" && conversation.audience === "customer";

    let issue: Issue | null = null;
    if (!isGroup) {
      issue = await tx.issue.findFirst({
        where: { conversationId: conversation.id, status: { in: [...OPEN_STATUSES] } },
        orderBy: { createdAt: "desc" },
      });
    } else {
      // 1. A reply to a message that belongs to an open issue joins that issue.
      if (msg.reply_to_message) {
        const parent = await tx.message.findFirst({
          where: { conversationId: conversation.id, externalMessageId: String(msg.reply_to_message.message_id) },
          include: { issue: true },
        });
        if (parent?.issue && isOpen(parent.issue)) issue = parent.issue;
      }
      // 2. The same person writing again soon continues their open issue.
      if (!issue && senderRef) {
        const recent = await tx.message.findFirst({
          where: {
            conversationId: conversation.id,
            senderRef,
            sentAt: { gte: new Date(sentAt.getTime() - GROUP_FOLLOW_UP_MS) },
            issue: { status: { in: [...OPEN_STATUSES] } },
          },
          orderBy: { sentAt: "desc" },
          include: { issue: true },
        });
        if (recent?.issue) issue = recent.issue;
      }
    }

    let issueCreated = false;
    const opensIssue = !isGroup || (!staffInClientChat && (addressesBot || looksLikeIssue(text)));
    if (!issue && opensIssue) {
      issue = await tx.issue.create({ data: { workspaceId: integration.workspaceId, conversationId: conversation.id } });
      issueCreated = true;
      await audit(tx, {
        workspaceId: integration.workspaceId,
        actorType: "system",
        action: "issue.created",
        targetType: "issue",
        targetId: issue.id,
        metadata: { source: "telegram", chat: isGroup ? "group" : "private" },
      });
    }

    await tx.message.create({
      data: {
        workspaceId: integration.workspaceId,
        conversationId: conversation.id,
        issueId: issue?.id ?? null,
        senderRef,
        senderName,
        replyToExternalId: msg.reply_to_message ? String(msg.reply_to_message.message_id) : null,
        direction: "inbound",
        externalMessageId: String(msg.message_id),
        text,
        attachments: attachments.length ? attachments : undefined,
        sentAt,
        idempotencyKey: `tg:${integration.id}:${chatId}:${msg.message_id}`,
      },
    });

    if (issue && !issueCreated) {
      // The end user wrote back after we replied: the issue needs attention again.
      const reopen = issue.status === "replied" && !staffInClientChat;
      issue = await tx.issue.update({ where: { id: issue.id }, data: { updatedAt: new Date(), ...(reopen ? { status: "open" as const } : {}) } });
    }
    return {
      status: "stored" as const,
      issueId: issue?.id ?? null,
      issueCreated,
      conversationId: conversation.id,
      needsTriage: !!issue && !staffInClientChat,
    };
  });
}
