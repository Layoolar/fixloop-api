import type { Request } from "express";
import { Prisma, type ShopConnection } from "@prisma/client";
import { z } from "zod";
import type { Db } from "../db.js";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { decrypt, encrypt, randomToken, safeEqual, sha256 } from "../lib/crypto.js";
import { HttpError, unauthorized } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { DEFAULT_CHAT_COLOR, DEFAULT_GREETING } from "../chat/defaults.js";
import { HEADER, pingProof, signatureValid, signedHeaders } from "./signing.js";
import { deleteShopArticles, syncView } from "./sync.js";
import { createShopTransport, SHOP_API_PATH, ShopCallError } from "./transport.js";

// WooCommerce shops (WooCommerce-Plan §4.1-4.2): connect, signed calls both ways, disconnect.

export const CONNECT_CODE_TTL_MS = 10 * 60_000;
const CODE_PREFIX = "clsc_";
const NONCE_SOURCE = "shop-call";

type Deps = Pick<AppDeps, "db" | "shopTransport">;

// ---- Connect: approve in the app, then the plugin trades the code for the shop's secret ----

export async function createConnectCode(db: Db, who: { workspaceId: string; userId: string }, shop: { siteUrl: string; restUrl: string; challenge: string }): Promise<string> {
  const code = CODE_PREFIX + randomToken(32);
  await db.shopConnectCode.create({ data: { codeHash: sha256(code), ...who, ...shop, expiresAt: new Date(Date.now() + CONNECT_CODE_TTL_MS) } });
  return code;
}

/** Works once, within 10 minutes, and only for the plugin that started the connection (it knows the verifier). */
export async function exchangeConnectCode(deps: Deps, input: { code: string; verifier: string; siteUrl: string; pluginVersion: string | null }) {
  const { db } = deps;
  const gone = () => new HttpError(410, "connect_expired", "This connection expired or was already used. Click Connect again.");
  const row = await db.shopConnectCode.findUnique({ where: { codeHash: sha256(input.code) } });
  if (!row || row.usedAt || row.expiresAt <= new Date()) throw gone();
  if (!safeEqual(row.challenge, sha256(input.verifier)) || input.siteUrl.replace(/\/+$/, "") !== row.siteUrl) throw gone();
  const claimed = await db.shopConnectCode.updateMany({ where: { id: row.id, usedAt: null }, data: { usedAt: new Date() } });
  if (!claimed.count) throw gone();

  const previous = await db.shopConnection.findUnique({ where: { workspaceId: row.workspaceId } });
  if (previous && previous.siteUrl !== row.siteUrl) {
    await tellShopDisconnected(deps, previous);
    await deleteShopArticles(db, row.workspaceId);
  }
  const secret = randomToken(32);
  const data = {
    siteUrl: row.siteUrl,
    restUrl: row.restUrl,
    secretEnc: encrypt(secret),
    status: "active" as const,
    verifiedAt: null,
    lastOkAt: null,
    lastError: null,
    name: null,
    syncId: null,
    syncedAt: null,
    ...(previous?.siteUrl === row.siteUrl ? {} : { productCount: 0, pageCount: 0 }),
    pluginVersion: input.pluginVersion,
    connectedByUserId: row.userId,
  };
  const shop = await db.shopConnection.upsert({ where: { workspaceId: row.workspaceId }, create: { workspaceId: row.workspaceId, ...data }, update: data });
  await audit(db, { workspaceId: row.workspaceId, actorType: "user", actorId: row.userId, action: "shop.connected", targetType: "shop", targetId: shop.id, metadata: { site: row.siteUrl } });
  const ws = await db.workspace.findUniqueOrThrow({ where: { id: row.workspaceId }, select: { name: true } });
  return { shopId: shop.id, secret, workspace: ws.name, chatKey: shop.chatKey };
}

// ---- Calls from the plugin ----

/** The shop behind a signed plugin request. Unknown shop, bad signature, old or repeated call: 401. */
export async function verifyShopRequest(db: Db, req: Request): Promise<ShopConnection> {
  const id = req.get(HEADER.shop) ?? "";
  const nonce = req.get(HEADER.nonce) ?? "";
  const shop = /^[a-z0-9]{10,40}$/.test(id) ? await db.shopConnection.findUnique({ where: { id } }) : null;
  if (!shop || shop.status === "removed" || !shop.secretEnc) throw unauthorized("This shop isn't connected", "shop_not_connected");
  const ok = signatureValid(
    decrypt(shop.secretEnc),
    { direction: "shop-to-api", timestamp: req.get(HEADER.timestamp) ?? "", nonce, method: req.method, path: req.originalUrl.split("?")[0]!, body: req.rawBody ?? "" },
    req.get(HEADER.signature) ?? "",
  );
  if (!ok) throw unauthorized("Bad signature", "bad_signature");
  try {
    await db.webhookDelivery.create({ data: { source: NONCE_SOURCE, deliveryId: `${shop.id}:${nonce}` } });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw unauthorized("This call was already used", "replayed");
    throw err;
  }
  return shop;
}

/** One-time numbers only matter inside the signature's time window; called from the sweeper. */
export async function deleteOldShopNonces(db: Db, now = Date.now()): Promise<number> {
  const [nonces, codes] = await Promise.all([
    db.webhookDelivery.deleteMany({ where: { source: NONCE_SOURCE, receivedAt: { lt: new Date(now - 60 * 60_000) } } }),
    db.shopConnectCode.deleteMany({ where: { expiresAt: { lt: new Date(now - 24 * 60 * 60_000) } } }),
  ]);
  return nonces.count + codes.count;
}

