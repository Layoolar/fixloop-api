import type { TelegramIntegration } from "@prisma/client";
import { createHmac } from "node:crypto";
import type { Config } from "../../config.js";
import { getConfig } from "../../config.js";
import type { Db } from "../../db.js";
import type { AppDeps } from "../../deps.js";
import { audit } from "../../lib/audit.js";
import { decrypt, randomToken, sha256 } from "../../lib/crypto.js";
import { logger } from "../../lib/logger.js";
import type { TelegramApi, TelegramBotInfo } from "./client.js";
import { ingestTelegramUpdate, type IngestResult, type TelegramUpdate } from "./ingest.js";
import { afterIngest, handleCallback, handleTeamReply, linkTelegramUser, userLinkReply } from "./team.js";
import { PRODUCT } from "../../product.js";

// Fixloop's shared bot: one Telegram bot that many workspaces use, so customers never visit
// BotFather. Telegram sends every update to one webhook; a route table says which workspace
// each chat belongs to. Groups join with a one-time code (t.me/<bot>?startgroup=<code> or
// "/link <code>"); private chats join with the workspace's public start link.

export const SHARED_WEBHOOK_PATH = "/api/webhooks/telegram/shared";
export const SHARED_ALLOWED_UPDATES = ["message", "my_chat_member", "callback_query"];
export const OWN_ALLOWED_UPDATES = ["message", "callback_query"];
/** Own bots registered with an older version get their webhook refreshed at startup. */
export const OWN_WEBHOOK_VERSION = 2;
export const LINK_CODE_TTL_MS = 24 * 60 * 60 * 1000;

/** The shared bot's webhook secret, derived from SESSION_SECRET so there is no extra setting. */
export function sharedWebhookSecret(config: Pick<Config, "SESSION_SECRET">): string {
  return createHmac("sha256", Buffer.from(config.SESSION_SECRET, "base64")).update("telegram-shared-webhook").digest("base64url");
}

const infoCache = new Map<string, Promise<TelegramBotInfo>>();
/** The shared bot's id and username (asked from Telegram once per token), or null if none is configured. */
export async function sharedBotInfo(telegram: TelegramApi, config: Pick<Config, "TELEGRAM_SHARED_BOT_TOKEN">): Promise<TelegramBotInfo | null> {
  const token = config.TELEGRAM_SHARED_BOT_TOKEN;
  if (!token) return null;
  let info = infoCache.get(token);
  if (!info) {
    info = telegram.getMe(token);
    infoCache.set(token, info);
    info.catch(() => infoCache.delete(token));
  }
  return info;
}

/** The token to send with for this integration. */
export function botToken(integration: Pick<TelegramIntegration, "kind" | "botTokenEnc">, config: Pick<Config, "TELEGRAM_SHARED_BOT_TOKEN"> = getConfig()): string {
  if (integration.kind === "shared") {
    if (!config.TELEGRAM_SHARED_BOT_TOKEN) throw new Error("The shared Telegram bot is not configured on this server");
    return config.TELEGRAM_SHARED_BOT_TOKEN;
  }
  return decrypt(integration.botTokenEnc);
}

export const newStartCode = () => `c${randomToken(12)}`;
export const newLinkCode = () => `g${randomToken(15)}`;
export const newInviteCode = () => `i${randomToken(15)}`;
export const CLIENT_INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const startLink = (botUsername: string, code: string) => `https://t.me/${botUsername}?start=${code}`;
export const groupLink = (botUsername: string, code: string) => `https://t.me/${botUsername}?startgroup=${code}`;

/** "/start <code>", "/start@bot <code>", "/link <code>" or "/me <code>". */
export function parseLinkCommand(text: string | undefined): { code: string; bot?: string } | null {
  const m = /^\/(?:start|link|me)(?:@([A-Za-z0-9_]{3,64}))?\s+([A-Za-z0-9_-]{6,64})\s*$/.exec((text ?? "").trim());
  return m ? { code: m[2]!, bot: m[1]?.toLowerCase() } : null;
}

