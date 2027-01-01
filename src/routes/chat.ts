import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { chatConfig, chatMessageBody, chatMessages, chatScript, chatShop, isVisitor, originAllowed, receiveChatMessage } from "../chat/service.js";
import type { AppDeps } from "../deps.js";
import { sha256 } from "../lib/crypto.js";
import { HttpError, notFound } from "../lib/errors.js";
import type { RateLimiter } from "../lib/rate-limit.js";

const MIN = 60_000;

/** The chat script, loaded by the shop's pages. */
export function chatScriptRoute(_req: Request, res: Response) {
  res.set({ "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "cross-origin" }).send(chatScript);
}

/**
 * Public calls from the chat box on a shop's pages. No cookies and no sign-in: the page's origin
 * must be the shop's, and the visitor's random value is the key to their own chat.
 */
export function chatRoutes(deps: AppDeps, limiter: RateLimiter): Router {
  const r = Router({ mergeParams: true });
  const { db } = deps;

  const limit = (res: Response, rules: Array<[string, number, number]>) => {
    if (!deps.config.RATE_LIMIT_ENABLED) return;
    for (const [key, max, windowMs] of rules) {
      const wait = limiter.hit(`chat-${key}`, max, windowMs);
      if (wait) {
        res.setHeader("Retry-After", String(wait));
        throw new HttpError(429, "rate_limited", `Too many messages. Try again in ${wait} seconds.`);
      }
    }
  };

  r.use("/:key", async (req, res, next) => {
    res.set({ Vary: "Origin", "Cache-Control": "no-store" });
    const shop = await chatShop(db, req.params.key);
    if (!shop) throw notFound("No chat here");
    const origin = req.get("origin");
    if (!originAllowed(shop, origin)) throw new HttpError(403, "wrong_site", "This chat belongs to another website");
    res.set("Access-Control-Allow-Origin", origin);
    if (req.method === "OPTIONS") {
      res.set({ "Access-Control-Allow-Methods": "GET, POST", "Access-Control-Allow-Headers": "Content-Type, X-Chattaloop-Visitor", "Access-Control-Max-Age": "86400" });
      res.status(204).end();
      return;
    }
    res.locals.shop = shop;
    next();
  });

  const shopOf = (res: Response) => res.locals.shop as NonNullable<Awaited<ReturnType<typeof chatShop>>>;
  const visitorOf = (req: Request) => {
    const v = req.get("x-chattaloop-visitor");
    if (!isVisitor(v)) throw new HttpError(401, "no_visitor", "Unknown visitor");
    return v;
  };

  r.get("/:key/config", async (_req, res) => {
    res.set("Cache-Control", "public, max-age=60").json(await chatConfig(deps, shopOf(res)));
  });

  r.get("/:key/messages", async (req, res) => {
    const visitor = visitorOf(req);
    limit(res, [[`read:${sha256(visitor)}`, 60, MIN]]);
    const last = z.string().max(64).optional().parse(req.query.last);
    res.json({ messages: await chatMessages(db, shopOf(res), visitor, last) });
  });

  r.post("/:key/messages", async (req, res) => {
    const shop = shopOf(res);
    const visitor = visitorOf(req);
    if (!shop.chatEnabled) throw new HttpError(409, "chat_off", "This chat is turned off");
    const body = chatMessageBody.parse(req.body);
    // Each message costs a model call. Many people can share one address (mobile networks), so that limit is wide.
    limit(res, [
      [`visitor:${sha256(visitor)}`, 10, MIN],
      [`ip:${shop.id}:${req.ip ?? "unknown"}`, 60, 60 * MIN],
      [`shop:${shop.id}`, 600, 60 * MIN],
    ]);
    await receiveChatMessage(deps, shop, visitor, body);
    res.status(201).json({ messages: await chatMessages(db, shop, visitor) });
  });

  return r;
}
