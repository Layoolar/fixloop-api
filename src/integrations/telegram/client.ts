// Minimal Telegram Bot API client. The bot token is part of the request URL, so errors are
// rewritten to never include the URL or token.

export interface TelegramBotInfo {
  id: number;
  username: string;
}

export interface TelegramApi {
  getMe(token: string): Promise<TelegramBotInfo>;
  setWebhook(token: string, opts: { url: string; secretToken: string; allowedUpdates: string[] }): Promise<void>;
  deleteWebhook(token: string): Promise<void>;
  sendMessage(token: string, opts: { chatId: string; text: string; replyToMessageId?: number }): Promise<{ messageId: number }>;
}

export class TelegramError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

export function createTelegramClient(baseUrl = "https://api.telegram.org"): TelegramApi {
  async function call<T>(token: string, method: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new TelegramError(`Telegram ${method} request failed (network)`);
    }
    let json: { ok?: boolean; result?: T; description?: string } = {};
    try {
      json = (await res.json()) as typeof json;
    } catch {
      // ignore
    }
    if (!res.ok || !json.ok) {
      const desc = typeof json.description === "string" ? json.description.slice(0, 200) : "unknown error";
      throw new TelegramError(`Telegram ${method} failed: ${desc}`, res.status);
    }
    return json.result as T;
  }

  return {
    async getMe(token) {
      const r = await call<{ id: number; username?: string; is_bot?: boolean }>(token, "getMe");
      if (!r.is_bot || !r.username) throw new TelegramError("Token does not belong to a bot");
      return { id: r.id, username: r.username };
    },
    async setWebhook(token, opts) {
      await call(token, "setWebhook", {
        url: opts.url,
        secret_token: opts.secretToken,
        allowed_updates: opts.allowedUpdates,
        drop_pending_updates: false,
      });
    },
    async deleteWebhook(token) {
      await call(token, "deleteWebhook", { drop_pending_updates: false });
    },
    async sendMessage(token, opts) {
      const r = await call<{ message_id: number }>(token, "sendMessage", {
        chat_id: opts.chatId,
        text: opts.text,
        ...(opts.replyToMessageId
          ? { reply_parameters: { message_id: opts.replyToMessageId, allow_sending_without_reply: true } }
          : {}),
      });
      return { messageId: r.message_id };
    },
  };
}

/** Telegram bot tokens look like "<digits>:<35+ chars>". */
export function looksLikeBotToken(token: string): boolean {
  return /^\d{5,15}:[A-Za-z0-9_-]{30,}$/.test(token);
}
