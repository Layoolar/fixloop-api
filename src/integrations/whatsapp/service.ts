import { randomInt } from "node:crypto";
import type { WhatsAppIntegration } from "@prisma/client";
import { z } from "zod";
import { ingestInbound, MAX_MESSAGE_CHARS, type IngestResult } from "../../channels/ingest.js";
import { whatsappEnabled, type Config } from "../../config.js";
import type { AppDeps } from "../../deps.js";
import { audit } from "../../lib/audit.js";
import { logger } from "../../lib/logger.js";
import { afterIngest } from "../telegram/team.js";
import type { WhatsAppApi } from "./client.js";

// Fixloop's own WhatsApp number, shared by every workspace (Roadmap §1). A person reaches a
// workspace through its support link: wa.me/<number> with the workspace's start code in the
// prefilled text. The latest link they used decides who they're talking to, as with the shared
// Telegram bot. WhatsApp has no groups here: tenants write one-to-one and are told apart by number.

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_RE = /\bFX-([A-HJ-NP-Z2-9]{8})\b/i;

export function newStartCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return `FX-${s}`;
}

export function parseStartCode(text: string): string | null {
  const m = CODE_RE.exec(text);
  return m ? `FX-${m[1]!.toUpperCase()}` : null;
}

/** The support link customers open: a chat with Fixloop's number, the code already typed. */
export function supportLink(displayNumber: string, code: string, workspaceName: string): string {
  const digits = displayNumber.replace(/\D/g, "");
  return `https://wa.me/${digits}?text=${encodeURIComponent(`Hi ${workspaceName}, I need help. (${code})`)}`;
}

/** The number's display form, asked from Meta once an hour. Null when WhatsApp isn't set up or Meta can't be reached. */
let numberCache: { token: string; at: number; value: string | null } | null = null;
export async function sharedNumber(whatsapp: WhatsAppApi, config: Config): Promise<string | null> {
  if (!whatsappEnabled(config)) return null;
  if (numberCache && numberCache.token === config.WHATSAPP_ACCESS_TOKEN && Date.now() - numberCache.at < (numberCache.value ? 3_600_000 : 30_000)) return numberCache.value;
  try {
    const info = await whatsapp.phoneInfo(config.WHATSAPP_ACCESS_TOKEN, config.WHATSAPP_PHONE_NUMBER_ID);
    numberCache = { token: config.WHATSAPP_ACCESS_TOKEN, at: Date.now(), value: info.displayPhoneNumber };
    return info.displayPhoneNumber;
  } catch (err) {
    logger.warn({ err: { message: (err as Error).message } }, "whatsapp number lookup failed");
    // Shops' pages ask for this link too: don't ask Meta again on every page view while it fails.
    numberCache = { token: config.WHATSAPP_ACCESS_TOKEN, at: Date.now(), value: null };
    return null;
  }
}

// ---- Webhook payload (only what we use; Meta adds fields over time) ----