// ---- Calls to the plugin ----

export type ShopEndpoint = "ping" | "disconnect" | "sync" | "find-order" | "product-availability";
export type ShopCall<T> = { ok: true; data: T } | { ok: false; reason: "unreachable" | "refused" | "rate_limited" | "bad_answer"; message: string };

/** One signed POST to the shop's plugin. Only ever the address saved when this workspace connected it. */
export async function callShop<T>(deps: Deps, shop: ShopConnection, endpoint: ShopEndpoint, payload: Record<string, unknown>, schema: z.ZodType<T>): Promise<ShopCall<T> & { nonce: string }> {
  const body = JSON.stringify(payload);
  const { nonce, headers } = signedHeaders(decrypt(shop.secretEnc), shop.id, { direction: "api-to-shop", method: "POST", path: `/${SHOP_API_PATH}${endpoint}`, body });
  try {
    const transport = deps.shopTransport ?? createShopTransport();
    const res = await transport.post(`${shop.restUrl}${SHOP_API_PATH}${endpoint}`, headers, body);
    if (res.status === 429) return { ok: false, reason: "rate_limited", message: "The shop is limiting lookups right now", nonce };
    if (res.status === 401 || res.status === 403) return { ok: false, reason: "refused", message: "The shop refused our call. A security plugin may be blocking it, or the plugin was reconnected elsewhere.", nonce };
    if (res.status === 404) return { ok: false, reason: "refused", message: "The plugin isn't active on the shop", nonce };
    if (res.status !== 200) return { ok: false, reason: "bad_answer", message: `The shop answered with an error (${res.status})`, nonce };
    const parsed = schema.safeParse(JSON.parse(res.body));
    return parsed.success ? { ok: true, data: parsed.data, nonce } : { ok: false, reason: "bad_answer", message: "The shop's answer wasn't what we expected", nonce };
  } catch (err) {
    if (err instanceof ShopCallError) return { ok: false, reason: "unreachable", message: err.message, nonce };
    return { ok: false, reason: "bad_answer", message: "The shop's answer wasn't what we expected", nonce };
  }
}

const pingAnswer = z.object({ proof: z.string().max(200), name: z.string().max(300).optional(), plugin_version: z.string().max(40).optional() });

/** Asks the shop to prove it holds the secret, and stores how it went. */
export async function checkShop(deps: Deps, shopId: string): Promise<ShopConnection | null> {
  const { db } = deps;
  const shop = await db.shopConnection.findUnique({ where: { id: shopId } });
  if (!shop || shop.status === "removed") return null;
  const out = await callShop(deps, shop, "ping", {}, pingAnswer);
  const now = new Date();
  const proven = out.ok && safeEqual(out.data.proof, pingProof(decrypt(shop.secretEnc), out.nonce));
  const data = proven
    ? { status: "active" as const, verifiedAt: shop.verifiedAt ?? now, lastOkAt: now, lastError: null, name: out.data.name?.trim().slice(0, 200) || shop.name, pluginVersion: out.data.plugin_version ?? shop.pluginVersion }
    : { status: "error" as const, lastError: out.ok ? "The shop answered, but not as the shop you connected" : out.message };
  // Only if it wasn't disconnected or reconnected meanwhile.
  await db.shopConnection.updateMany({ where: { id: shop.id, secretEnc: shop.secretEnc }, data });
  if (!proven) logger.info({ shopId, reason: out.ok ? "bad_proof" : out.reason }, "shop check failed");
  return db.shopConnection.findUnique({ where: { id: shopId } });
}

// ---- Disconnect ----

async function tellShopDisconnected(deps: Deps, shop: ShopConnection): Promise<void> {
  if (!shop.secretEnc || shop.status === "removed") return;
  const out = await callShop(deps, shop, "disconnect", {}, z.object({ ok: z.literal(true) }));
  if (!out.ok) logger.info({ shopId: shop.id, reason: out.reason }, "shop wasn't told about the disconnect");
}

/** Ends the connection on our side; `by` app also tells the plugin (best effort). */
export async function disconnectShop(deps: Deps, shop: ShopConnection, by: { kind: "user"; userId: string } | { kind: "shop" }): Promise<void> {
  if (by.kind === "user") await tellShopDisconnected(deps, shop);
  // What came from the shop goes with it.
  await deps.db.$transaction([
    deleteShopArticles(deps.db, shop.workspaceId),
    deps.db.shopConnection.update({ where: { id: shop.id }, data: { status: "removed", secretEnc: "", lastError: null, syncId: null, syncedAt: null, productCount: 0, pageCount: 0 } }),
  ]);
  await audit(deps.db, {
    workspaceId: shop.workspaceId,
    actorType: by.kind === "user" ? "user" : "system",
    actorId: by.kind === "user" ? by.userId : null,
    action: "shop.disconnected",
    targetType: "shop",
    targetId: shop.id,
    metadata: { site: shop.siteUrl, from: by.kind === "user" ? "app" : "shop" },
  });
}

export const serializeShop = (s: ShopConnection) => ({
  id: s.id,
  siteUrl: s.siteUrl,
  name: s.name,
  status: s.status,
  verified: !!s.verifiedAt,
  lastOkAt: s.lastOkAt,
  lastError: s.lastError,
  pluginVersion: s.pluginVersion,
  sync: syncView(s),
  chat: { enabled: s.chatEnabled, color: s.chatColor ?? DEFAULT_CHAT_COLOR, greeting: s.chatGreeting, defaultGreeting: DEFAULT_GREETING, links: s.chatLinks },
  createdAt: s.createdAt,
});
