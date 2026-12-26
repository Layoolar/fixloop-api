import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import {
  approveCliLogin,
  CLI_LOGIN_TTL_MS,
  CLI_POLL_INTERVAL_S,
  exchangeDeviceCode,
  findCliToken,
  startCliLogin,
} from "../auth/cli.js";
import { audit } from "../lib/audit.js";
import { conflict, forbidden, HttpError, notFound } from "../lib/errors.js";

/** Sign-in for the setup CLI (see auth/cli.ts). */
export function cliRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, config } = deps;

  r.post("/device", async (req, res) => {
    const { label } = z.object({ label: z.string().trim().max(100).optional() }).strict().parse(req.body ?? {});
    const { deviceCode, userCode } = await startCliLogin(db, label || null);
    res.status(201).json({
      deviceCode,
      userCode,
      verifyUrl: `${config.PUBLIC_APP_URL}/cli?code=${encodeURIComponent(userCode)}`,
      expiresIn: CLI_LOGIN_TTL_MS / 1000,
      interval: CLI_POLL_INTERVAL_S,
    });
  });

  r.post("/token", async (req, res) => {
    const { deviceCode } = z.object({ deviceCode: z.string().min(10).max(200) }).strict().parse(req.body);
    const result = await exchangeDeviceCode(db, deviceCode);
    if (result.status === "pending") return res.json({ status: "pending" });
    if (result.status === "expired") throw new HttpError(410, "expired", "This sign-in expired or was already used. Run the login command again.");
    const [user, workspace] = await Promise.all([
      db.user.findUniqueOrThrow({ where: { id: result.userId }, select: { email: true } }),
      db.workspace.findUniqueOrThrow({ where: { id: result.workspaceId }, select: { id: true, name: true } }),
    ]);
    await audit(db, { workspaceId: result.workspaceId, actorType: "user", actorId: result.userId, action: "cli.signed_in" });
    res.json({ status: "approved", token: result.token, expiresAt: result.expiresAt, user, workspace });
  });

  // Approving needs the app's own session: a CLI token can't approve another device.
  r.post("/device/approve", requireAuth(db), async (req, res) => {
    const a = auth(req);
    if (a.via !== "session") throw forbidden("Approve CLI sign-ins in the app");
    const { userCode } = z.object({ userCode: z.string().trim().min(4).max(20) }).strict().parse(req.body);
    const result = await approveCliLogin(db, userCode, a);
    if (result === "not_found") throw notFound("No sign-in with this code. Check the code in your terminal.");
    if (result === "expired") throw new HttpError(410, "expired", "This code expired. Run the login command again.");
    if (result === "already_used") throw conflict("This code was already approved. If your terminal says you're signed in, there's nothing more to do.", "already_used");
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "cli.approved" });
    res.json({ ok: true });
  });

  // Log out: the CLI revokes its own token.
  r.delete("/token", async (req, res) => {
    const bearer = /^Bearer\s+(flcli_\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    const row = bearer ? await findCliToken(db, bearer) : null;
    if (row) await db.cliToken.update({ where: { id: row.id }, data: { revokedAt: new Date() } });
    res.json({ ok: true });
  });

  return r;
}
