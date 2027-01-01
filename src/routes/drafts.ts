import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { approveAndSend, discardDraft, editDraft, MAX_REPLY_CHARS, serializeDraft } from "../replies/service.js";
import { syncDraftCards } from "../integrations/telegram/team.js";
import { logger } from "../lib/logger.js";
import { PRODUCT } from "../product.js";

const patchBody = z.object({ body: z.string().trim().min(1).max(MAX_REPLY_CHARS) }).strict();

/** Edit, approve-and-send, discard (Plan §13). Any workspace member may approve. */
export function draftRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;
  r.use(requireAuth(db));

  // Keep the team group's card for this draft in step with what happened here.
  const sync = (draftId: string, done?: (name: string) => string, userId?: string) =>
    (async () => {
      const name = done && userId ? ((await db.user.findUnique({ where: { id: userId } }))?.name ?? "a teammate") : "";
      await syncDraftCards(deps, draftId, done ? done(name) : undefined);
    })().catch((err: Error) => logger.warn({ err: { message: err.message } }, "team card sync failed"));

  r.patch("/:id", async (req, res) => {
    const a = requireCan(req, "reply");
    const body = patchBody.parse(req.body);
    const draft = await editDraft(db, a.workspaceId, String(req.params.id), body.body, a.userId);
    await sync(draft.id);
    res.json({ draft: serializeDraft(draft) });
  });

  r.post("/:id/approve", async (req, res) => {
    const a = requireCan(req, "reply");
    const draft = await approveAndSend(deps, a.workspaceId, String(req.params.id), a.userId);
    if (draft.status === "sent") await sync(draft.id, (n) => `Sent by ${n} in ${PRODUCT.name}.`, a.userId);
    res.status(draft.status === "sent" ? 200 : 502).json({ draft: serializeDraft(draft) });
  });

  r.post("/:id/discard", async (req, res) => {
    const a = requireCan(req, "reply");
    const draft = await discardDraft(db, a.workspaceId, String(req.params.id), a.userId);
    await sync(draft.id, (n) => `Discarded by ${n} in ${PRODUCT.name}.`, a.userId);
    res.json({ draft: serializeDraft(draft) });
  });

  return r;
}
