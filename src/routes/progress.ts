import { Router } from "express";
import type { AppDeps } from "../deps.js";
import { sha256 } from "../lib/crypto.js";
import { notFound } from "../lib/errors.js";
import { setupStatus } from "../setup/status.js";

// Read-only setup progress behind a shareable link (Easy-Setup-Plan §5 "Progress you can share").
// Shows only step names, states and the plain one-line status: no fixes, secrets names or ids.
export function progressRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;

  r.get("/:token", async (req, res) => {
    const token = String(req.params.token);
    if (!token.startsWith("flprog_") || token.length > 100) throw notFound("This progress link is invalid or was turned off");
    const w = await db.workspace.findUnique({ where: { progressTokenHash: sha256(token) }, select: { id: true, name: true } });
    if (!w) throw notFound("This progress link is invalid or was turned off");
    const s = await setupStatus(db, w.id);
    res.set("cache-control", "no-store");
    res.json({
      company: w.name,
      live: s.live,
      complete: s.complete,
      // A finished shop never needed the app steps, so they aren't shown as open.
      steps: s.steps.filter((st) => !s.complete || st.state === "done").map((st) => ({ key: st.key, level: st.level, state: st.state, detail: st.detail })),
    });
  });

  return r;
}
