import { createHmac } from "node:crypto";
import { safeEqual } from "../../lib/crypto.js";

// Minimal client for Meta's WhatsApp Cloud API (Graph API). Errors never include the token.

export const GRAPH_VERSION = "v25.0";
/** WhatsApp's limit for a text message body. */
export const WHATSAPP_MAX_TEXT = 4096;

export interface WhatsAppApi {
  sendText(token: string, phoneNumberId: string, opts: { to: string; text: string; replyTo?: string }): Promise<{ messageId: string }>;
  /** The number customers see, and its display name. */
  phoneInfo(token: string, phoneNumberId: string): Promise<{ displayPhoneNumber: string; verifiedName: string | null }>;
}

export class WhatsAppError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
  ) {
    super(message);
  }
}

/** Meta signs every webhook: X-Hub-Signature-256 = "sha256=" + HMAC-SHA256(app secret, raw body). */
export function verifyWhatsAppSignature(appSecret: string, rawBody: Buffer | undefined, header: string | undefined): boolean {
  if (!appSecret || !rawBody || !header?.startsWith("sha256=")) return false;
  return safeEqual(header, `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`);
}

/** Meta error codes worth explaining (others get the generic message). */
function explain(code: number | undefined, fallback: string): string {
  if (code === 131047 || code === 131026) return "WhatsApp only allows replies within 24 hours of the customer's last message";
  if (code === 131030) return "This number isn't on the test number's allowed list (Meta app > WhatsApp > API Setup > To)";
  if (code === 190) return "The WhatsApp access token is invalid or expired";
  if (code === 10 || code === 200) return "The WhatsApp token lacks permission for this phone number";
  if (code === 131056) return "Too many messages to this person; try again shortly";
  return fallback;
}

export function createWhatsAppClient(baseUrl = `https://graph.facebook.com/${GRAPH_VERSION}`, fetchImpl: typeof fetch = fetch): WhatsAppApi {
  async function call<T>(token: string, path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(`${baseUrl}/${path}`, {
        method: init.method,
        headers: { authorization: `Bearer ${token}`, ...(init.body ? { "content-type": "application/json" } : {}) },
        body: init.body ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new WhatsAppError("Could not reach WhatsApp");
    }
    const json = (await res.json().catch(() => ({}))) as { error?: { code?: number; message?: string } } & T;
    if (!res.ok || json.error) {
      const code = json.error?.code;
      throw new WhatsAppError(explain(code, `WhatsApp refused the request (${code ?? res.status})`), code);
    }
    return json;
  }

  return {
    async sendText(token, phoneNumberId, opts) {
      const r = await call<{ messages?: Array<{ id: string }> }>(token, `${encodeURIComponent(phoneNumberId)}/messages`, {
        method: "POST",
        body: {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          to: opts.to,
          type: "text",
          text: { body: opts.text.slice(0, WHATSAPP_MAX_TEXT), preview_url: false },
          ...(opts.replyTo ? { context: { message_id: opts.replyTo } } : {}),
        },
      });
      const id = r.messages?.[0]?.id;
      if (!id) throw new WhatsAppError("WhatsApp didn't return a message id");
      return { messageId: id };
    },
    async phoneInfo(token, phoneNumberId) {
      const r = await call<{ display_phone_number?: string; verified_name?: string }>(
        token,
        `${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name`,
        { method: "GET" },
      );
      return { displayPhoneNumber: r.display_phone_number ?? "", verifiedName: r.verified_name ?? null };
    },
  };
}
