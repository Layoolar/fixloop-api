import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { chatSettingsBody } from "../chat/service.js";
import { audit } from "../lib/audit.js";
import { badRequest, HttpError, notFound } from "../lib/errors.js";
import { applySync, syncBody, syncView } from "../shops/sync.js";
import { callShop, checkShop, createConnectCode, disconnectShop, exchangeConnectCode, serializeShop, verifyShopRequest } from "../shops/service.js";
import { checkShopUrls, ShopCallError } from "../shops/transport.js";

const address = z.string().trim().min(8).max(500);
const connectBody = z
  .object({
    siteUrl: address,
    restUrl: address,
    returnUrl: z.string().trim().min(8).max(1000),
    state: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
    challenge: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

function shopUrls(input: Parameters<typeof checkShopUrls>[0]) {
  try {
    return checkShopUrls(input);
  } catch (err) {
    if (err instanceof ShopCallError) throw badRequest(err.message, "bad_shop_url");
    throw err;
  }
}

/** The shop as seen in the app: approve a connection, its state, disconnect. */
export function shopRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;
  r.use(requireAuth(db));

  const current = (workspaceId: string) => db.shopConnection.findFirst({ where: { workspaceId, status: { not: "removed" } } });

  r.get("/", async (req, res) => {
    const shop = await current(auth(req).workspaceId);
    res.json({ shop: shop ? serializeShop(shop) : null });
  });

  // "Connect shop.example.com" approved: the browser goes back to the shop with a one-time code.
  r.post("/connect", async (req, res) => {
    const a = requireCan(req, "integrations");
    const body = connectBody.parse(req.body);
    const urls = shopUrls(body);
    const code = await createConnectCode(db, { workspaceId: a.workspaceId, userId: a.userId }, { siteUrl: urls.siteUrl, restUrl: urls.restUrl, challenge: body.challenge });
    const back = new URL(urls.returnUrl!);
    back.searchParams.set("chattaloop_code", code);
    back.searchParams.set("chattaloop_state", body.state);
    res.status(201).json({ redirectUrl: back.href });
  });

  r.post("/check", async (req, res) => {
    const a = requireCan(req, "integrations");
    const shop = await current(a.workspaceId);
    if (!shop) throw notFound("No shop is connected");
    const after = await checkShop(deps, shop.id);
    res.json({ shop: after ? serializeShop(after) : null });
  });

  // "Sync now": the plugin sends everything again in the background.
  r.post("/sync", async (req, res) => {
    const a = requireCan(req, "integrations");
    const shop = await current(a.workspaceId);
    if (!shop) throw notFound("No shop is connected");
    const out = await callShop(deps, shop, "sync", {}, z.object({ ok: z.literal(true) }));
    if (!out.ok) throw new HttpError(502, "shop_unreachable", out.message);
    res.status(202).json({ ok: true });
  });

  // The chat box on the shop's pages: on or off, colour, greeting, WhatsApp and Telegram buttons.
  r.patch("/chat", async (req, res) => {
    const a = requireCan(req, "integrations");
    const { enabled, color, greeting, links } = chatSettingsBody.parse(req.body);
    const shop = await current(a.workspaceId);
    if (!shop) throw notFound("No shop is connected");
    const after = await db.shopConnection.update({ where: { id: shop.id }, data: { chatEnabled: enabled, chatColor: color, chatGreeting: greeting, chatLinks: links } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "shop.chat_updated", targetType: "shop", targetId: shop.id, metadata: { enabled: after.chatEnabled } });
    res.json({ shop: serializeShop(after) });
  });

  r.delete("/", async (req, res) => {
    const a = requireCan(req, "integrations");
    const shop = await current(a.workspaceId);
    if (!shop) throw notFound("No shop is connected");
    await disconnectShop(deps, shop, { kind: "user", userId: a.userId });
    res.json({ ok: true });
  });

  return r;
}

const exchangeBody = z
  .object({ code: z.string().min(10).max(200), verifier: z.string().min(32).max(200), site_url: address, plugin_version: z.string().max(40).optional() })
  .strict();

/** Calls from the WordPress plugin. Everything except the code exchange must be signed. */
export function pluginRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;

  r.post("/exchange", async (req, res) => {
    const body = exchangeBody.parse(req.body);
    const out = await exchangeConnectCode(deps, { code: body.code, verifier: body.verifier, siteUrl: body.site_url, pluginVersion: body.plugin_version ?? null });
    res.json({ shop_id: out.shopId, secret: out.secret, workspace: out.workspace, chat_key: out.chatKey });
  });

  // The plugin saved the secret: call it back (after answering) to check the shop can be reached.
  r.post("/ready", async (req, res) => {
    const shop = await verifyShopRequest(db, req);
    deps.queue.push(`shop-check:${shop.id}`, () => checkShop(deps, shop.id));
    res.json({ ok: true });
  });

  // What the plugin's settings page shows.
  r.post("/status", async (req, res) => {
    const shop = await verifyShopRequest(db, req);
    const ws = await db.workspace.findUniqueOrThrow({ where: { id: shop.workspaceId }, select: { name: true } });
    res.json({ workspace: ws.name, reachable: shop.status === "active" && !!shop.verifiedAt, checked: !!shop.verifiedAt || !!shop.lastError, problem: shop.lastError, sync: syncView(shop), chat_key: shop.chatKey, chat_on: shop.chatEnabled });
  });

  // Products and pages, one part at a time.
  r.post("/sync", async (req, res) => {
    const shop = await verifyShopRequest(db, req);
    res.json(await applySync(db, shop, syncBody.parse(req.body)));
  });

  r.post("/disconnect", async (req, res) => {
    const shop = await verifyShopRequest(db, req);
    await disconnectShop(deps, shop, { kind: "shop" });
    res.json({ ok: true });
  });

  return r;
}
