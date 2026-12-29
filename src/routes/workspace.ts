import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { randomToken, sha256 } from "../lib/crypto.js";
import { badRequest, notFound } from "../lib/errors.js";
import { auth, requireAuth, requireOwner } from "../auth/middleware.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { setupStatus } from "../setup/status.js";
import { deleteWorkspace } from "../workspace/delete.js";
import { ACTIVE_STATES } from "../tasks/service.js";
import { DEFAULT_ACK } from "../integrations/telegram/team.js";
import { DEFAULT_FIXED_NOTICE } from "../tasks/deploys.js";

const patchBody = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    autoInvestigate: z.boolean().optional(),
    clientScopeHint: z.string().trim().max(500).nullable().optional(),
    identityLookupHint: z.string().trim().max(500).nullable().optional(),
    ackEnabled: z.boolean().optional(),
    ackText: z.string().trim().max(500).nullable().optional(),
    deploySignal: z.enum(["merge", "deployment", "release"]).optional(),
    deployEnvironment: z.string().trim().min(1).max(100).optional(),
    fixedNoticeText: z.string().trim().max(1000).nullable().optional(),
    weeklySummary: z.boolean().optional(),
    slaMinutes: z.number().int().min(5).max(10_080).nullable().optional(),
    styleNotes: z.string().trim().max(1500).nullable().optional(),
  })
  .strict();

type WsRow = {
  id: string;
  name: string;
  autoInvestigate: boolean;
  clientScopeHint: string | null;
  identityLookupHint: string | null;
  ackEnabled: boolean;
  ackText: string | null;
  deploySignal: string;
  deployEnvironment: string;
  fixedNoticeText: string | null;
  weeklySummary: boolean;
  slaMinutes: number | null;
  styleNotes: string | null;
};
const wsView = (ws: WsRow) => ({
  id: ws.id,
  name: ws.name,
  autoInvestigate: ws.autoInvestigate,
  clientScopeHint: ws.clientScopeHint,
  identityLookupHint: ws.identityLookupHint,
  ackEnabled: ws.ackEnabled,
  ackText: ws.ackText,
  defaultAckText: DEFAULT_ACK,
  deploySignal: ws.deploySignal,
  deployEnvironment: ws.deployEnvironment,
  fixedNoticeText: ws.fixedNoticeText,
  defaultFixedNoticeText: DEFAULT_FIXED_NOTICE,
  weeklySummary: ws.weeklySummary,
  slaMinutes: ws.slaMinutes,
  styleNotes: ws.styleNotes,
});

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const INVITE_PREFIX = "flinv_";

export function workspaceRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, config } = deps;
  r.use(requireAuth(db));

  r.get("/", async (req, res) => {
    const a = auth(req);
    const ws = await db.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } });
    const members = await db.membership.findMany({
      where: { workspaceId: a.workspaceId },
      include: { user: { select: { id: true, email: true, name: true } } },
      orderBy: { createdAt: "asc" },
    });
    const linked = new Set((await db.telegramUserLink.findMany({ where: { workspaceId: a.workspaceId }, select: { userId: true } })).map((l) => l.userId));
    res.json({
      workspace: wsView(ws),
      members: members.map((m) => ({ ...m.user, role: m.role, telegramLinked: linked.has(m.user.id) })),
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
    res.json({ workspace: wsView(ws) });
  });

  // Deletes the workspace and all its data. The owner types the workspace name to confirm.
  r.delete("/", async (req, res) => {
    const a = requireOwner(req);
    const { confirmName } = z.object({ confirmName: z.string().max(100) }).strict().parse(req.body ?? {});
    const ws = await db.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } });
    if (confirmName.trim() !== ws.name) throw badRequest("Type the workspace name exactly to confirm", "confirm_mismatch");
    await deleteWorkspace(deps, ws.id);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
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

  // Overview page (Plan §14.3): what needs attention now.
  r.get("/overview", async (req, res) => {
    const a = auth(req);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const [byStatus, running, failed, prsOpen, activity, setup] = await Promise.all([
      db.issue.groupBy({ by: ["status"], where: { workspaceId: a.workspaceId }, _count: { _all: true } }),
      db.task.count({ where: { workspaceId: a.workspaceId, state: { in: ACTIVE_STATES } } }),
      db.task.count({ where: { workspaceId: a.workspaceId, state: { in: ["failed", "expired"] }, finishedAt: { gte: weekAgo } } }),
      db.task.count({ where: { workspaceId: a.workspaceId, type: "fix", prStatus: "open" } }),
      db.auditEvent.findMany({ where: { workspaceId: a.workspaceId }, orderBy: { createdAt: "desc" }, take: 15 }),
      setupStatus(db, a.workspaceId),
    ]);
    const issues: Record<string, number> = {};
    for (const g of byStatus) issues[g.status] = g._count._all;
    res.json({
      issues,
      jobs: { running, failedLast7Days: failed },
      prsOpen,
      setupComplete: setup.complete,
      activity: activity.map((e) => ({ action: e.action, actorType: e.actorType, targetType: e.targetType, targetId: e.targetId, createdAt: e.createdAt, metadata: e.metadata })),
    });
  });

  r.get("/setup", async (req, res) => {
    res.json(await setupStatus(db, auth(req).workspaceId));
  });

  // Members (Plan §14.8, simple): owners invite with a one-time link and can remove members.
  r.post("/invites", async (req, res) => {
    const a = requireOwner(req);
    const token = INVITE_PREFIX + randomToken(24);
    const invite = await db.workspaceInvite.create({
      data: { workspaceId: a.workspaceId, tokenHash: sha256(token), createdById: a.userId, expiresAt: new Date(Date.now() + INVITE_TTL_MS) },
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "invite.created", targetType: "invite", targetId: invite.id });
    // The token is shown once; only its hash is stored.
    res.status(201).json({ invite: { id: invite.id, expiresAt: invite.expiresAt }, url: `${config.PUBLIC_APP_URL}/signup?invite=${token}` });
  });

  r.get("/invites", async (req, res) => {
    const a = requireOwner(req);
    const invites = await db.workspaceInvite.findMany({
      where: { workspaceId: a.workspaceId, usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    res.json({ invites: invites.map((i) => ({ id: i.id, expiresAt: i.expiresAt, createdAt: i.createdAt })) });
  });

  r.delete("/invites/:id", async (req, res) => {
    const a = requireOwner(req);
    const { count } = await db.workspaceInvite.deleteMany({ where: { id: String(req.params.id), workspaceId: a.workspaceId, usedAt: null } });
    if (!count) throw notFound("Invite not found");
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "invite.revoked", targetType: "invite", targetId: String(req.params.id) });
    res.json({ ok: true });
  });

  r.delete("/members/:userId", async (req, res) => {
    const a = requireOwner(req);
    const userId = String(req.params.userId);
    if (userId === a.userId) throw badRequest("You can't remove yourself");
    const m = await db.membership.findFirst({ where: { userId, workspaceId: a.workspaceId } });
    if (!m) throw notFound("Member not found");
    if (m.role === "owner") throw badRequest("Owners can't be removed here");
    await db.$transaction([
      db.membership.delete({ where: { id: m.id } }),
      // Their sessions end now (a user belongs to one workspace in the MVP).
      db.session.deleteMany({ where: { userId } }),
    ]);
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "member.removed", targetType: "user", targetId: userId });
    res.json({ ok: true });
  });

  return r;
}
