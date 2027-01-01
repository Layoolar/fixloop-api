import { Prisma, type TelegramIntegration } from "@prisma/client";
import { can, ROLE_LABEL } from "../../auth/roles.js";
import type { Db } from "../../db.js";
import type { AppDeps } from "../../deps.js";
import { audit } from "../../lib/audit.js";
import { randomToken, sha256 } from "../../lib/crypto.js";
import { HttpError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { approveAndSend, discardDraft, editDraft } from "../../replies/service.js";
import { HELPDESK_LABEL } from "../helpdesk/client.js";
import { CHANNEL_INCLUDE, channelActive, editText, isHelpdesk, replyTarget, sendText } from "../../channels/send.js";
import type { InlineButton } from "./client.js";
import type { IngestResult, TelegramUpdate } from "./ingest.js";
import { botToken } from "./shared.js";
import { PRODUCT } from "../../product.js";

// The customer's own team group in Telegram (Brainstorm §4D-E):
// - alerts: new issue, draft ready (with Approve / Edit / Discard buttons), PR opened;
// - only teammates who linked their Telegram account to a Fixloop login can press the buttons;
// - an instant "we got this" acknowledgement in customer chats, which can be turned off.

type Deps = Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config">;
type Integration = Pick<TelegramIntegration, "id" | "kind" | "botTokenEnc" | "workspaceId">;
type Message = NonNullable<TelegramUpdate["message"]>;
type CallbackQuery = NonNullable<TelegramUpdate["callback_query"]>;

export const USER_CODE_TTL_MS = 15 * 60 * 1000;
export const newUserCode = () => `m${randomToken(15)}`;
export const DEFAULT_ACK = "Thanks, we got your message and we're looking into it. We'll reply here.";
const CARD_BODY_MAX = 2500;
const QUOTE_MAX = 300;

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const fullName = (u: { first_name?: string; last_name?: string } | undefined) =>
  [u?.first_name, u?.last_name].filter(Boolean).join(" ").slice(0, 200) || null;

// ---------------------------------------------------------------------------------------------
// Linking a teammate's Telegram account ("/me <code>" or t.me/<bot>?start=<code>)

type UserLinkOutcome = { ok: true; name: string } | { ok: false };

export async function linkTelegramUser(
  db: Db,
  opts: { code: string; from: Message["from"]; onlyWorkspaceId?: string },
): Promise<UserLinkOutcome> {
  if (!opts.from) return { ok: false };
  const row = await db.telegramUserCode.findUnique({ where: { codeHash: sha256(opts.code) } });
  if (!row || row.usedAt || row.expiresAt <= new Date()) return { ok: false };
  if (opts.onlyWorkspaceId && row.workspaceId !== opts.onlyWorkspaceId) return { ok: false };
  const member = await db.membership.findUnique({ where: { userId_workspaceId: { userId: row.userId, workspaceId: row.workspaceId } }, include: { user: true } });
  if (!member) return { ok: false };
  const telegramUserId = String(opts.from.id);
  return db.$transaction(async (tx) => {
    const claimed = await tx.telegramUserCode.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
    if (claimed.count === 0) return { ok: false as const };
    // One Telegram account per login and one login per Telegram account, per workspace.
    await tx.telegramUserLink.deleteMany({ where: { workspaceId: row.workspaceId, OR: [{ userId: row.userId }, { telegramUserId }] } });
    const link = await tx.telegramUserLink.create({
      data: { workspaceId: row.workspaceId, userId: row.userId, telegramUserId, username: opts.from!.username ?? null, displayName: fullName(opts.from) },
    });
    await audit(tx, { workspaceId: row.workspaceId, actorType: "user", actorId: row.userId, action: "telegram.user_linked", targetType: "telegram_user", targetId: link.id });
    return { ok: true as const, name: member.user.name ?? member.user.email };
  });
}

export function userLinkReply(outcome: UserLinkOutcome): string {
  return outcome.ok
    ? `Linked to ${outcome.name}. You can now approve replies from your team group.`
    : `That code expired or was already used. Make a new one in ${PRODUCT.name} (Settings, Link Telegram).`;
}

// ---------------------------------------------------------------------------------------------
// Alerts

/** Team groups in Telegram and team channels in Slack. */
async function teamChats(db: Db, workspaceId: string) {
  return db.conversation.findMany({
    where: { workspaceId, audience: "internal", chatType: "group", OR: [{ integration: { status: "active" } }, { slack: { status: "active" } }] },
    include: CHANNEL_INCLUDE,
  });
}

function issueUrl(deps: Deps, issueId: string) {
  return `${deps.config.PUBLIC_APP_URL}/issues/${issueId}`;
}

/** Telegram refuses non-public button links (e.g. localhost), so those go in the text instead. */
function openButton(deps: Deps, issueId: string): InlineButton[] {
  const url = issueUrl(deps, issueId);
  return url.startsWith("https://") ? [{ text: `Open in ${PRODUCT.name}`, url }] : [];
}

async function issueContext(db: Db, issueId: string) {
  const issue = await db.issue.findUnique({
    where: { id: issueId },
    include: { conversation: { include: { client: true } } },
  });
  if (!issue) return null;
  const last = await db.message.findFirst({ where: { issueId, direction: "inbound" }, orderBy: { sentAt: "desc" } });
  const c = issue.conversation;
  const place = c.client?.name ?? (c.chatType === "group" ? c.title : null);
  const person = last?.senderName ?? c.endUserName;
  const from = [place, person].filter(Boolean).join(" · ") || "a customer";
  return { issue, from, lastText: last?.text ?? "" };
}

/** Posts to every team group of the workspace and remembers the messages. */
async function postToTeam(
  deps: Deps,
  workspaceId: string,
  alert: { kind: "new_issue" | "draft" | "pr" | "notice"; text: string; issueId?: string; draftId?: string; buttons?: InlineButton[][] },
): Promise<number> {
  let posted = 0;
  for (const chat of await teamChats(deps.db, workspaceId)) {
    try {
      const sent = await sendText(deps, chat, { text: alert.text, buttons: alert.buttons });
      await deps.db.teamAlert.create({
        data: {
          workspaceId,
          conversationId: chat.id,
          kind: alert.kind,
          issueId: alert.issueId ?? null,
          draftId: alert.draftId ?? null,
          externalMessageId: sent.messageId,
          text: alert.text,
        },
      });
      posted += 1;
    } catch (err) {
      logger.warn({ conversationId: chat.id, err: { message: (err as Error).message } }, "team alert failed");
    }
  }
  return posted;
}

/** A plain message to the team group (with an "Open in Fixloop" button when there's an issue). Never throws. */
export async function postNotice(deps: Deps, workspaceId: string, text: string, issueId?: string): Promise<number> {
  try {
    const open = issueId ? openButton(deps, issueId) : [];
    const link = issueId && !open.length ? `\n\n${issueUrl(deps, issueId)}` : "";
    return await postToTeam(deps, workspaceId, { kind: "notice", text: text + link, issueId, buttons: open.length ? [open] : undefined });
  } catch (err) {
    logger.warn({ workspaceId, err: { message: (err as Error).message } }, "team notice failed");
    return 0;
  }
}

/** The fix is live: say so, then one Approve card per reporter's "it's fixed" message. */
export async function alertFixLive(deps: Deps, taskId: string, draftIds: string[]): Promise<void> {
  const task = await deps.db.task.findUnique({ where: { id: taskId }, include: { issue: true } });
  if (!task?.issue) return;
  const who = draftIds.length === 1 ? "the reporter" : `all ${draftIds.length} reporters`;
  await postNotice(deps, task.workspaceId, `Fix is live: ${task.issue.summary ?? "issue"}\nApprove the "it's fixed" message to ${who} below.`, task.issue.id);
  for (const id of draftIds) await alertDraft(deps, id);
}

export async function alertNewIssue(deps: Deps, issueId: string): Promise<void> {
  const ctx = await issueContext(deps.db, issueId);
  if (!ctx || ctx.issue.conversation.audience !== "customer") return;
  const link = issueUrl(deps, issueId);
  const text = `New issue from ${ctx.from}\n\n"${cut(ctx.lastText, QUOTE_MAX)}"${link.startsWith("https://") ? "" : `\n\n${link}`}`;
  const open = openButton(deps, issueId);
  await postToTeam(deps, ctx.issue.workspaceId, { kind: "new_issue", text, issueId, buttons: open.length ? [open] : undefined });
}

async function draftCard(deps: Deps, draftId: string) {
  const draft = await deps.db.draftReply.findUnique({ where: { id: draftId }, include: { issue: { select: { conversation: { select: { whatsapp: { select: { listenOnly: true } } } } } } } });
  if (!draft) return null;
  // WhatsApp listen-only: the team replies from its usual channel, so no send button.
  const listenOnly = !!draft.issue.conversation.whatsapp?.listenOnly;
  const ctx = await issueContext(deps.db, draft.issueId);
  if (!ctx) return null;
  const link = issueUrl(deps, draft.issueId);
  const summary = ctx.issue.summary ? `: ${cut(ctx.issue.summary, 150)}` : "";
  const unconfirmed = draft.ifVerifiedBody
    ? `\n\nWho is this? Not confirmed yet. Confirm it in ${PRODUCT.name} and a fuller reply is ready.`
    : "";
  const text =
    (draft.kind === "fixed_notice" ? `"It's fixed" message for ${ctx.from}${summary}\n\n` : `Draft reply for ${ctx.from}${summary}\n\n`) +
    `They said: "${cut(ctx.lastText, QUOTE_MAX)}"\n\n` +
    `Reply:\n${cut(draft.body, CARD_BODY_MAX)}${unconfirmed}` +
    (listenOnly ? "\n\nWhatsApp listen-only: send this from your usual channel." : "") +
    (link.startsWith("https://") ? "" : `\n\n${link}`);
  const buttons: InlineButton[][] = listenOnly
    ? [[{ text: "Discard", callbackData: `fx:d:${draft.id}` }]]
    : [
        [{ text: "Approve and send", callbackData: `fx:a:${draft.id}` }],
        [
          { text: "Edit", callbackData: `fx:e:${draft.id}` },
          { text: "Discard", callbackData: `fx:d:${draft.id}` },
        ],
      ];
  const open = openButton(deps, draft.issueId);
  if (open.length) buttons.push(open);
  return { draft, text, buttons };
}

export async function alertDraft(deps: Deps, draftId: string): Promise<void> {
  if (await autoNote(deps, draftId)) return;
  const card = await draftCard(deps, draftId);
  if (!card || card.draft.status !== "draft") return;
  await postToTeam(deps, card.draft.workspaceId, { kind: "draft", text: card.text, issueId: card.draft.issueId, draftId, buttons: card.buttons });
}

/**
 * Helpdesk tickets with auto notes on: the findings and suggested reply go straight to the ticket
 * as a private note (the customer never sees it), and the team group just hears about it.
 */
async function autoNote(deps: Deps, draftId: string): Promise<boolean> {
  const draft = await deps.db.draftReply.findUnique({ where: { id: draftId }, include: { issue: { include: { conversation: { include: { helpdesk: true } } } } } });
  const hd = draft?.issue.conversation.helpdesk;
  if (!draft || draft.status !== "draft" || !hd?.autoNote || hd.status !== "active") return false;
  const out = await approveAndSend(deps, draft.workspaceId, draftId, null);
  const where = `${HELPDESK_LABEL[hd.kind]} ticket #${draft.issue.conversation.externalChatId}`;
  await postNotice(
    deps,
    draft.workspaceId,
    out.status === "sent" ? `Findings and a suggested reply were added to ${where} as a private note.` : `Could not add the note to ${where}: ${out.sendError ?? "unknown error"}`,
    draft.issueId,
  );
  return out.status === "sent";
}

export async function alertPr(deps: Deps, taskId: string): Promise<void> {
  const task = await deps.db.task.findUnique({ where: { id: taskId }, include: { pullRequests: { orderBy: { mergeOrder: "asc" } } } });
  if (!task?.issueId) return;
  const prs = task.pullRequests.length ? task.pullRequests.map((p) => ({ repo: p.repository, url: p.url })) : task.prUrl ? [{ repo: null, url: task.prUrl }] : [];
  if (!prs.length) return;
  const ctx = await issueContext(deps.db, task.issueId);
  if (!ctx) return;
  const text =
    prs.length > 1
      ? `Fix ready for review (issue from ${ctx.from}): ${prs.length} PRs, merge in this order:\n${prs.map((p, i) => `${i + 1}. ${p.repo}: ${p.url}`).join("\n")}`
      : `Fix ready for review (issue from ${ctx.from}):\n${prs[0]!.url}`;
  const open = openButton(deps, task.issueId);
  await postToTeam(deps, task.workspaceId, {
    kind: "pr",
    text,
    issueId: task.issueId,
    buttons: [[{ text: prs.length > 1 ? "Open first PR" : "Open PR", url: prs[0]!.url }, ...open]],
  });
}

/**
 * Brings every team card of a draft up to date: a pending draft shows its current text and
 * buttons; a sent or discarded one shows who did it, without buttons.
 */
export async function syncDraftCards(deps: Deps, draftId: string, done?: string): Promise<void> {
  const cards = await deps.db.teamAlert.findMany({ where: { draftId, kind: "draft" }, include: { conversation: { include: CHANNEL_INCLUDE } } });
  if (!cards.length) return;
  const fresh = done ? null : await draftCard(deps, draftId);
  for (const card of cards) {
    if (!channelActive(card.conversation)) continue;
    const text = fresh ? fresh.text : `${card.text}\n\n${done}`;
    try {
      await editText(deps, card.conversation, card.externalMessageId, text, fresh?.buttons);
      if (fresh) await deps.db.teamAlert.update({ where: { id: card.id }, data: { text } });
    } catch (err) {
      logger.warn({ alertId: card.id, err: { message: (err as Error).message } }, "team card update failed");
    }
  }
}

/** After a task's result is stored: post the draft or the PR to the team group. Never throws. */
export async function alertTaskFinished(deps: Deps, taskId: string): Promise<void> {
  try {
    const task = await deps.db.task.findUnique({ where: { id: taskId } });
    if (!task || task.state !== "completed" || !task.issueId) return;
    if (task.type === "investigate") {
      const draft = await deps.db.draftReply.findFirst({ where: { taskId, status: "draft" }, orderBy: { createdAt: "desc" } });
      if (draft) await alertDraft(deps, draft.id);
    } else if (task.type === "fix") {
      await alertPr(deps, taskId);
    }
  } catch (err) {
    logger.warn({ taskId, err: { message: (err as Error).message } }, "task alert failed");
  }
}

// ---------------------------------------------------------------------------------------------
// Instant acknowledgement

export async function sendAck(deps: Deps, issueId: string): Promise<boolean> {
  const issue = await deps.db.issue.findUnique({
    where: { id: issueId },
    include: { workspace: true, conversation: { include: { client: true, ...CHANNEL_INCLUDE } } },
  });
  if (!issue) return false;
  const c = issue.conversation;
  // Helpdesks send their own auto-replies; Fixloop only adds private notes there.
  if (c.audience !== "customer" || isHelpdesk(c) || !channelActive(c)) return false;
  const enabled = c.client?.ackEnabled ?? issue.workspace.ackEnabled;
  if (!enabled) return false;
  // A listen-only WhatsApp line can be set to stay fully silent (WHATSAPP_LISTEN_ONLY_ACK=false).
  if (c.whatsapp?.listenOnly && !deps.config.WHATSAPP_LISTEN_ONLY_ACK) return false;
  const text = issue.workspace.ackText?.trim() || DEFAULT_ACK;
  const first = await deps.db.message.findFirst({ where: { issueId, direction: "inbound" }, orderBy: { sentAt: "asc" } });
  const replyTo = c.chatType === "group" ? replyTarget(c, first) : null;
  try {
    const sent = await sendText(deps, c, { text, replyTo });
    const now = new Date();
    await deps.db.message.create({
      data: {
        workspaceId: issue.workspaceId,
        conversationId: c.id,
        issueId,
        direction: "outbound",
        externalMessageId: sent.messageId,
        text,
        sentAt: now,
        idempotencyKey: `ack:${issueId}`,
      },
    });
    await audit(deps.db, { workspaceId: issue.workspaceId, actorType: "system", action: "issue.acknowledged", targetType: "issue", targetId: issueId });
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return true;
    logger.warn({ issueId, err: { message: (err as Error).message } }, "acknowledgement failed");
    return false;
  }
}

/** Everything that follows a stored inbound message: acknowledgement, team alert, triage. Never throws. */
export async function afterIngest(deps: Deps & Pick<AppDeps, "onInboundMessage">, result: IngestResult): Promise<void> {
  if (result.status !== "stored" || !result.issueId) return;
  if (result.issueCreated) {
    try {
      await sendAck(deps, result.issueId);
      await alertNewIssue(deps, result.issueId);
    } catch (err) {
      logger.warn({ issueId: result.issueId, err: { message: (err as Error).message } }, "new issue follow-up failed");
    }
  }
  if (result.needsTriage) deps.onInboundMessage?.(result.issueId);
}

// ---------------------------------------------------------------------------------------------
// Buttons and edit replies in the team group

/** The Fixloop user behind a Telegram account in this workspace, if linked and still a member. */
async function teammate(db: Db, workspaceId: string, telegramUserId: number) {
  const link = await db.telegramUserLink.findUnique({
    where: { workspaceId_telegramUserId: { workspaceId, telegramUserId: String(telegramUserId) } },
    include: { user: true },
  });
  if (!link) return null;
  const member = await db.membership.findUnique({ where: { userId_workspaceId: { userId: link.userId, workspaceId } } });
  if (!member) return null;
  return { userId: link.userId, role: member.role, name: link.user.name ?? link.displayName ?? "a teammate" };
}

const NOT_LINKED = `Only teammates who linked their Telegram to ${PRODUCT.name} can do this. In ${PRODUCT.name}: Settings, Link Telegram.`;

export async function handleCallback(deps: Deps, integration: Integration, cq: CallbackQuery): Promise<void> {
  const { db, telegram } = deps;
  const token = botToken(integration);
  const answer = (text?: string, showAlert = false) =>
    telegram.answerCallbackQuery(token, { callbackQueryId: cq.id, text, showAlert }).catch((err: Error) => logger.warn({ err: { message: err.message } }, "callback answer failed"));

  const m = /^fx:([ade]):([a-z0-9]{10,40})$/.exec(cq.data ?? "");
  if (!m || !cq.message) return void (await answer());
  const [, action, draftId] = m as unknown as [string, "a" | "d" | "e", string];
  const chatId = String(cq.message.chat.id);
  const conversation = await db.conversation.findUnique({ where: { integrationId_externalChatId: { integrationId: integration.id, externalChatId: chatId } } });
  if (!conversation || conversation.audience !== "internal") return void (await answer("These buttons only work in your team group.", true));
  const workspaceId = conversation.workspaceId;
  const who = await teammate(db, workspaceId, cq.from.id);
  if (!who) return void (await answer(NOT_LINKED, true));
  if (!can(who.role, "reply")) return void (await answer(`A ${ROLE_LABEL[who.role]} can't send or change replies. Ask an owner or admin.`, true));
  const draft = await db.draftReply.findFirst({ where: { id: draftId, workspaceId } });
  if (!draft) return void (await answer("That draft no longer exists.", true));

  try {
    if (action === "a") {
      const out = await approveAndSend(deps, workspaceId, draftId, who.userId);
      if (out.status === "sent") {
        await answer("Sent.");
        await syncDraftCards(deps, draftId, `Sent by ${who.name}.`);
      } else {
        await answer(`Could not send: ${out.sendError ?? "unknown error"}. Try again or open ${PRODUCT.name}.`, true);
      }
    } else if (action === "d") {
      await discardDraft(db, workspaceId, draftId, who.userId);
      await answer("Discarded.");
      await syncDraftCards(deps, draftId, `Discarded by ${who.name}.`);
    } else {
      if (!["draft", "send_failed"].includes(draft.status)) return void (await answer(`This draft is already ${draft.status}.`, true));
      const tag = cq.from.username ? `@${cq.from.username}` : who.name;
      const prompt = await telegram.sendMessage(token, {
        chatId,
        text: `${tag}, reply to this message with the new text for the draft.`,
        replyToMessageId: cq.message.message_id,
        forceReply: true,
      });
      await db.teamAlert.create({
        data: {
          workspaceId,
          conversationId: conversation.id,
          kind: "edit_prompt",
          issueId: draft.issueId,
          draftId,
          externalMessageId: String(prompt.messageId),
          text: "",
          forTelegramUserId: String(cq.from.id),
        },
      });
      await answer("Reply to my message with the new text.");
    }
  } catch (err) {
    if (err instanceof HttpError) return void (await answer(err.message, true));
    throw err;
  }
}

/** A teammate replied to an "edit" prompt with the new text. Returns true when the message was handled. */
export async function handleTeamReply(deps: Deps, integration: Integration, msg: Message): Promise<boolean> {
  if (!msg.reply_to_message || !msg.text || !msg.from) return false;
  if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") return false;
  const { db, telegram } = deps;
  const chatId = String(msg.chat.id);
  const conversation = await db.conversation.findUnique({ where: { integrationId_externalChatId: { integrationId: integration.id, externalChatId: chatId } } });
  if (!conversation || conversation.audience !== "internal") return false;
  const prompt = await db.teamAlert.findUnique({
    where: { conversationId_externalMessageId: { conversationId: conversation.id, externalMessageId: String(msg.reply_to_message.message_id) } },
  });
  if (!prompt || prompt.kind !== "edit_prompt" || !prompt.draftId || prompt.forTelegramUserId !== String(msg.from.id)) return false;

  const token = botToken(integration);
  const say = (text: string) =>
    telegram.sendMessage(token, { chatId, text, replyToMessageId: msg.message_id }).catch((err: Error) => logger.warn({ err: { message: err.message } }, "team reply failed"));
  if (prompt.usedAt) {
    await say("That edit was already saved. Press Edit again to change it.");
    return true;
  }
  const who = await teammate(db, conversation.workspaceId, msg.from.id);
  if (!who) {
    await say(NOT_LINKED);
    return true;
  }
  if (!can(who.role, "reply")) {
    await say(`A ${ROLE_LABEL[who.role]} can't change replies. Ask an owner or admin.`);
    return true;
  }
  try {
    await editDraft(db, conversation.workspaceId, prompt.draftId, msg.text.trim(), who.userId);
  } catch (err) {
    if (err instanceof HttpError) {
      await say(err.message);
      return true;
    }
    throw err;
  }
  await db.teamAlert.update({ where: { id: prompt.id }, data: { usedAt: new Date() } });
  await syncDraftCards(deps, prompt.draftId);
  await say("Saved. The draft above shows the new text; press Approve and send when ready.");
  return true;
}