/** Sets the shared bot's webhook. Run at startup; safe to repeat. */
export async function registerSharedWebhook(deps: Pick<AppDeps, "db" | "telegram" | "config">): Promise<void> {
  const { config, telegram, db } = deps;
  if (!config.TELEGRAM_SHARED_BOT_TOKEN) return;
  try {
    const bot = await sharedBotInfo(telegram, config);
    if (!bot) return;
    // A workspace connected this same bot as its own: registering would steal its webhook.
    const clash = await db.telegramIntegration.findFirst({ where: { kind: "own", botId: String(bot.id), status: "active" } });
    if (clash) {
      logger.warn({ botUsername: bot.username }, "shared bot not registered: a workspace has it connected as its own bot; disconnect that first");
      return;
    }
    await telegram.setWebhook(config.TELEGRAM_SHARED_BOT_TOKEN, {
      url: `${config.PUBLIC_API_URL}${SHARED_WEBHOOK_PATH}`,
      secretToken: sharedWebhookSecret(config),
      allowedUpdates: SHARED_ALLOWED_UPDATES,
    });
    logger.info({ botUsername: bot.username }, "shared telegram bot ready");
  } catch (err) {
    logger.warn({ err: { message: (err as Error).message } }, "shared telegram bot setup failed");
  }
}

/**
 * Own bots connected before buttons existed only receive "message" updates. Re-register their
 * webhook (with a fresh secret, since only its hash is stored). Run at startup; safe to repeat.
 */
export async function refreshOwnWebhooks(deps: Pick<AppDeps, "db" | "telegram" | "config">): Promise<number> {
  const { db, telegram, config } = deps;
  const old = await db.telegramIntegration.findMany({ where: { kind: "own", status: "active", webhookVersion: { lt: OWN_WEBHOOK_VERSION } } });
  let refreshed = 0;
  for (const integration of old) {
    try {
      const secret = randomToken(32);
      await telegram.setWebhook(decrypt(integration.botTokenEnc), {
        url: `${config.PUBLIC_API_URL}/api/webhooks/telegram/${integration.id}`,
        secretToken: secret,
        allowedUpdates: OWN_ALLOWED_UPDATES,
      });
      await db.telegramIntegration.update({ where: { id: integration.id }, data: { webhookSecretHash: sha256(secret), webhookVersion: OWN_WEBHOOK_VERSION } });
      refreshed += 1;
    } catch (err) {
      logger.warn({ integrationId: integration.id, err: { message: (err as Error).message } }, "own bot webhook refresh failed");
    }
  }
  return refreshed;
}

type LinkOutcome =
  | { ok: true; workspaceName: string; audience: "customer" | "internal" }
  | { ok: false; reason: "invalid" | "taken" };

/**
 * Ties a group to the workspace that made the code. Codes work once and expire after a day.
 * A group already tied to another workspace stays where it is until the bot is removed from it.
 */
export async function linkGroup(
  db: Db,
  opts: { code: string; chatId: string; title: string | null; onlyIntegrationId?: string },
): Promise<LinkOutcome> {
  const now = new Date();
  const link = await db.telegramLinkCode.findUnique({ where: { codeHash: sha256(opts.code) }, include: { integration: true } });
  if (!link || link.usedAt || link.expiresAt <= now || link.integration.status !== "active") return { ok: false, reason: "invalid" };
  if (opts.onlyIntegrationId && link.integrationId !== opts.onlyIntegrationId) return { ok: false, reason: "invalid" };
  const shared = link.integration.kind === "shared";
  if (shared) {
    const route = await db.telegramChatRoute.findUnique({ where: { chatId: opts.chatId } });
    if (route && route.workspaceId !== link.workspaceId) return { ok: false, reason: "taken" };
  }

  return db.$transaction(async (tx) => {
    const claimed = await tx.telegramLinkCode.updateMany({ where: { id: link.id, usedAt: null }, data: { usedAt: now, usedInChatId: opts.chatId } });
    if (claimed.count === 0) return { ok: false as const, reason: "invalid" as const };
    if (shared) {
      await tx.telegramChatRoute.upsert({
        where: { chatId: opts.chatId },
        create: { chatId: opts.chatId, integrationId: link.integrationId, workspaceId: link.workspaceId },
        update: { integrationId: link.integrationId },
      });
    }
    const settings = { chatType: "group" as const, audience: link.audience, clientId: link.clientId, ...(opts.title ? { title: opts.title } : {}) };
    const conversation = await tx.conversation.upsert({
      where: { integrationId_externalChatId: { integrationId: link.integrationId, externalChatId: opts.chatId } },
      create: { workspaceId: link.workspaceId, integrationId: link.integrationId, externalChatId: opts.chatId, ...settings },
      update: settings,
    });
    await audit(tx, {
      workspaceId: link.workspaceId,
      actorType: "system",
      action: "telegram.group_linked",
      targetType: "conversation",
      targetId: conversation.id,
      metadata: { audience: link.audience, clientId: link.clientId, linkCreatedBy: link.createdByUserId },
    });
    const ws = await tx.workspace.findUniqueOrThrow({ where: { id: link.workspaceId }, select: { name: true } });
    return { ok: true as const, workspaceName: ws.name, audience: link.audience };
  });
}

