import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { approveAndSend, discardDraft, editDraft, MAX_REPLY_CHARS, serializeDraft } from "../replies/service.js";

const patchBody = z.object({ body: z.string().trim().min(1).max(MAX_REPLY_CHARS) }).strict();

/** Edit, approve-and-send, discard (Plan §13). Any workspace member may approve. */
export function draftRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, telegram } = deps;
  r.use(requireAuth(db));

  r.patch("/:id", async (req, res) => {
    const a = auth(req);
    const body = patchBody.parse(req.body);
    res.json({ draft: serializeDraft(await editDraft(db, a.workspaceId, String(req.params.id), body.body, a.userId)) });
  });

  r.post("/:id/approve", async (req, res) => {
    const a = auth(req);
    const draft = await approveAndSend(db, telegram, a.workspaceId, String(req.params.id), a.userId);
    res.status(draft.status === "sent" ? 200 : 502).json({ draft: serializeDraft(draft) });
  });

  r.post("/:id/discard", async (req, res) => {
    const a = auth(req);
    res.json({ draft: serializeDraft(await discardDraft(db, a.workspaceId, String(req.params.id), a.userId)) });
  });

  return r;
}
