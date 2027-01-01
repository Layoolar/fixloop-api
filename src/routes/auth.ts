import { Router, type CookieOptions } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { audit } from "../lib/audit.js";
import { sha256 } from "../lib/crypto.js";
import { badRequest, conflict, notFound, unauthorized } from "../lib/errors.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { CAPABILITIES } from "../auth/roles.js";
import {
  createSession,
  deleteSession,
  hashPassword,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  verifyPassword,
} from "../auth/session.js";

const email = z.string().trim().toLowerCase().email().max(254);
const password = z.string().min(10, "must be at least 10 characters").max(200);

const signupBody = z
  .object({
    email,
    password,
    name: z.string().trim().min(1).max(100).optional(),
    workspaceName: z.string().trim().min(1).max(100).optional(),
    inviteToken: z.string().min(10).max(100).optional(),
  })
  .refine((b) => b.workspaceName || b.inviteToken, { message: "Workspace name is required", path: ["workspaceName"] });

async function findInvite(db: AppDeps["db"], token: string) {
  const invite = await db.workspaceInvite.findUnique({ where: { tokenHash: sha256(token) }, include: { workspace: { select: { name: true } } } });
  if (!invite || invite.usedAt || invite.expiresAt <= new Date()) return null;
  return invite;
}
const loginBody = z.object({ email, password: z.string().min(1).max(200) });

export function authRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, config } = deps;

  const cookieOptions = (): CookieOptions => ({
    httpOnly: true,
    sameSite: "lax",
    secure: config.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_TTL_MS,
  });

  r.post("/signup", async (req, res) => {
    const body = signupBody.parse(req.body);
    const existing = await db.user.findUnique({ where: { email: body.email } });
    if (existing) throw conflict("An account with this email already exists", "email_taken");
    const invite = body.inviteToken ? await findInvite(db, body.inviteToken) : null;
    if (body.inviteToken && !invite) throw badRequest("This invite link is invalid, used or expired. Ask for a new one.", "invite_invalid");
    const passwordHash = await hashPassword(body.password);
    const { user, workspace } = await db.$transaction(async (tx) => {
      const user = await tx.user.create({ data: { email: body.email, passwordHash, name: body.name } });
      if (invite) {
        // Claim the invite atomically: two signups with the same link can't both join.
        const claimed = await tx.workspaceInvite.updateMany({ where: { id: invite.id, usedAt: null }, data: { usedAt: new Date(), usedById: user.id } });
        if (!claimed.count) throw badRequest("This invite link was just used. Ask for a new one.", "invite_invalid");
        await tx.membership.create({ data: { userId: user.id, workspaceId: invite.workspaceId, role: invite.role } });
        await audit(tx, { workspaceId: invite.workspaceId, actorType: "user", actorId: user.id, action: "member.joined", targetType: "invite", targetId: invite.id, metadata: { role: invite.role } });
        return { user, workspace: { id: invite.workspaceId, name: invite.workspace.name } };
      }
      const workspace = await tx.workspace.create({ data: { name: body.workspaceName! } });
      await tx.membership.create({ data: { userId: user.id, workspaceId: workspace.id, role: "owner" } });
      await audit(tx, { workspaceId: workspace.id, actorType: "user", actorId: user.id, action: "workspace.created" });
      return { user, workspace };
    });
    const session = await createSession(db, user.id);
    res.cookie(SESSION_COOKIE, session.token, cookieOptions());
    res.status(201).json({ user: { id: user.id, email: user.email, name: user.name }, workspace: { id: workspace.id, name: workspace.name } });
  });

  // Lets the signup page show which workspace an invite is for.
  r.get("/invites/:token", async (req, res) => {
    const invite = await findInvite(db, String(req.params.token));
    if (!invite) throw notFound("This invite link is invalid, used or expired");
    res.json({ workspaceName: invite.workspace.name, role: invite.role, purpose: invite.purpose, expiresAt: invite.expiresAt });
  });

  r.post("/login", async (req, res) => {
    const body = loginBody.parse(req.body);
    const user = await db.user.findUnique({ where: { email: body.email } });
    // Same error for unknown email and wrong password.
    if (!user || !(await verifyPassword(body.password, user.passwordHash))) {
      throw unauthorized("Email or password is incorrect", "invalid_credentials");
    }
    const session = await createSession(db, user.id);
    res.cookie(SESSION_COOKIE, session.token, cookieOptions());
    res.json({ user: { id: user.id, email: user.email, name: user.name } });
  });

  r.post("/logout", async (req, res) => {
    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token === "string" && token) await deleteSession(db, token);
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  return r;
}

export function meRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;
  r.get("/", requireAuth(db), async (req, res) => {
    const a = auth(req);
    const [user, workspace] = await Promise.all([
      db.user.findUniqueOrThrow({ where: { id: a.userId }, select: { id: true, email: true, name: true } }),
      db.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } }),
    ]);
    res.json({
      user,
      role: a.role,
      can: CAPABILITIES[a.role],
      workspace: { id: workspace.id, name: workspace.name, autoInvestigate: workspace.autoInvestigate },
      staff: deps.config.STAFF_EMAILS.includes(user.email.toLowerCase()),
    });
  });
  return r;
}