export function linkReply(outcome: LinkOutcome): string {
  if (outcome.ok) {
    return outcome.audience === "internal"
      ? `Connected as the team group for ${outcome.workspaceName}.`
      : `Connected. Messages in this group now reach ${outcome.workspaceName}.`;
  }
  return outcome.reason === "taken"
    ? "This group is already connected to another support team. Remove the bot from the group and add it again to switch."
    : `That link expired or was already used. Ask for a new one in ${PRODUCT.name}.`;
}

type InviteOutcome = { ok: true; workspaceName: string; clientName: string } | { ok: false };

/**
 * A client's teammate opened the client's invite link in a private chat: remember them as that
 * client's staff (never downgrading the customer's own team). Shared bot: the chat is routed too.
 */
export async function acceptClientInvite(
  db: Db,
  opts: { code: string; chatId: string; from: { id: number; first_name?: string; last_name?: string; username?: string } | undefined; onlyIntegrationId?: string },
): Promise<InviteOutcome> {
  if (!opts.from) return { ok: false };
  const invite = await db.clientInvite.findUnique({
    where: { codeHash: sha256(opts.code) },
    include: { integration: true, client: true },
  });
  if (!invite || invite.revokedAt || invite.expiresAt <= new Date() || invite.integration.status !== "active") return { ok: false };
  if (opts.onlyIntegrationId && invite.integrationId !== opts.onlyIntegrationId) return { ok: false };
  const ref = String(opts.from.id);
  const name = [opts.from.first_name, opts.from.last_name].filter(Boolean).join(" ").slice(0, 200) || null;
  return db.$transaction(async (tx) => {
    if (invite.integration.kind === "shared") {
      await tx.telegramChatRoute.upsert({
        where: { chatId: opts.chatId },
        create: { chatId: opts.chatId, integrationId: invite.integrationId, workspaceId: invite.workspaceId },
        update: { integrationId: invite.integrationId, workspaceId: invite.workspaceId },
      });
    }
    const key = { workspaceId_source_externalRef: { workspaceId: invite.workspaceId, source: "telegram", externalRef: ref } };
    const existing = await tx.contact.findUnique({ where: key });
    const staff = existing?.role === "internal" ? {} : { role: "client_staff" as const, clientId: invite.clientId };
    const contact = await tx.contact.upsert({
      where: key,
      create: { workspaceId: invite.workspaceId, externalRef: ref, displayName: name, username: opts.from!.username ?? null, ...staff },
      update: { ...staff, ...(name ? { displayName: name } : {}), ...(opts.from!.username ? { username: opts.from!.username } : {}) },
    });
    await tx.clientInvite.update({ where: { id: invite.id }, data: { uses: { increment: 1 } } });
    await audit(tx, {
      workspaceId: invite.workspaceId,
      actorType: "system",
      action: "contact.linked",
      targetType: "contact",
      targetId: contact.id,
      metadata: { via: "client_invite", clientId: invite.clientId, inviteCreatedBy: invite.createdByUserId },
    });
    const ws = await tx.workspace.findUniqueOrThrow({ where: { id: invite.workspaceId }, select: { name: true } });
    return { ok: true as const, workspaceName: ws.name, clientName: invite.client.name };
  });
}

