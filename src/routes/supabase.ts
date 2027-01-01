import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth/middleware.js";
import { can, requireCan } from "../auth/roles.js";
import { supabaseEnabled } from "../config.js";
import type { AppDeps } from "../deps.js";
import { encrypt, signState, verifyState } from "../lib/crypto.js";
import { HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { connectSupabaseProject, listSupabaseProjects, SESSION_MS, supabaseApi, supabaseAuthorizeUrl, supabaseRedirectUri } from "../setup/supabase.js";

/** "Connect Supabase" (database without SQL). */
export function supabaseRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, config } = deps;

  // Supabase sends the browser back here. The signed state says who started it and for which repo.
  r.get("/callback", async (req, res) => {
    const back = (params: Record<string, string>) => res.redirect(`${config.PUBLIC_APP_URL}/setup/deeper?${new URLSearchParams(params).toString()}`);
    const q = z.object({ code: z.string().min(1).max(1000).optional(), state: z.string().min(1).max(1000).optional(), error: z.string().max(200).optional() }).safeParse(req.query);
    if (!q.success || !q.data.state) return back({ supabase: "error", reason: "bad_request" });
    if (q.data.error) return back({ supabase: "error", reason: q.data.error === "access_denied" ? "cancelled" : "supabase_error" });
    const state = verifyState<{ w: string; u: string; k: string; r: string }>(q.data.state);
    if (!state || state.k !== "supabase" || !q.data.code || !supabaseEnabled(config)) return back({ supabase: "error", reason: "state_invalid" });
    const member = await db.membership.findFirst({ where: { workspaceId: state.w, userId: state.u } });
    if (!member || !can(member.role, "repos")) return back({ supabase: "error", reason: "not_allowed" });
    try {
      const got = await supabaseApi(deps).exchangeCode({ clientId: config.SUPABASE_OAUTH_CLIENT_ID, clientSecret: config.SUPABASE_OAUTH_CLIENT_SECRET, code: q.data.code, redirectUri: supabaseRedirectUri(config) });
      const s = await db.setupOAuthSession.create({
        data: { workspaceId: state.w, userId: state.u, provider: "supabase", repositoryId: state.r, accessTokenEnc: encrypt(got.accessToken), expiresAt: new Date(Date.now() + Math.min(SESSION_MS, got.expiresIn * 1000)) },
      });
      return back({ supabase: s.id });
    } catch (err) {
      logger.warn({ err: { message: (err as Error).message } }, "supabase oauth failed");
      return back({ supabase: "error", reason: "supabase_error" });
    }
  });

  r.use(requireAuth(db));

  r.post("/start", async (req, res) => {
    const a = requireCan(req, "repos");
    if (!supabaseEnabled(config)) throw new HttpError(409, "supabase_unavailable", "Connect Supabase isn't set up on this server. Paste the address once instead.");
    const body = z.object({ repositoryId: z.string().min(1).max(64) }).strict().parse(req.body);
    const repo = await db.repository.findFirst({ where: { id: body.repositoryId, workspaceId: a.workspaceId, enabled: true } });
    if (!repo) throw notFound();
    res.json({ url: supabaseAuthorizeUrl(config, signState({ w: a.workspaceId, u: a.userId, k: "supabase", r: repo.id }, 600)) });
  });

  r.get("/sessions/:id/projects", async (req, res) => {
    const a = requireCan(req, "repos");
    res.json(await listSupabaseProjects(deps, String(req.params.id), a));
  });

  r.post("/sessions/:id/connect", async (req, res) => {
    const a = requireCan(req, "repos");
    const body = z.object({ ref: z.string().regex(/^[a-z0-9]{10,40}$/) }).strict().parse(req.body);
    res.json(await connectSupabaseProject(deps, String(req.params.id), a, body.ref));
  });

  return r;
}
