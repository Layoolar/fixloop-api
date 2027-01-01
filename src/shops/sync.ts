import type { ShopConnection } from "@prisma/client";
import { z } from "zod";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";

// Products and pages from the shop, kept as Knowledge articles (WooCommerce-Plan §4.3). The plugin
// sends changes as they happen, and now and then everything: whatever a full sync didn't mention is
// gone from the shop, so it's deleted here too.

export const SHOP_SOURCE = "shop";
export const SHOP_LIMITS_ITEMS = { products: 2000, pages: 50 };
/** A full sync with no news for this long has stopped (the shop's background jobs may be off). */
const STALLED_MS = 30 * 60_000;
/** Servers' clocks may differ a little; never delete an item written just around the start of a sync. */
const CLOCK_MARGIN_MS = 5_000;

/** Cuts without leaving half an emoji, which the database refuses. */
const cut = (s: string, n: number) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");

const id = z.number().int().positive();
const link = z.string().max(3000);
// Limits are about twice what the plugin cuts to: PHP counts an emoji as one character, we count two.
const title = z.string().trim().min(1).max(700);
const product = z.object({
  type: z.literal("product"),
  id,
  title,
  url: link,
  price: z.string().max(200).default(""),
  stock: z.string().max(100).default(""),
  categories: z.array(z.string().max(300)).max(20).default([]),
  details: z.array(z.string().max(700)).max(20).default([]),
  description: z.string().max(5000).default(""),
});
const page = z.object({ type: z.literal("page"), id, title, url: link, text: z.string().max(40_000).transform((t) => cut(t, 20_000)) });

export const syncBody = z
  .object({
    /** Set for a full sync; the same value in every part of it. */
    sync_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
    start: z.boolean().default(false),
    done: z.boolean().default(false),
    items: z.array(z.discriminatedUnion("type", [product, page])).max(100).default([]),
    removed: z.array(z.object({ type: z.enum(["product", "page"]), id })).max(100).default([]),
  })
  .strict();
type SyncBody = z.infer<typeof syncBody>;
type Item = SyncBody["items"][number];

const refOf = (i: { type: string; id: number }) => `${i.type}:${i.id}`;

/** Links must be on the shop itself; anything else is left out. */
function ownLink(shop: Pick<ShopConnection, "siteUrl">, url: string): string | null {
  try {
    const u = new URL(url);
    const bare = (h: string) => h.replace(/^www\./, "");
    return u.protocol === "https:" && bare(u.hostname) === bare(new URL(shop.siteUrl).hostname) ? u.href : null;
  } catch {
    return null;
  }
}

export function articleBody(shop: Pick<ShopConnection, "siteUrl">, item: Item): string {
  const url = ownLink(shop, item.url);
  if (item.type === "page") return [item.text.trim(), url ? `Link: ${url}` : ""].filter(Boolean).join("\n\n");
  return [
    item.price && `Price: ${item.price}`,
    item.stock && `Stock: ${item.stock}`,
    item.categories.length ? `Categories: ${item.categories.join(", ")}` : "",
    ...item.details,
    url && `Link: ${url}`,
    item.description.trim() && `\n${item.description.trim()}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const count = (db: Pick<Db, "knowledgeArticle">, workspaceId: string, type: "product" | "page") =>
  db.knowledgeArticle.count({ where: { workspaceId, source: SHOP_SOURCE, sourceRef: { startsWith: `${type}:` } } });

export async function applySync(db: Db, shop: ShopConnection, body: SyncBody): Promise<{ products: number; pages: number; skipped: number }> {
  const { workspaceId } = shop;
  const out = await db.$transaction(
    async (tx) => {
      // One at a time per shop, so a full sync and a single change can't store an item twice.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`shop-sync:${shop.id}`}))`;
      const now = new Date();
      if (body.sync_id && body.start) await tx.shopConnection.update({ where: { id: shop.id }, data: { syncId: body.sync_id, syncStartedAt: now, syncSeenAt: now } });

      // The last copy of an item wins if it's sent twice.
      const items = [...new Map(body.items.map((i) => [refOf(i), i])).values()];
      const refs = [...items.map(refOf), ...body.removed.map(refOf)];
      if (refs.length) await tx.knowledgeArticle.deleteMany({ where: { workspaceId, source: SHOP_SOURCE, sourceRef: { in: refs } } });
      const room = { product: SHOP_LIMITS_ITEMS.products - (await count(tx, workspaceId, "product")), page: SHOP_LIMITS_ITEMS.pages - (await count(tx, workspaceId, "page")) };
      const keep = items.filter((i) => room[i.type]-- > 0);
      if (keep.length) {
        await tx.knowledgeArticle.createMany({
          data: keep.map((i) => ({ workspaceId, title: cut(i.title, 200), body: articleBody(shop, i) || i.title, source: SHOP_SOURCE, sourceRef: refOf(i), tags: [i.type] })),
        });
      }

      const row = await tx.shopConnection.findUniqueOrThrow({ where: { id: shop.id } });
      const current = !!body.sync_id && row.syncId === body.sync_id;
      if (current && body.done && row.syncStartedAt) {
        // Everything still in the shop was written again since the start.
        await tx.knowledgeArticle.deleteMany({ where: { workspaceId, source: SHOP_SOURCE, updatedAt: { lt: new Date(row.syncStartedAt.getTime() - CLOCK_MARGIN_MS) } } });
      }
      const [products, pages] = [await count(tx, workspaceId, "product"), await count(tx, workspaceId, "page")];
      await tx.shopConnection.update({
        where: { id: shop.id },
        data: { productCount: products, pageCount: pages, ...(current ? (body.done ? { syncId: null, syncedAt: now } : { syncSeenAt: now }) : {}) },
      });
      return { products, pages, skipped: items.length - keep.length, finished: current && body.done };
    },
    { timeout: 20_000 },
  );
  if (out.finished) await audit(db, { workspaceId, actorType: "system", action: "shop.synced", targetType: "shop", targetId: shop.id, metadata: { products: out.products, pages: out.pages } });
  return { products: out.products, pages: out.pages, skipped: out.skipped };
}

export const deleteShopArticles = (db: Pick<Db, "knowledgeArticle">, workspaceId: string) => db.knowledgeArticle.deleteMany({ where: { workspaceId, source: SHOP_SOURCE } });

export function syncView(s: ShopConnection, now = Date.now()) {
  const state = s.syncId ? (now - (s.syncSeenAt?.getTime() ?? 0) > STALLED_MS ? "stalled" : "syncing") : s.syncedAt ? "done" : "none";
  return { state, products: s.productCount, pages: s.pageCount, at: s.syncedAt };
}
