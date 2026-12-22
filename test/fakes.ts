import type { TelegramApi } from "../src/integrations/telegram/client.js";
import { TelegramError } from "../src/integrations/telegram/client.js";

export const VALID_BOT_TOKEN = "1234567890:AAH_test_token_abcdefghijklmnopqrstuv";

export class FakeTelegram implements TelegramApi {
  webhooks = new Map<string, { url: string; secretToken: string }>();
  sent: Array<{ token: string; chatId: string; text: string; replyToMessageId?: number }> = [];
  failSend = false;
  failSetWebhook = false;
  private nextMessageId = 1000;

  async getMe(token: string) {
    if (token !== VALID_BOT_TOKEN && !token.startsWith("1234567890:")) throw new TelegramError("Unauthorized", 401);
    return { id: 1234567890, username: "fixloop_test_bot" };
  }
  async setWebhook(token: string, opts: { url: string; secretToken: string }) {
    if (this.failSetWebhook) throw new TelegramError("bad webhook");
    this.webhooks.set(token, { url: opts.url, secretToken: opts.secretToken });
  }
  async deleteWebhook(token: string) {
    this.webhooks.delete(token);
  }
  async sendMessage(token: string, opts: { chatId: string; text: string; replyToMessageId?: number }) {
    if (this.failSend) throw new TelegramError("Forbidden: bot was blocked by the user", 403);
    this.sent.push({ token, ...opts });
    return { messageId: this.nextMessageId++ };
  }
}

let updateId = 5000;
export function tgUpdate(opts: { chatId?: number; text?: string; messageId?: number; updateId?: number; fromId?: number; isBot?: boolean }) {
  updateId += 1;
  return {
    update_id: opts.updateId ?? updateId,
    message: {
      message_id: opts.messageId ?? updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: opts.chatId ?? 777, type: "private" },
      from: { id: opts.fromId ?? 42, is_bot: opts.isBot ?? false, first_name: "Ada", last_name: "User" },
      text: opts.text ?? "My payment failed",
    },
  };
}
