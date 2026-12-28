// Minimal Telegram Bot API client. The bot token is part of the request URL, so errors are
// rewritten to never include the URL or token.

export interface TelegramBotInfo {
  id: number;
  username: string;
}

/** An inline button under a message: pressing it sends callbackData back to the webhook, or opens url. */
export type InlineButton = { text: string; callbackData: string } | { text: string; url: string };

export interface SendOptions {
  chatId: string;
  text: string;
  replyToMessageId?: number;
  /** Rows of inline buttons. */
  buttons?: InlineButton[][];
  /** Ask the reader's app to open a reply to this message (used for "send the new text"). */
  forceReply?: boolean;
}

export interface TelegramApi {
  getMe(token: string): Promise<TelegramBotInfo>;
  setWebhook(token: string, opts: { url: string; secretToken: string; allowedUpdates: string[] }): Promise<void>;
  deleteWebhook(token: string): Promise<void>;
  sendMessage(token: string, opts: SendOptions): Promise<{ messageId: number }>;
  /** Replaces a message's text; buttons are removed unless given again. */
  editMessageText(token: string, opts: { chatId: string; messageId: number; text: string; buttons?: InlineButton[][] }): Promise<void>;
  /** Ends the button's loading spinner, optionally with a short notice or a pop-up. */
  answerCallbackQuery(token: string, opts: { callbackQueryId: string; text?: string; showAlert?: boolean }): Promise<void>;
}

function keyboard(buttons: InlineButton[][] | undefined) {
  return {
    inline_keyboard: (buttons ?? []).map((row) =>
      row.map((b) => ("url" in b ? { text: b.text, url: b.url } : { text: b.text, callback_data: b.callbackData })),
    ),
  };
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
        ...(opts.buttons?.length ? { reply_markup: keyboard(opts.buttons) } : {}),
        ...(opts.forceReply ? { reply_markup: { force_reply: true, selective: true } } : {}),
      });
      return { messageId: r.message_id };
    },
    async editMessageText(token, opts) {
      await call(token, "editMessageText", {
        chat_id: opts.chatId,
        message_id: opts.messageId,
        text: opts.text,
        reply_markup: keyboard(opts.buttons),
      });
    },
    async answerCallbackQuery(token, opts) {
      await call(token, "answerCallbackQuery", {
        callback_query_id: opts.callbackQueryId,
        ...(opts.text ? { text: opts.text.slice(0, 200) } : {}),
        ...(opts.showAlert ? { show_alert: true } : {}),
      });
    },
  };
}

/** Telegram bot tokens look like "<digits>:<35+ chars>". */
export function looksLikeBotToken(token: string): boolean {
  return /^\d{5,15}:[A-Za-z0-9_-]{30,}$/.test(token);
}