const media = z.object({ id: z.string(), caption: z.string().optional() }).passthrough();
const waMessage = z
  .object({
    from: z.string().regex(/^\d{5,20}$/),
    id: z.string().min(1).max(200),
    timestamp: z.string().regex(/^\d+$/),
    type: z.string(),
    text: z.object({ body: z.string() }).optional(),
    image: media.optional(),
    document: media.extend({ filename: z.string().optional() }).optional(),
    audio: media.optional(),
    video: media.optional(),
    sticker: media.optional(),
    button: z.object({ text: z.string() }).passthrough().optional(),
    interactive: z
      .object({ button_reply: z.object({ title: z.string() }).optional(), list_reply: z.object({ title: z.string() }).optional() })
      .passthrough()
      .optional(),
    location: z.object({ latitude: z.number(), longitude: z.number(), name: z.string().optional(), address: z.string().optional() }).passthrough().optional(),
    context: z.object({ id: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();
type WaMessage = z.infer<typeof waMessage>;

export const webhookPayload = z
  .object({
    object: z.string(),
    entry: z
      .array(
        z
          .object({
            changes: z.array(
              z
                .object({
                  field: z.string(),
                  value: z
                    .object({
                      metadata: z.object({ phone_number_id: z.string() }).passthrough().optional(),
                      contacts: z.array(z.object({ wa_id: z.string(), profile: z.object({ name: z.string().optional() }).passthrough().optional() }).passthrough()).optional(),
                      messages: z.array(z.unknown()).optional(),
                    })
                    .passthrough(),
                })
                .passthrough(),
            ),
          })
          .passthrough(),
      )
      .max(50),
  })
  .passthrough();

/** Text and attachments of a message; null for what isn't a customer message (reactions, system notices). */
export function messageContent(m: WaMessage): { text: string; attachments: Array<{ type: string; fileId: string }> } | null {
  const one = (type: string, x?: { id: string; caption?: string }) => (x ? { text: (x.caption ?? "").trim(), attachments: [{ type, fileId: x.id }] } : null);
  switch (m.type) {
    case "text":
      return m.text ? { text: m.text.body.trim(), attachments: [] } : null;
    case "image":
      return one("photo", m.image);
    case "document":
      return one("document", m.document);
    case "audio":
      return one("voice", m.audio);
    case "video":
      return one("video", m.video);
    case "sticker":
      return one("sticker", m.sticker);
    case "button":
      return m.button ? { text: m.button.text.trim(), attachments: [] } : null;
    case "interactive": {
      const t = m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title;
      return t ? { text: t.trim(), attachments: [] } : null;
    }
    case "location":
      return m.location
        ? { text: [m.location.name, m.location.address, `(${m.location.latitude}, ${m.location.longitude})`].filter(Boolean).join(" "), attachments: [] }
        : null;
    default:
      return null;
  }
}

export type WhatsAppResult = { status: "started" | "unrouted" | "ignored"; reason?: string } | IngestResult;

type Deps = Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config" | "onInboundMessage">;

/** Handles one verified webhook delivery. Messages for other phone numbers are ignored. */
export async function handleWhatsAppWebhook(deps: Deps, body: unknown): Promise<WhatsAppResult[]> {
  const parsed = webhookPayload.safeParse(body);
  if (!parsed.success || parsed.data.object !== "whatsapp_business_account") return [{ status: "ignored", reason: "not_whatsapp" }];
  const out: WhatsAppResult[] = [];
  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      const v = change.value;
      if (change.field !== "messages" || !v.messages?.length) continue;
      if (v.metadata?.phone_number_id !== deps.config.WHATSAPP_PHONE_NUMBER_ID) {
        out.push({ status: "ignored", reason: "other_number" });
        continue;
      }
      const names = new Map((v.contacts ?? []).map((c) => [c.wa_id, c.profile?.name?.slice(0, 200) ?? null]));
      for (const raw of v.messages.slice(0, 50)) {
        const m = waMessage.safeParse(raw);
        if (!m.success) {
          out.push({ status: "ignored", reason: "bad_message" });
          continue;
        }
        out.push(await handleMessage(deps, m.data, names.get(m.data.from) ?? null));
      }
    }
  }
  return out;
}

async function handleMessage(deps: Deps, m: WaMessage, name: string | null): Promise<WhatsAppResult> {
  const { db, config } = deps;
  const content = messageContent(m);
  if (!content) return { status: "ignored", reason: `type_${m.type.slice(0, 20)}` };
  const say = (text: string) =>
    deps.whatsapp
      .sendText(config.WHATSAPP_ACCESS_TOKEN, config.WHATSAPP_PHONE_NUMBER_ID, { to: m.from, text })
      .catch((err: Error) => logger.warn({ err: { message: err.message } }, "whatsapp reply failed"));

  // A support link: the person picks (or switches) the workspace they talk to.
  const code = parseStartCode(content.text);
  if (code) {
    const integration = await db.whatsAppIntegration.findFirst({ where: { startCode: code, status: "active" }, include: { workspace: { select: { name: true } } } });
    if (!integration) {
      await say("That support link isn't valid any more. Ask the company you want to reach for their current link.");
      return { status: "ignored", reason: "unknown_start_code" };
    }
    await db.whatsAppRoute.upsert({
      where: { waId: m.from },
      create: { waId: m.from, integrationId: integration.id, workspaceId: integration.workspaceId },
      update: { integrationId: integration.id, workspaceId: integration.workspaceId },
    });
    // Anything typed besides the link's own text is the first message.
    const rest = content.text.replace(CODE_RE, "").replace(/^\s*hi\b.*?\bI need help\.?\s*\(?\s*\)?\s*$/i, "").trim();
    if (!rest && !content.attachments.length) {
      if (!integration.listenOnly || config.WHATSAPP_LISTEN_ONLY_ACK) await say(`Hi! You're now talking to ${integration.workspace.name}. Tell us what's going on and we'll get back to you here.`);
      return { status: "started" };
    }
    return ingest(deps, integration, m, name, { ...content, text: rest });
  }

  const route = await db.whatsAppRoute.findUnique({ where: { waId: m.from }, include: { integration: true } });
  if (!route || route.integration.status !== "active") {
    await say("Hi! To reach a support team, open the WhatsApp support link the company gave you.");
    return { status: "unrouted" };
  }
  return ingest(deps, route.integration, m, name, content);
}

async function ingest(
  deps: Deps,
  integration: WhatsAppIntegration,
  m: WaMessage,
  name: string | null,
  content: { text: string; attachments: Array<{ type: string; fileId: string }> },
): Promise<IngestResult> {
  const result = await ingestInbound(deps.db, {
    workspaceId: integration.workspaceId,
    channel: { kind: "whatsapp", whatsappIntegrationId: integration.id },
    delivery: { source: "whatsapp", id: m.id },
    chatId: m.from,
    isGroup: false,
    title: null,
    senderRef: m.from,
    senderName: name,
    replyToExternalId: m.context?.id ?? null,
    externalMessageId: m.id,
    text: content.text.slice(0, MAX_MESSAGE_CHARS),
    attachments: content.attachments,
    sentAt: new Date(Number(m.timestamp) * 1000),
    addressesBot: false,
    idempotencyKey: `wa:${m.id}`,
  });
  if (result.status === "stored") logger.info({ issueId: result.issueId, created: result.issueCreated }, "whatsapp message stored");
  await afterIngest(deps, result);
  return result;
}

/** Turns WhatsApp on for a workspace (or back on), with a new support link code if it had none. */
export async function enableWhatsApp(db: AppDeps["db"], workspaceId: string, userId: string): Promise<WhatsAppIntegration> {
  const existing = await db.whatsAppIntegration.findUnique({ where: { workspaceId } });
  const row = existing
    ? await db.whatsAppIntegration.update({ where: { id: existing.id }, data: { status: "active" } })
    : await db.whatsAppIntegration.create({ data: { workspaceId, startCode: newStartCode() } });
  await audit(db, { workspaceId, actorType: "user", actorId: userId, action: "whatsapp.connected", targetType: "whatsapp", targetId: row.id });
  return row;
}
