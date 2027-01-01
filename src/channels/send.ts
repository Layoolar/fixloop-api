import type { Conversation, HelpdeskConnection, ShopConnection, SlackIntegration, TelegramIntegration, WhatsAppIntegration } from "@prisma/client";
import type { AppDeps } from "../deps.js";
import { decrypt, randomToken } from "../lib/crypto.js";
import { HELPDESK_LABEL, HelpdeskError, type HelpdeskConn, type HelpdeskCreds } from "../integrations/helpdesk/client.js";
import { SlackError } from "../integrations/slack/client.js";
import { TelegramError, type InlineButton } from "../integrations/telegram/client.js";
import { botToken } from "../integrations/telegram/shared.js";
import { WhatsAppError } from "../integrations/whatsapp/client.js";

// One way to talk to any conversation: Telegram chats, Slack channels and DMs, and helpdesk
// tickets (where "sending" posts a private note for the team, never a reply to the customer),
// and WhatsApp chats on Fixloop's own number (free-form replies only within 24 hours).

export const CHANNEL_INCLUDE = { integration: true, slack: true, helpdesk: true, whatsapp: true, shop: true } as const;

export type ChannelConversation = Conversation & {
  integration: TelegramIntegration | null;
  slack: SlackIntegration | null;
  helpdesk: HelpdeskConnection | null;
  whatsapp: WhatsAppIntegration | null;
  shop: ShopConnection | null;
};

type Deps = Pick<AppDeps, "telegram" | "slack" | "helpdesk" | "whatsapp" | "config">;

/** WhatsApp allows free-form messages only within 24 hours of the customer's last message. */
export const WHATSAPP_WINDOW_MS = 24 * 60 * 60 * 1000;
export const whatsappWindowOpen = (c: Pick<Conversation, "lastInboundAt">, now = Date.now()) => !!c.lastInboundAt && now - c.lastInboundAt.getTime() < WHATSAPP_WINDOW_MS;

/** A send failed in a way that is safe to show (no tokens, no URLs). */
export class ChannelError extends Error {}

export function channelActive(c: ChannelConversation): boolean {
  if (c.source === "demo") return true;
  // The chat box asks us for messages, so it works even while our calls to the shop fail.
  if (c.shop) return c.shop.status !== "removed" && c.shop.chatEnabled;
  return (c.integration ?? c.slack ?? c.helpdesk ?? c.whatsapp)?.status === "active";
}

export function channelName(c: ChannelConversation): string {
  if (c.integration) return "Telegram bot";
  if (c.slack) return "Slack app";
  if (c.helpdesk) return HELPDESK_LABEL[c.helpdesk.kind];
  if (c.whatsapp) return "WhatsApp";
  if (c.shop) return "website chat";
  if (c.source === "demo") return "demo";
  return "channel";
}

/** Helpdesk tickets get private notes: replies are sent by the team from the helpdesk itself. */
export const isHelpdesk = (c: Pick<ChannelConversation, "helpdeskId">) => !!c.helpdeskId;

export const slackToken = (s: Pick<SlackIntegration, "botTokenEnc">) => decrypt(s.botTokenEnc);

export function helpdeskConn(h: HelpdeskConnection): HelpdeskConn {
  return { kind: h.kind, domain: h.domain, creds: JSON.parse(decrypt(h.credentialsEnc)) as HelpdeskCreds };
}

/** What to reply to: the message itself in Telegram; the thread's first message in Slack. */
export function replyTarget(c: Pick<ChannelConversation, "slackIntegrationId">, m: { externalMessageId: string | null; replyToExternalId: string | null } | null): string | null {
  if (!m?.externalMessageId) return null;
  return c.slackIntegrationId ? (m.replyToExternalId ?? m.externalMessageId) : m.externalMessageId;
}

/**
 * Sends text to the conversation. `replyTo` is the external id of the message to answer:
 * a Telegram reply, a Slack thread. Returns the new message's external id.
 */
export async function sendText(deps: Deps, c: ChannelConversation, opts: { text: string; replyTo?: string | null; buttons?: InlineButton[][] }): Promise<{ messageId: string }> {
  // Demo data ("See it with demo data"): nothing leaves; the answer counts as sent.
  if (c.source === "demo") return { messageId: `demo-${Date.now()}` };
  // Website chat: the caller stores the message, and the visitor's chat box picks it up from there.
  if (c.shop) return { messageId: `web-${randomToken(12)}` };
  try {
    if (c.integration) {
      const replyTo = opts.replyTo ? Number(opts.replyTo) : undefined;
      const sent = await deps.telegram.sendMessage(botToken(c.integration), {
        chatId: c.externalChatId,
        text: opts.text,
        replyToMessageId: Number.isFinite(replyTo) ? replyTo : undefined,
        buttons: opts.buttons,
      });
      return { messageId: String(sent.messageId) };
    }
    if (c.slack) {
      const sent = await deps.slack.postMessage(slackToken(c.slack), {
        channel: c.externalChatId,
        text: opts.text,
        threadTs: c.chatType === "group" && opts.replyTo ? opts.replyTo : undefined,
        buttons: opts.buttons,
      });
      return { messageId: sent.ts };
    }
    if (c.whatsapp) {
      if (!deps.config.WHATSAPP_ACCESS_TOKEN) throw new ChannelError("WhatsApp isn't set up on this server");
      if (!whatsappWindowOpen(c)) {
        throw new ChannelError("WhatsApp only allows replies within 24 hours of the customer's last message. Ask them to write again, or reply from another channel.");
      }
      const sent = await deps.whatsapp.sendText(deps.config.WHATSAPP_ACCESS_TOKEN, deps.config.WHATSAPP_PHONE_NUMBER_ID, {
        to: c.externalChatId,
        text: opts.text,
        replyTo: opts.replyTo ?? undefined,
      });
      return { messageId: sent.messageId };
    }
    if (c.helpdesk) {
      const note = await deps.helpdesk.postNote(helpdeskConn(c.helpdesk), c.externalChatId, opts.text);
      return { messageId: `note:${note.noteId}` };
    }
  } catch (err) {
    if (err instanceof ChannelError) throw err;
    if (err instanceof TelegramError || err instanceof SlackError || err instanceof HelpdeskError || err instanceof WhatsAppError) throw new ChannelError(err.message.slice(0, 300));
    throw new ChannelError(`Could not reach the ${channelName(c)}`);
  }
  throw new ChannelError("This conversation has no channel");
}

/** Replaces a message the bot sent (team cards). Buttons are removed unless given again. WhatsApp can't edit: no-op. */
export async function editText(deps: Deps, c: ChannelConversation, messageId: string, text: string, buttons?: InlineButton[][]): Promise<void> {
  if (c.integration) {
    await deps.telegram.editMessageText(botToken(c.integration), { chatId: c.externalChatId, messageId: Number(messageId), text, buttons });
  } else if (c.slack) {
    await deps.slack.updateMessage(slackToken(c.slack), { channel: c.externalChatId, ts: messageId, text, buttons });
  }
}
