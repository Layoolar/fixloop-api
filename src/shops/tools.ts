import type { Conversation, ShopConnection } from "@prisma/client";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { logger } from "../lib/logger.js";
import type { QuickTool, QuickToolResult } from "../replies/quick.js";
import { callShop } from "./service.js";

// Lookups Claude may ask for while writing a suggested answer (WooCommerce-Plan §4.4-4.5, §5). Claude
// only proposes a lookup; this code decides. An order number, email or phone must be in the customer's
// own messages, and the shop itself checks that the contact is the one on the order.

const MAX_LOOKUPS = 4;

const text = (max: number) => z.string().transform((s) => s.slice(0, max));
const orderAnswer = z.discriminatedUnion("found", [
  z.object({ found: z.literal(false) }),
  z.object({
    found: z.literal(true),
    // Fields not listed here are dropped, whatever the shop sends.
    order: z.object({
      number: text(60),
      status: text(100),
      ordered_on: text(20),
      paid_on: text(20),
      completed_on: text(20),
      items: z.array(z.object({ name: text(300), quantity: z.number() })).max(50),
      shipping_method: text(300),
      tracking: z.array(z.object({ number: text(150), carrier: text(150), link: text(1000) })).max(10),
      total: text(60),
    }),
  }),
]);
const stockAnswer = z.object({
  products: z
    .array(z.object({ name: text(400), price: text(200), stock: text(100), options: z.array(z.object({ name: text(300), stock: text(100) })).max(30), link: text(1000) }))
    .max(5),
});

const orderInput = z.object({ order_number: z.string().trim().min(1).max(40), email: z.string().trim().max(254).optional(), phone: z.string().trim().max(40).optional() });
const stockInput = z.object({ query: z.string().trim().min(1).max(100) });

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const digits = (s: string) => s.replace(/\D/g, "");

