import fs from "node:fs";
import type { ShopConnection } from "@prisma/client";
import { z } from "zod";
import { ingestInbound } from "../channels/ingest.js";
import type { AppDeps } from "../deps.js";
import { startLink } from "../integrations/telegram/shared.js";
import { afterIngest } from "../integrations/telegram/team.js";
import { sharedNumber, supportLink } from "../integrations/whatsapp/service.js";
import { DEFAULT_CHAT_COLOR, DEFAULT_GREETING } from "./defaults.js";
import { sha256 } from "../lib/crypto.js";
import { HttpError } from "../lib/errors.js";

// The chat box on a shop's website (WooCommerce-Plan §4.6): a channel next to Telegram and WhatsApp.
// A visitor is a random value kept in their browser; we only store its hash, and it's the only way
// to read that chat. The chat key in the page is public: it just says which shop.

export const CHAT_MESSAGES = 50;

/** The script shops load. Kept as a file so that what runs in a shop can be read as it is. */
export const chatScript = fs.readFileSync(new URL("../../assets/chat.js", import.meta.url), "utf8");

/** Half an emoji and NUL can't be stored; a page can send them. */
const storable = (s: string) => s.replace(/\p{Surrogate}|\0/gu, "").trim();

export const chatMessageBody = z
  .object({
    /** Made by the browser, so a message sent twice is stored once. */
    id: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    text: z.string().max(2000).transform(storable).pipe(z.string().min(1)),
  })
  .strict();

export const chatSettingsBody = z
  .object({
    enabled: z.boolean(),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    greeting: z.string().trim().max(300).transform((g) => storable(g) || null).nullable(),
    links: z.boolean(),
  })
  .partial()
  .strict();

/** A shop's own pages, with or without "www.". */
export function originAllowed(shop: Pick<ShopConnection, "siteUrl">, origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const bare = (u: URL) => u.host.replace(/^www\./, "");
    const from = new URL(origin);
    return from.protocol === "https:" && from.origin === origin && bare(from) === bare(new URL(shop.siteUrl));
  } catch {
    return false;
  }
}

/** The shop with this public key, if its chat box is on. */
export async function chatShop(db: AppDeps["db"], key: string): Promise<ShopConnection | null> {
  if (!/^[A-Za-z0-9-]{10,64}$/.test(key)) return null;
  const shop = await db.shopConnection.findUnique({ where: { chatKey: key } });
  return shop && shop.status !== "removed" ? shop : null;
}

/** WhatsApp and Telegram buttons: the support links this workspace already has. */
async function chatLinks(deps: AppDeps, workspaceId: string, name: string) {
  const [wa, tg] = await Promise.all([
    deps.db.whatsAppIntegration.findFirst({ where: { workspaceId, status: "active" } }),
    deps.db.telegramIntegration.findFirst({ where: { workspaceId, status: "active", kind: "shared", startCode: { not: null } } }),
  ]);
  const number = wa ? await sharedNumber(deps.whatsapp, deps.config) : null;
  return [
    ...(wa && number ? [{ channel: "WhatsApp", url: supportLink(number, wa.startCode, name) }] : []),
    ...(tg?.startCode ? [{ channel: "Telegram", url: startLink(tg.botUsername, tg.startCode) }] : []),
  ];
}

export async function chatConfig(deps: AppDeps, shop: ShopConnection) {
  if (!shop.chatEnabled) return { on: false };
  const ws = await deps.db.workspace.findUniqueOrThrow({ where: { id: shop.workspaceId }, select: { name: true } });
  return {
    on: true,
    name: shop.name ?? ws.name,
    color: shop.chatColor ?? DEFAULT_CHAT_COLOR,
    greeting: shop.chatGreeting ?? DEFAULT_GREETING,
    links: shop.chatLinks ? await chatLinks(deps, shop.workspaceId, ws.name) : [],
  };
}

const VISITOR = /^[A-Za-z0-9_-]{43}$/;
export const isVisitor = (v: string | undefined): v is string => !!v && VISITOR.test(v);

/** The newest messages of this visitor's own chat; null when nothing is newer than `last`. */
export async function chatMessages(db: AppDeps["db"], shop: ShopConnection, visitor: string, last?: string) {
  const conversation = await db.conversation.findUnique({ where: { shopId_externalChatId: { shopId: shop.id, externalChatId: sha256(visitor) } }, select: { id: true } });
  if (!conversation) return [];
  const rows = await db.message.findMany({
    where: { conversationId: conversation.id },
    orderBy: [{ sentAt: "desc" }, { createdAt: "desc" }],
    take: CHAT_MESSAGES,
    select: { id: true, direction: true, text: true, sentAt: true },
  });
  if (last && rows[0]?.id === last) return null;
  return rows.reverse().map((m) => ({ id: m.id, from: m.direction === "inbound" ? ("you" as const) : ("shop" as const), text: m.text, at: m.sentAt }));
}

/** Stores a visitor's message; the acknowledgement, team alert and suggested answer follow in the background. */
export async function receiveChatMessage(deps: AppDeps, shop: ShopConnection, visitor: string, body: z.infer<typeof chatMessageBody>): Promise<void> {
  const who = sha256(visitor);
  const ref = `${shop.id}:${who}:${body.id}`;
  for (let tries = 0; ; tries++) {
    const result = await ingestInbound(deps.db, {
      workspaceId: shop.workspaceId,
      channel: { kind: "web", shopId: shop.id },
      delivery: { source: "web", id: ref },
      chatId: who,
      isGroup: false,
      title: null,
      senderRef: who,
      senderName: "Website visitor",
      replyToExternalId: null,
      externalMessageId: body.id,
      text: body.text,
      attachments: [],
      sentAt: new Date(),
      addressesBot: false,
      idempotencyKey: `web:${ref}`,
    });
    if (result.status === "stored") {
      deps.queue.push(`web-chat:${result.conversationId}`, () => afterIngest(deps, result));
      return;
    }
    // Two first messages at the same moment collide on the new chat, and the second looks like a
    // repeat. It's only a repeat if it is really there.
    if (await deps.db.message.count({ where: { idempotencyKey: `web:${ref}` } })) return;
    if (tries >= 2) throw new HttpError(503, "try_again", "Could not store the message. Try again.");
  }
}