export function inviteReply(outcome: InviteOutcome): string {
  return outcome.ok
    ? `Hi! You're set up as ${outcome.clientName} staff with ${outcome.workspaceName}. Message here any time and the team will get back to you.`
    : "That invite link expired or was turned off. Ask for a new one.";
}

/** A group was upgraded to a supergroup and got a new id: move its route and conversation. */
export async function moveChat(db: Db, fromChatId: string, toChatId: string, integrationId?: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const route = await tx.telegramChatRoute.findUnique({ where: { chatId: fromChatId } });
    if (route) {
      await tx.telegramChatRoute.deleteMany({ where: { chatId: toChatId } });
      await tx.telegramChatRoute.update({ where: { id: route.id }, data: { chatId: toChatId } });
    }
    const owner = integrationId ?? route?.integrationId;
    if (!owner) return;
    const clash = await tx.conversation.findUnique({ where: { integrationId_externalChatId: { integrationId: owner, externalChatId: toChatId } } });
    if (!clash) await tx.conversation.updateMany({ where: { integrationId: owner, externalChatId: fromChatId }, data: { externalChatId: toChatId } });
  });
}

export type SharedResult = { status: "linked" | "started" | "unlinked" | "moved" | "callback" | "edited" } | { status: "ignored"; reason: string } | IngestResult;

/** Handles one update sent to the shared bot. */
export async function handleSharedUpdate(deps: Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config" | "onInboundMessage">, update: TelegramUpdate): Promise<SharedResult> {
  const { db, telegram, config } = deps;
  const token = config.TELEGRAM_SHARED_BOT_TOKEN;
  const say = (chatId: string, text: string, replyTo?: number) =>
    telegram.sendMessage(token, { chatId, text, replyToMessageId: replyTo }).catch((err: Error) => logger.warn({ err: { message: err.message } }, "shared bot reply failed"));

  // Removed from a chat: forget the route, so the group can be linked again.
  const member = update.my_chat_member;
  if (member) {
    if (member.new_chat_member.status === "left" || member.new_chat_member.status === "kicked") {
      await db.telegramChatRoute.deleteMany({ where: { chatId: String(member.chat.id) } });
      return { status: "unlinked" };
    }
    return { status: "ignored", reason: "member_update" };
  }

  // A button in a team group: the chat's route says which workspace it belongs to.
  const cq = update.callback_query;
  if (cq) {
    const route = cq.message ? await db.telegramChatRoute.findUnique({ where: { chatId: String(cq.message.chat.id) }, include: { integration: true } }) : null;
    if (!route || route.integration.status !== "active") {
      await telegram.answerCallbackQuery(token, { callbackQueryId: cq.id }).catch(() => undefined);
      return { status: "ignored", reason: "unrouted_callback" };
    }
    await handleCallback(deps, route.integration, cq);
    return { status: "callback" };
  }

  const msg = update.message;
  if (!msg) return { status: "ignored", reason: "not_a_message" };
  const chatId = String(msg.chat.id);
  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
  if (msg.migrate_to_chat_id) {
    await moveChat(db, chatId, String(msg.migrate_to_chat_id));
    return { status: "moved" };
  }
  if (msg.from?.is_bot) return { status: "ignored", reason: "from_bot" };

  const bot = await sharedBotInfo(telegram, config);
  const command = parseLinkCommand(msg.text);
  if (command && (!command.bot || command.bot === bot?.username.toLowerCase())) {
    // A teammate linking their own Telegram account (works in any chat with the bot).
    if (command.code.startsWith("m")) {
      const outcome = await linkTelegramUser(db, { code: command.code, from: msg.from });
      await say(chatId, userLinkReply(outcome), isGroup ? msg.message_id : undefined);
      return outcome.ok ? { status: "linked" } : { status: "ignored", reason: "invalid_user_code" };
    }
    if (isGroup) {
      const outcome = await linkGroup(db, { code: command.code, chatId, title: msg.chat.title?.slice(0, 200) ?? null });
      await say(chatId, linkReply(outcome), msg.message_id);
      return outcome.ok ? { status: "linked" } : { status: "ignored", reason: `link_${outcome.reason}` };
    }
    if (msg.chat.type === "private" && command.code.startsWith("i")) {
      const outcome = await acceptClientInvite(db, { code: command.code, chatId, from: msg.from });
      await say(chatId, inviteReply(outcome));
      return outcome.ok ? { status: "started" } : { status: "ignored", reason: "invalid_invite" };
    }
    if (msg.chat.type === "private") {
      const integration = await db.telegramIntegration.findFirst({
        where: { startCode: command.code, kind: "shared", status: "active" },
        include: { workspace: { select: { name: true } } },
      });
      if (!integration) {
        await say(chatId, "That link isn't valid any more. Ask the company you want to reach for their current support link.");
        return { status: "ignored", reason: "unknown_start_code" };
      }
      // The latest link a person opened decides who they're talking to.
      await db.telegramChatRoute.upsert({
        where: { chatId },
        create: { chatId, integrationId: integration.id, workspaceId: integration.workspaceId },
        update: { integrationId: integration.id, workspaceId: integration.workspaceId },
      });
      await say(chatId, `Hi! You're now talking to ${integration.workspace.name}. Tell us what's going on and we'll get back to you here.`);
      return { status: "started" };
    }
  }

  const route = await db.telegramChatRoute.findUnique({ where: { chatId }, include: { integration: true } });
  if (!route || route.integration.status !== "active") {
    if (msg.chat.type === "private" && (msg.text ?? msg.caption)) {
      await say(chatId, "Hi! To reach a support team, open the support link the company gave you.");
    }
    return { status: "ignored", reason: "unrouted_chat" };
  }
  if (await handleTeamReply(deps, route.integration, msg)) return { status: "edited" };
  const result = await ingestTelegramUpdate(db, { id: route.integration.id, workspaceId: route.workspaceId, botUsername: route.integration.botUsername }, update);
  await afterIngest(deps, result);
  return result;
}