/** Whether the customer wrote this order number themselves, as a whole word. */
export function wroteNumber(said: string, number: string): boolean {
  const n = number.replace(/[\s#]+/g, "");
  return n !== "" && new RegExp(`(?<![\\p{L}\\d])${escape(n)}(?![\\p{L}\\d])`, "iu").test(said);
}

export function wroteEmail(said: string, email: string): boolean {
  return z.email().safeParse(email).success && new RegExp(`(?<![\\w.+%-])${escape(email)}(?![\\w-]|\\.\\w)`, "iu").test(said);
}

export function wrotePhone(said: string, phone: string): boolean {
  const want = digits(phone);
  return want.length >= 8 && [...said.matchAll(/\+?\d[\d ().-]{6,}\d/g)].some((m) => digits(m[0]).includes(want));
}

export interface ShopLookups {
  tools: QuickTool[];
  /** What was looked up, in words for the team. Never holds an email or phone. */
  notes: string[];
  /** Why orders can't be looked up in this chat, when that's a setting the team can change. */
  blocked: string | null;
  /** Counts for the audit log, without order numbers. */
  results: string[];
}

/**
 * The lookups for one conversation, or null without a working shop.
 * Orders are only looked up in private chats: in a group, others would read the answer.
 */
export function shopLookups(deps: Pick<AppDeps, "db" | "shopTransport">, shop: ShopConnection | null, conversation: Pick<Conversation, "source" | "chatType" | "endUserRef">, said: string, contactsHidden: boolean): ShopLookups | null {
  if (!shop || shop.status === "removed" || !shop.verifiedAt) return null;
  const notes: string[] = [];
  const results: string[] = [];
  let blocked: string | null = null;
  let left = MAX_LOOKUPS;
  const note = (n: string) => void (notes.includes(n) || notes.push(n));

  /** WhatsApp proves the sender's number, so it counts as the customer's phone. */
  const whatsapp = conversation.source === "whatsapp" && conversation.endUserRef && /^\d{8,15}$/.test(conversation.endUserRef) ? `+${conversation.endUserRef}` : null;

  const ask = async <T>(name: string, endpoint: "find-order" | "product-availability", payload: Record<string, unknown>, schema: z.ZodType<T>): Promise<{ data: T } | QuickToolResult> => {
    if (left-- <= 0) return { content: "No more lookups for this answer. Answer with what you have.", isError: true };
    const out = await callShop(deps, shop, endpoint, payload, schema);
    if (out.ok) return { data: out.data };
    results.push(`${name}:${out.reason}`);
    logger.info({ shopId: shop.id, endpoint, reason: out.reason }, "shop lookup failed");
    note(out.reason === "rate_limited" ? "The shop refused the lookup: too many tries." : `The lookup failed: ${out.message}.`);
    return { content: "The shop can't be asked right now. Don't guess: say the team is checking.", isError: true };
  };

  const tools: QuickTool[] = [
    {
      name: "product_availability",
      description:
        "Live price and stock of products in the shop. Use it when the customer asks whether something is available, in stock or what it costs now. Search with one to three words of the product's name, or its SKU. Returns up to 5 products, with the stock of each size or colour where the product has them.",
      input_schema: { type: "object", properties: { query: { type: "string", description: "Words of the product's name, for example: blue mug" } }, required: ["query"], additionalProperties: false },
      async run(raw) {
        const input = stockInput.safeParse(raw);
        if (!input.success) return { content: "query must be a few words.", isError: true };
        const out = await ask("stock", "product-availability", input.data, stockAnswer);
        if (!("data" in out)) return out;
        results.push(out.data.products.length ? "stock:found" : "stock:none");
        note("Checked live stock in the shop.");
        return { content: JSON.stringify(out.data.products.length ? out.data : { products: [], hint: "Nothing found. Fewer or other words may help." }) };
      },
    },
  ];

  if (conversation.chatType === "private" && (whatsapp || !contactsHidden)) {
    tools.push({
      name: "find_order",
      description: `Status, dates, items, shipping method and tracking of one of this customer's orders. Use it when the customer asks about an order and has written its number${
        whatsapp ? ". Their WhatsApp number is checked against the order automatically, so email and phone are optional: pass one only if they wrote it" : " and the email address or phone number they ordered with"
      }. Pass values exactly as the customer wrote them in this conversation; anything else is refused. The shop answers only when the contact matches the order; otherwise found is false, which can mean a wrong number or a different email or phone.`,
      input_schema: {
        type: "object",
        properties: {
          order_number: { type: "string", description: "The order number the customer wrote" },
          email: { type: "string", description: "The email address the customer wrote" },
          phone: { type: "string", description: "The phone number the customer wrote" },
        },
        required: ["order_number"],
        additionalProperties: false,
      },
      async run(raw) {
        const input = orderInput.safeParse(raw);
        if (!input.success || !wroteNumber(said, input.data.order_number)) return { content: "The customer hasn't written that order number. Ask them for it.", isError: true };
        const number = input.data.order_number.replace(/[\s#]+/g, "");
        const email = input.data.email && wroteEmail(said, input.data.email) ? input.data.email : undefined;
        const phone = input.data.phone && wrotePhone(said, input.data.phone) ? input.data.phone : whatsapp;
        if (!email && !phone) return { content: "The customer hasn't written the email address or phone number they ordered with. Ask them for it.", isError: true };
        const out = await ask("order", "find-order", { order_number: number, ...(email ? { email } : {}), ...(phone ? { phone } : {}) }, orderAnswer);
        if (!("data" in out)) return out;
        results.push(out.data.found ? "order:found" : "order:no_match");
        note(out.data.found ? `Looked up order #${number}: the customer's contact matches it.` : `Looked up order #${number}: no order with that number and the customer's contact.`);
        return { content: JSON.stringify(out.data) };
      },
    });
  } else if (conversation.chatType === "private") {
    blocked = "Orders can't be looked up here, because emails and phone numbers are hidden from messages (Settings).";
  }
  return { tools, notes, blocked, results };
}
