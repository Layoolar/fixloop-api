import { hmacSha256Hex, safeEqual } from "../../lib/crypto.js";
import type { InlineButton } from "../telegram/client.js";

// Minimal Slack Web API client for the customer's own Slack app. Errors never include the token.

export interface SlackChannel {
  id: string;
  name: string;
  isPrivate: boolean;
  /** Slack Connect: shared with another company's Slack. */
  isShared: boolean;
}

export interface SlackOAuthResult {
  botToken: string;
  botUserId: string;
  teamId: string;
  teamName: string | null;
}

export interface SlackApi {
  /** Trades the code from "Add to Slack" for the bot token (oauth.v2.access). */
  oauthAccess(opts: { clientId: string; clientSecret: string; code: string; redirectUri: string }): Promise<SlackOAuthResult>;
  authTest(token: string): Promise<{ teamId: string; teamName: string | null; botUserId: string }>;
  postMessage(token: string, opts: { channel: string; text: string; threadTs?: string; buttons?: InlineButton[][] }): Promise<{ ts: string }>;
  updateMessage(token: string, opts: { channel: string; ts: string; text: string; buttons?: InlineButton[][] }): Promise<void>;
  /** Channels the bot is a member of. */
  listChannels(token: string): Promise<SlackChannel[]>;
  userInfo(token: string, userId: string): Promise<{ name: string | null; email: string | null; isBot: boolean }>;
  openView(token: string, triggerId: string, view: Record<string, unknown>): Promise<void>;
  postEphemeral(token: string, opts: { channel: string; user: string; text: string }): Promise<void>;
}

export class SlackError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
  ) {
    super(message);
  }
}

/** Slack request signing: v0=HMAC-SHA256(signing secret, "v0:<timestamp>:<raw body>"), within 5 minutes. */
export function verifySlackSignature(signingSecret: string, rawBody: Buffer | undefined, timestamp: string | undefined, signature: string | undefined, now = Date.now()): boolean {
  if (!rawBody || !timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return false;
  const expected = `v0=${hmacSha256Hex(signingSecret, `v0:${timestamp}:${rawBody.toString("utf8")}`)}`;
  return safeEqual(expected, signature);
}

/**
 * Telegram-style button rows as Slack blocks. A callback button keeps its data as both the
 * action id prefix and the value, so the same "fx:a:<draftId>" handling works for both.
 */
export function slackBlocks(text: string, buttons?: InlineButton[][]): Record<string, unknown>[] | undefined {
  if (!buttons?.length) return undefined;
  const elements = buttons.flat().map((b, i) =>
    "url" in b
      ? { type: "button", text: { type: "plain_text", text: b.text.slice(0, 75) }, url: b.url, action_id: `open_${i}` }
      : {
          type: "button",
          text: { type: "plain_text", text: b.text.slice(0, 75) },
          action_id: `${b.callbackData.slice(0, 4)}${i}`,
          value: b.callbackData,
          ...(b.callbackData.startsWith("fx:a:") ? { style: "primary" } : b.callbackData.startsWith("fx:d:") ? { style: "danger" } : {}),
        },
  );
  return [
    { type: "section", text: { type: "mrkdwn", text: escapeMrkdwn(text).slice(0, 2900) } },
    { type: "actions", elements },
  ];
}

/** Slack treats &, < and > as markup. */
export const escapeMrkdwn = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function createSlackClient(baseUrl = "https://slack.com/api"): SlackApi {
  async function call<T extends Record<string, unknown>>(token: string, method: string, body: Record<string, unknown>, form = false): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${baseUrl}/${method}`, {
        method: "POST",
        headers: form
          ? { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" }
          : { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
        body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new SlackError("Could not reach Slack");
    }
    const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string } & T;
    if (!json.ok) throw new SlackError(`Slack refused the request (${String(json.error ?? res.status).slice(0, 80)})`, json.error);
    return json;
  }

  return {
    async oauthAccess(opts) {
      let res: Response;
      try {
        res = await fetch(`${baseUrl}/oauth.v2.access`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ client_id: opts.clientId, client_secret: opts.clientSecret, code: opts.code, redirect_uri: opts.redirectUri }).toString(),
          signal: AbortSignal.timeout(15000),
        });
      } catch {
        throw new SlackError("Could not reach Slack");
      }
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; access_token?: string; token_type?: string; bot_user_id?: string; team?: { id?: string; name?: string } };
      if (!json.ok || !json.access_token?.startsWith("xoxb-") || !json.bot_user_id || !json.team?.id) {
        throw new SlackError(`Slack refused the request (${String(json.error ?? res.status).slice(0, 80)})`, json.error);
      }
      return { botToken: json.access_token, botUserId: json.bot_user_id, teamId: json.team.id, teamName: json.team.name ?? null };
    },
    async authTest(token) {
      const r = await call<{ team_id: string; team?: string; user_id: string }>(token, "auth.test", {});
      return { teamId: r.team_id, teamName: r.team ?? null, botUserId: r.user_id };
    },
    async postMessage(token, opts) {
      const r = await call<{ ts: string }>(token, "chat.postMessage", {
        channel: opts.channel,
        text: opts.text,
        thread_ts: opts.threadTs,
        blocks: slackBlocks(opts.text, opts.buttons),
        unfurl_links: false,
      });
      return { ts: r.ts };
    },
    async updateMessage(token, opts) {
      await call(token, "chat.update", { channel: opts.channel, ts: opts.ts, text: opts.text, blocks: slackBlocks(opts.text, opts.buttons) ?? [] });
    },
    async listChannels(token) {
      const out: SlackChannel[] = [];
      let cursor = "";
      for (let page = 0; page < 10; page++) {
        const r = await call<{ channels: Array<{ id: string; name: string; is_private?: boolean; is_ext_shared?: boolean; is_shared?: boolean }>; response_metadata?: { next_cursor?: string } }>(
          token,
          "users.conversations",
          { types: "public_channel,private_channel", exclude_archived: "true", limit: "200", ...(cursor ? { cursor } : {}) },
          true,
        );
        for (const c of r.channels) out.push({ id: c.id, name: c.name, isPrivate: !!c.is_private, isShared: !!(c.is_ext_shared ?? c.is_shared) });
        cursor = r.response_metadata?.next_cursor ?? "";
        if (!cursor) break;
      }
      return out;
    },
    async userInfo(token, userId) {
      const r = await call<{ user: { real_name?: string; name?: string; is_bot?: boolean; profile?: { email?: string; real_name?: string } } }>(token, "users.info", { user: userId }, true);
      return { name: r.user.profile?.real_name || r.user.real_name || r.user.name || null, email: r.user.profile?.email ?? null, isBot: !!r.user.is_bot };
    },
    async openView(token, triggerId, view) {
      await call(token, "views.open", { trigger_id: triggerId, view });
    },
    async postEphemeral(token, opts) {
      await call(token, "chat.postEphemeral", { channel: opts.channel, user: opts.user, text: opts.text });
    },
  };
}