/** Own bots can link groups with codes too (to set the client or the team group in one step). */
export async function handleOwnBotLink(
  deps: Pick<AppDeps, "db" | "telegram">,
  integration: Pick<TelegramIntegration, "id" | "kind" | "botTokenEnc" | "botUsername" | "workspaceId">,
  update: TelegramUpdate,
): Promise<boolean> {
  const msg = update.message;
  if (!msg) return false;
  if (msg.migrate_to_chat_id) {
    await moveChat(deps.db, String(msg.chat.id), String(msg.migrate_to_chat_id), integration.id);
    return true;
  }
  const isGroup = msg.chat.type === "group" || msg.chat.type === "supergroup";
  const command = parseLinkCommand(msg.text);
  if (!command || (command.bot && command.bot !== integration.botUsername.toLowerCase())) return false;
  const chatId = String(msg.chat.id);
  if (command.code.startsWith("m")) {
    const outcome = await linkTelegramUser(deps.db, { code: command.code, from: msg.from, onlyWorkspaceId: integration.workspaceId });
    await deps.telegram
      .sendMessage(botToken(integration), { chatId, text: userLinkReply(outcome), replyToMessageId: isGroup ? msg.message_id : undefined })
      .catch((err: Error) => logger.warn({ err: { message: err.message } }, "own bot user-link reply failed"));
    return true;
  }
  if (!isGroup) {
    if (msg.chat.type !== "private" || !command.code.startsWith("i")) return false;
    const invited = await acceptClientInvite(deps.db, { code: command.code, chatId, from: msg.from, onlyIntegrationId: integration.id });
    await deps.telegram
      .sendMessage(botToken(integration), { chatId, text: inviteReply(invited) })
      .catch((err: Error) => logger.warn({ err: { message: err.message } }, "own bot invite reply failed"));
    return true;
  }
  const outcome = await linkGroup(deps.db, { code: command.code, chatId, title: msg.chat.title?.slice(0, 200) ?? null, onlyIntegrationId: integration.id });
  await deps.telegram
    .sendMessage(botToken(integration), { chatId, text: linkReply(outcome), replyToMessageId: msg.message_id })
    .catch((err: Error) => logger.warn({ err: { message: err.message } }, "own bot link reply failed"));
  return true;
}
