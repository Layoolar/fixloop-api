import { Router } from "express";
import { z } from "zod";
import type { Role } from "@prisma/client";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { randomToken, sha256 } from "../lib/crypto.js";
import { badRequest, forbidden, HttpError, notFound } from "../lib/errors.js";
import { auth, requireAuth, requireOwner } from "../auth/middleware.js";
import { ROLES, requireCan } from "../auth/roles.js";
import { auditExport } from "../workspace/audit-export.js";
import { SESSION_COOKIE } from "../auth/session.js";
import { setupStatus } from "../setup/status.js";
import { refreshWorkflows } from "../setup/auto.js";
import { deleteWorkspace } from "../workspace/delete.js";
import { ACTIVE_STATES } from "../tasks/service.js";
import { DEFAULT_ACK } from "../integrations/telegram/team.js";
import { DEFAULT_FIXED_NOTICE } from "../tasks/deploys.js";
import { PRODUCT } from "../product.js";
import { trialStatus, useTrial } from "../trial/claude.js";
import { recordSetupEvents } from "../setup/funnel.js";
import { createDemo, removeDemo } from "../setup/demo.js";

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
    retentionDays: z.number().int().min(7).max(3650).nullable().optional(),
    piiRedactCards: z.boolean().optional(),
    piiRedactContacts: z.boolean().optional(),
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
  retentionDays: number | null;
  piiRedactCards: boolean;
  piiRedactContacts: boolean;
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
  retentionDays: ws.retentionDays,
  piiRedactCards: ws.piiRedactCards,
  piiRedactContacts: ws.piiRedactContacts,
});

