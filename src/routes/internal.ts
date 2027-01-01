import { Router } from "express";
import { auth, requireAuth } from "../auth/middleware.js";
import type { AppDeps } from "../deps.js";
import { forbidden } from "../lib/errors.js";
import { funnelReport } from "../setup/funnel.js";

/** Staff pages (STAFF_EMAILS). Aggregates only: no workspace names, people or messages. */
export function internalRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, config } = deps;
  r.use(requireAuth(db));
  r.use(async (req, _res, next) => {
    const user = await db.user.findUniqueOrThrow({ where: { id: auth(req).userId }, select: { email: true } });
    if (!config.STAFF_EMAILS.includes(user.email.toLowerCase())) throw forbidden("Staff only");
    next();
  });
  r.get("/funnel", async (req, res) => {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    res.json(await funnelReport(db, new Date(), days));
  });
  return r;
}
