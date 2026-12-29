import { z } from "zod";
import type { Db } from "../../db.js";
import { ingestInbound, MAX_MESSAGE_CHARS, type IngestResult } from "../../channels/ingest.js";
import { isBotCommand } from "../../triage/detect.js";

export { GROUP_FOLLOW_UP_MS, MAX_MESSAGE_CHARS, OPEN_STATUSES, type IngestResult } from "../../channels/ingest.js";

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

type IntegrationRef = { id: string; workspaceId: string; botUsername?: string };

export async function ingestTelegramUpdate(db: Db, integration: IntegrationRef, update: TelegramUpdate): Promise<IngestResult> {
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

  const chatId = String(msg.chat.id);
  const bot = integration.botUsername?.toLowerCase();
  return ingestInbound(db, {
    workspaceId: integration.workspaceId,
    channel: { kind: "telegram", integrationId: integration.id },
    delivery: { source: `telegram:${integration.id}`, id: String(update.update_id) },
    chatId,
    isGroup,
    title: isGroup ? (msg.chat.title?.slice(0, 200) ?? null) : null,
    senderRef: msg.from ? String(msg.from.id) : null,
    senderName: [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(" ").slice(0, 200) || null,
    senderUsername: msg.from?.username ?? null,
    replyToExternalId: msg.reply_to_message ? String(msg.reply_to_message.message_id) : null,
    externalMessageId: String(msg.message_id),
    text: rawText.slice(0, MAX_MESSAGE_CHARS),
    attachments,
    sentAt: new Date(msg.date * 1000),
    addressesBot: !!bot && (rawText.toLowerCase().includes(`@${bot}`) || msg.reply_to_message?.from?.username?.toLowerCase() === bot),
    idempotencyKey: `tg:${integration.id}:${chatId}:${msg.message_id}`,
  });
}
