import { Prisma } from "@prisma/client";
import { z } from "zod";
import type { Db } from "../../db.js";
import { audit } from "../../lib/audit.js";

export const MAX_MESSAGE_CHARS = 4000;

// Only the fields we use. Everything else in the update is ignored (Plan §10: store only what is needed).
const userSchema = z.object({
  id: z.number(),
  is_bot: z.boolean().optional(),
  first_name: z.string().max(256).optional(),
  last_name: z.string().max(256).optional(),
});
const fileRef = z.object({ file_id: z.string().max(256) });
const messageSchema = z.object({
  message_id: z.number(),
  date: z.number(),
  chat: z.object({ id: z.number(), type: z.string().max(32) }),
  from: userSchema.optional(),
  // Cut, not rejected: a rejected update would make Telegram retry it forever.
  text: z.string().transform((s) => s.slice(0, MAX_MESSAGE_CHARS)).optional(),
  caption: z.string().transform((s) => s.slice(0, MAX_MESSAGE_CHARS)).optional(),
  photo: z.array(fileRef).optional(),
  document: fileRef.optional(),
  voice: fileRef.optional(),
  video: fileRef.optional(),
});
export const updateSchema = z.object({
  update_id: z.number(),
  message: messageSchema.optional(),
});
export type TelegramUpdate = z.infer<typeof updateSchema>;

export type IngestResult =
  | { status: "duplicate" }
  | { status: "ignored"; reason: string }
  | { status: "stored"; issueId: string; issueCreated: boolean; conversationId: string };

const OPEN_STATUSES = ["open", "investigating", "awaiting_approval", "replied", "fix_in_progress", "pr_opened"] as const;

export async function ingestTelegramUpdate(
  db: Db,
  integration: { id: string; workspaceId: string },
  update: TelegramUpdate,
): Promise<IngestResult> {
  try {
    return await storeUpdate(db, integration, update);
  } catch (err) {
    // Unique violation on the delivery record or message idempotency key = already processed.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return { status: "duplicate" };
    throw err;
  }
}

async function storeUpdate(
  db: Db,
  integration: { id: string; workspaceId: string },
  update: TelegramUpdate,
): Promise<IngestResult> {
  const msg = update.message;
  if (!msg) return { status: "ignored", reason: "not_a_message" };
  if (msg.from?.is_bot) return { status: "ignored", reason: "from_bot" };

  const attachments = [
    ...(msg.photo?.length ? [{ type: "photo", fileId: msg.photo[msg.photo.length - 1]!.file_id }] : []),
    ...(msg.document ? [{ type: "document", fileId: msg.document.file_id }] : []),
    ...(msg.voice ? [{ type: "voice", fileId: msg.voice.file_id }] : []),
    ...(msg.video ? [{ type: "video", fileId: msg.video.file_id }] : []),
  ];
  const rawText = (msg.text ?? msg.caption ?? "").trim();
  if (!rawText && attachments.length === 0) return { status: "ignored", reason: "empty" };
  const text = rawText.slice(0, MAX_MESSAGE_CHARS) || `[${attachments.map((a) => a.type).join(", ")}]`;

  const chatId = String(msg.chat.id);
  const sentAt = new Date(msg.date * 1000);
  const endUserName = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ").slice(0, 200) || null;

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
        endUserRef: msg.from ? String(msg.from.id) : null,
        endUserName,
        lastMessageAt: sentAt,
      },
      update: { lastMessageAt: sentAt, ...(endUserName ? { endUserName } : {}) },
    });

    await tx.message.create({
      data: {
        workspaceId: integration.workspaceId,
        conversationId: conversation.id,
        direction: "inbound",
        externalMessageId: String(msg.message_id),
        text,
        attachments: attachments.length ? attachments : undefined,
        sentAt,
        idempotencyKey: `tg:${integration.id}:${chatId}:${msg.message_id}`,
      },
    });

    let issue = await tx.issue.findFirst({
      where: { conversationId: conversation.id, status: { in: [...OPEN_STATUSES] } },
      orderBy: { createdAt: "desc" },
    });
    let issueCreated = false;
    if (!issue) {
      issue = await tx.issue.create({
        data: { workspaceId: integration.workspaceId, conversationId: conversation.id },
      });
      issueCreated = true;
      await audit(tx, {
        workspaceId: integration.workspaceId,
        actorType: "system",
        action: "issue.created",
        targetType: "issue",
        targetId: issue.id,
        metadata: { source: "telegram" },
      });
    } else if (issue.status === "replied") {
      // The end user wrote back after we replied: the issue needs attention again.
      issue = await tx.issue.update({ where: { id: issue.id }, data: { status: "open" } });
    }
    return { status: "stored" as const, issueId: issue.id, issueCreated, conversationId: conversation.id };
  });
}
