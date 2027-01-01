import { Prisma, type Issue } from "@prisma/client";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { maskPii } from "../lib/pii.js";
import { looksLikeIssue } from "../triage/detect.js";

// Channel-neutral storage of an inbound message (Telegram, Slack, helpdesk tickets). Each channel
// adapter turns its own payload into an InboundMessage; grouping into issues is the same for all.

export const MAX_MESSAGE_CHARS = 4000;
/** In a group, a sender's next message joins their open issue if it comes within this window. */
export const GROUP_FOLLOW_UP_MS = 2 * 60 * 60 * 1000;

export const OPEN_STATUSES = ["open", "investigating", "awaiting_approval", "replied", "fix_in_progress", "pr_opened"] as const;
const isOpen = (i: Pick<Issue, "status">) => (OPEN_STATUSES as readonly string[]).includes(i.status);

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

export type ChannelRef =
  | { kind: "telegram"; integrationId: string }
  | { kind: "slack"; slackIntegrationId: string }
  | { kind: "helpdesk"; helpdeskId: string; source: "zendesk" | "intercom" | "freshdesk" | "hubspot" }
  | { kind: "whatsapp"; whatsappIntegrationId: string }
  | { kind: "web"; shopId: string };

export interface InboundMessage {
  workspaceId: string;
  channel: ChannelRef;
  /** Webhook delivery dedupe, stored in the same transaction. */
  delivery: { source: string; id: string };
  chatId: string;
  isGroup: boolean;
  title: string | null;
  senderRef: string | null;
  senderName: string | null;
  senderUsername?: string | null;
  replyToExternalId: string | null;
  externalMessageId: string;
  /** Trimmed text before masking; empty when there are only attachments. */
  text: string;
  attachments: Array<{ type: string; fileId: string }>;
  sentAt: Date;
  /** The message mentions or replies to the bot (groups only). */
  addressesBot: boolean;
  idempotencyKey: string;
}

const sourceOf = (c: ChannelRef) => (c.kind === "helpdesk" ? c.source : c.kind);

function conversationKey(c: ChannelRef, chatId: string): Prisma.ConversationWhereUniqueInput {
  if (c.kind === "telegram") return { integrationId_externalChatId: { integrationId: c.integrationId, externalChatId: chatId } };
  if (c.kind === "slack") return { slackIntegrationId_externalChatId: { slackIntegrationId: c.slackIntegrationId, externalChatId: chatId } };
  if (c.kind === "whatsapp") return { whatsappIntegrationId_externalChatId: { whatsappIntegrationId: c.whatsappIntegrationId, externalChatId: chatId } };
  if (c.kind === "web") return { shopId_externalChatId: { shopId: c.shopId, externalChatId: chatId } };
  return { helpdeskId_externalChatId: { helpdeskId: c.helpdeskId, externalChatId: chatId } };
}

function channelLink(c: ChannelRef) {
  if (c.kind === "telegram") return { integrationId: c.integrationId };
  if (c.kind === "slack") return { slackIntegrationId: c.slackIntegrationId };
  if (c.kind === "whatsapp") return { whatsappIntegrationId: c.whatsappIntegrationId };
  if (c.kind === "web") return { shopId: c.shopId };
  return { helpdeskId: c.helpdeskId };
}

export async function ingestInbound(db: Db, m: InboundMessage): Promise<IngestResult> {
  try {
    return await store(db, m);
  } catch (err) {
    // Unique violation on the delivery record or message idempotency key = already processed.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return { status: "duplicate" };
    throw err;
  }
}

async function store(db: Db, m: InboundMessage): Promise<IngestResult> {
  if (!m.text && m.attachments.length === 0) return { status: "ignored", reason: "empty" };
  const ws = await db.workspace.findUnique({ where: { id: m.workspaceId }, select: { piiRedactCards: true, piiRedactContacts: true } });
  const text =
    maskPii(m.text.slice(0, MAX_MESSAGE_CHARS), { cards: ws?.piiRedactCards ?? true, contacts: ws?.piiRedactContacts ?? false }) ||
    `[${m.attachments.map((a) => a.type).join(", ")}]`;
  const { isGroup, sentAt, senderRef, senderName } = m;
  const source = sourceOf(m.channel);

  return db.$transaction(async (tx) => {
    // Dedupe by delivery in the same transaction, so a failed store can be retried.
    await tx.webhookDelivery.create({ data: { source: m.delivery.source, deliveryId: m.delivery.id } });
    const conversation = await tx.conversation.upsert({
      where: conversationKey(m.channel, m.chatId),
      create: {
        workspaceId: m.workspaceId,
        source,
        ...channelLink(m.channel),
        externalChatId: m.chatId,
        chatType: isGroup ? "group" : "private",
        title: m.title,
        endUserRef: isGroup ? null : senderRef,
        endUserName: isGroup ? null : senderName,
        lastMessageAt: sentAt,
        lastInboundAt: sentAt,
      },
      update: {
        lastMessageAt: sentAt,
        lastInboundAt: sentAt,
        ...(isGroup ? { chatType: "group" as const, ...(m.title ? { title: m.title } : {}) } : senderName ? { endUserName: senderName } : {}),
      },
    });

    // People directory: everyone who writes in is remembered, so a support agent links them once.
    const contact = senderRef
      ? await tx.contact.upsert({
          where: { workspaceId_source_externalRef: { workspaceId: m.workspaceId, source, externalRef: senderRef } },
          create: { workspaceId: m.workspaceId, source, externalRef: senderRef, displayName: senderName, username: m.senderUsername ?? null },
          update: { ...(senderName ? { displayName: senderName } : {}), ...(m.senderUsername ? { username: m.senderUsername } : {}) },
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
      if (m.replyToExternalId) {
        const parent = await tx.message.findFirst({
          where: { conversationId: conversation.id, externalMessageId: m.replyToExternalId },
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
    const opensIssue = !isGroup || (!staffInClientChat && (m.addressesBot || looksLikeIssue(text)));
    if (!issue && opensIssue) {
      issue = await tx.issue.create({ data: { workspaceId: m.workspaceId, conversationId: conversation.id } });
      issueCreated = true;
      await audit(tx, {
        workspaceId: m.workspaceId,
        actorType: "system",
        action: "issue.created",
        targetType: "issue",
        targetId: issue.id,
        metadata: { source, chat: isGroup ? "group" : "private" },
      });
    }

    await tx.message.create({
      data: {
        workspaceId: m.workspaceId,
        conversationId: conversation.id,
        issueId: issue?.id ?? null,
        senderRef,
        senderName,
        replyToExternalId: m.replyToExternalId,
        direction: "inbound",
        externalMessageId: m.externalMessageId,
        text,
        attachments: m.attachments.length ? m.attachments : undefined,
        sentAt,
        idempotencyKey: m.idempotencyKey,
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