const roleBody = z.enum(ROLES as [Role, ...Role[]]);

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const INVITE_PREFIX = "flinv_";
export const PROGRESS_PREFIX = "flprog_";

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
    const a = requireCan(req, "settings");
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
    // The Setup page polls this, so the helper file is noticed without a "Check" button.
    await refreshWorkflows(deps, auth(req).workspaceId);
    const status = await setupStatus(db, auth(req).workspaceId);
    await recordSetupEvents(db, auth(req).workspaceId, status.steps).catch(() => undefined);
    res.json(status);
  });

  // Members (Plan §14.8, simple): owners invite with a one-time link and can remove members.
  r.post("/invites", async (req, res) => {
    const a = requireCan(req, "members");
    const { role } = z.object({ role: roleBody.default("agent") }).strict().parse(req.body ?? {});
    if (role === "owner" && a.role !== "owner") throw forbidden("Only an owner can invite another owner.");
    const token = INVITE_PREFIX + randomToken(24);
    const invite = await db.workspaceInvite.create({
      data: { workspaceId: a.workspaceId, tokenHash: sha256(token), createdById: a.userId, role, expiresAt: new Date(Date.now() + INVITE_TTL_MS) },
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "invite.created", targetType: "invite", targetId: invite.id, metadata: { role } });
    // The token is shown once; only its hash is stored.
    res.status(201).json({ invite: { id: invite.id, role: invite.role, expiresAt: invite.expiresAt }, url: `${config.PUBLIC_APP_URL}/signup?invite=${token}` });
  });

  // "Send to my developer" (Easy-Setup-Plan §3 Level 2): a one-time link that always gives the
  // Developer role and lands on the technical setup steps. Same 7-day expiry as other invites.
  // "See it with demo data": two sample conversations with suggested answers. Nothing is ever sent.
  r.post("/demo", async (req, res) => {
    const a = requireCan(req, "integrations");
    res.status(201).json(await createDemo(db, a.workspaceId, a.userId));
  });

  r.delete("/demo", async (req, res) => {
    const a = requireCan(req, "integrations");
    res.json({ removed: await removeDemo(db, a.workspaceId, a.userId) });
  });

  // Setup helper chat: the setup guide and this workspace's step states, never secrets.
  r.post("/setup/helper", async (req, res) => {
    const a = auth(req);
    if (!deps.setupHelper) throw new HttpError(409, "helper_unavailable", "The setup helper isn't available here. Use Send to my developer, or book a call.");
    const body = z
      .object({
        question: z.string().trim().min(1).max(1000),
        history: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(3000) })).max(12).default([]),
      })
      .strict()
      .parse(req.body);
    // Keep the last turns, starting with a question, alternating.
    let history = body.history.slice(-6);
    while (history.length && history[0]!.role !== "user") history = history.slice(1);
    if (history.some((h, i) => h.role !== (i % 2 === 0 ? "user" : "assistant")) || history.length % 2) history = [];
    const status = await setupStatus(db, a.workspaceId);
    const out = await deps.setupHelper.answer({ steps: status.steps.map((s) => ({ key: s.key, level: s.level, state: s.state, detail: s.detail, why: s.why })), question: body.question, history });
    if (!out.ok) throw new HttpError(502, "helper_failed", "The helper couldn't answer just now. Try again, or use Send to my developer.");
    res.json({ answer: out.text });
  });

  // Trial Claude: status, and "use trial Claude" (saves the pass into a repo's GitHub secrets).
  r.get("/trial", async (req, res) => {
    const a = auth(req);
    res.json(await trialStatus(db, deps.config, a.workspaceId));
  });

  r.post("/trial", async (req, res) => {
    const a = requireCan(req, "repos");
    const body = z.object({ repositoryId: z.string().min(1).max(64) }).strict().parse(req.body);
    res.json(await useTrial(deps, a, body.repositoryId));
  });

  r.post("/handoff", async (req, res) => {
    const a = requireCan(req, "members");
    z.object({}).strict().parse(req.body ?? {});
    const token = INVITE_PREFIX + randomToken(24);
    const invite = await db.workspaceInvite.create({
      data: { workspaceId: a.workspaceId, tokenHash: sha256(token), createdById: a.userId, role: "developer", purpose: "handoff", expiresAt: new Date(Date.now() + INVITE_TTL_MS) },
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "invite.created", targetType: "invite", targetId: invite.id, metadata: { role: "developer", purpose: "handoff" } });
    const w = await db.workspace.findUniqueOrThrow({ where: { id: a.workspaceId }, select: { name: true } });
    res.status(201).json({
      invite: { id: invite.id, role: invite.role, expiresAt: invite.expiresAt },
      url: `${config.PUBLIC_APP_URL}/signup?invite=${token}&next=${encodeURIComponent("/setup")}`,
      message: `Hi! Could you connect ${w.name}'s app to ${PRODUCT.name}? It takes about 3 minutes, no terminal needed. This link works once and expires in 7 days:`,
    });
  });

  // Read-only setup progress for the owner to share (e.g. to watch the developer finish).
  r.get("/progress-link", async (req, res) => {
    const a = requireCan(req, "members");
    const w = await db.workspace.findUniqueOrThrow({ where: { id: a.workspaceId }, select: { progressTokenHash: true, progressTokenAt: true } });
    res.json({ active: !!w.progressTokenHash, createdAt: w.progressTokenAt });
  });

  // A new link replaces the old one; the token is shown once, only its hash is kept.
  r.post("/progress-link", async (req, res) => {
    const a = requireCan(req, "members");
    const token = PROGRESS_PREFIX + randomToken(24);
    await db.workspace.update({ where: { id: a.workspaceId }, data: { progressTokenHash: sha256(token), progressTokenAt: new Date() } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "progress_link.created", targetType: "workspace", targetId: a.workspaceId });
    res.status(201).json({ url: `${config.PUBLIC_APP_URL}/progress/${token}` });
  });

  r.delete("/progress-link", async (req, res) => {
    const a = requireCan(req, "members");
    await db.workspace.update({ where: { id: a.workspaceId }, data: { progressTokenHash: null, progressTokenAt: null } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "progress_link.revoked", targetType: "workspace", targetId: a.workspaceId });
    res.json({ ok: true });
  });

  r.get("/invites", async (req, res) => {
    const a = requireCan(req, "members");
    const invites = await db.workspaceInvite.findMany({
      where: { workspaceId: a.workspaceId, usedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: "desc" },
    });
    res.json({ invites: invites.map((i) => ({ id: i.id, role: i.role, purpose: i.purpose, expiresAt: i.expiresAt, createdAt: i.createdAt })) });
  });

  r.delete("/invites/:id", async (req, res) => {
    const a = requireCan(req, "members");
    const { count } = await db.workspaceInvite.deleteMany({ where: { id: String(req.params.id), workspaceId: a.workspaceId, usedAt: null } });
    if (!count) throw notFound("Invite not found");
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "invite.revoked", targetType: "invite", targetId: String(req.params.id) });
    res.json({ ok: true });
  });

  r.delete("/members/:userId", async (req, res) => {
    const a = requireCan(req, "members");
    const userId = String(req.params.userId);
    if (userId === a.userId) throw badRequest("You can't remove yourself");
    const m = await db.membership.findFirst({ where: { userId, workspaceId: a.workspaceId } });
    if (!m) throw notFound("Member not found");
    if (m.role === "owner") throw badRequest("Owners can't be removed here. Change their role first.");
    await db.$transaction([
      db.membership.delete({ where: { id: m.id } }),
      // Their sessions end now (a user belongs to one workspace in the MVP).
      db.session.deleteMany({ where: { userId } }),
    ]);
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "member.removed", targetType: "user", targetId: userId });
    res.json({ ok: true });
  });

  // Change a member's role. Only an owner can make someone an owner or change an owner's role;
  // the last owner can't be demoted, so the workspace always has one.
  r.patch("/members/:userId", async (req, res) => {
    const a = requireCan(req, "members");
    const { role } = z.object({ role: roleBody }).strict().parse(req.body ?? {});
    const userId = String(req.params.userId);
    const m = await db.membership.findFirst({ where: { userId, workspaceId: a.workspaceId } });
    if (!m) throw notFound("Member not found");
    if ((role === "owner" || m.role === "owner") && a.role !== "owner") throw forbidden("Only an owner can add or remove owners.");
    if (m.role === "owner" && role !== "owner") {
      const owners = await db.membership.count({ where: { workspaceId: a.workspaceId, role: "owner" } });
      if (owners <= 1) throw badRequest("This is the only owner. Make someone else an owner first.", "last_owner");
    }
    if (m.role !== role) {
      await db.membership.update({ where: { id: m.id }, data: { role } });
      await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "member.role_changed", targetType: "user", targetId: userId, metadata: { from: m.role, to: role } });
    }
    res.json({ ok: true, role });
  });

  // Audit log export (Brainstorm §7): every change, who made it and when, as CSV or JSON.
  r.get("/audit", async (req, res) => {
    const a = requireCan(req, "audit");
    const q = z
      .object({
        format: z.enum(["csv", "json"]).default("csv"),
        from: z.coerce.date().optional(),
        to: z.coerce.date().optional(),
      })
      .parse(req.query);
    const out = await auditExport(db, a.workspaceId, q);
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Disposition", `attachment; filename="fixloop-audit-${stamp}.${q.format}"`);
    if (q.format === "json") res.json({ events: out.rows });
    else res.type("text/csv").send(out.csv);
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "audit.exported", metadata: { format: q.format, rows: out.rows.length } });
  });

  return r;
}
