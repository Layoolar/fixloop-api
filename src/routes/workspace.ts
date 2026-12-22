import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { auth, requireAuth, requireOwner } from "../auth/middleware.js";

const patchBody = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    autoInvestigate: z.boolean().optional(),
  })
  .strict();

export function workspaceRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;
  r.use(requireAuth(db));

  r.get("/", async (req, res) => {
    const a = auth(req);
    const ws = await db.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } });
    const members = await db.membership.findMany({
      where: { workspaceId: a.workspaceId },
      include: { user: { select: { id: true, email: true, name: true } } },
      orderBy: { createdAt: "asc" },
    });
    res.json({
      workspace: { id: ws.id, name: ws.name, autoInvestigate: ws.autoInvestigate },
      members: members.map((m) => ({ ...m.user, role: m.role })),
    });
  });

  r.patch("/", async (req, res) => {
    const a = requireOwner(req);
    const body = patchBody.parse(req.body);
    const ws = await db.workspace.update({ where: { id: a.workspaceId }, data: body });
    await audit(db, {
      workspaceId: a.workspaceId,
      actorType: "user",
      actorId: a.userId,
      action: "workspace.updated",
      metadata: { fields: Object.keys(body) },
    });
    res.json({ workspace: { id: ws.id, name: ws.name, autoInvestigate: ws.autoInvestigate } });
  });

  r.get("/activity", async (req, res) => {
    const a = auth(req);
    const limit = z.coerce.number().int().min(1).max(100).default(30).parse(req.query.limit);
    const events = await db.auditEvent.findMany({
      where: { workspaceId: a.workspaceId },
      orderBy: { createdAt: "desc" },
      take: limit,
    });
    res.json({ events });
  });

  return r;
}
