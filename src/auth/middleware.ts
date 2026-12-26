import type { Request, RequestHandler } from "express";
import type { Role } from "@prisma/client";
import type { Db } from "../db.js";
import { forbidden, unauthorized } from "../lib/errors.js";
import { findSession, SESSION_COOKIE } from "./session.js";
import { findCliToken } from "./cli.js";

export interface AuthContext {
  userId: string;
  workspaceId: string;
  role: Role;
  /** How the request signed in: the app (session cookie) or the setup CLI (bearer token). */
  via: "session" | "cli";
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/**
 * Requires a valid session and resolves the user's workspace on the server.
 * The workspace ID never comes from the client.
 */
export function requireAuth(db: Db): RequestHandler {
  return async (req, _res, next) => {
    // The setup CLI sends a bearer token instead of a cookie. It is bound to one workspace and
    // still needs a current membership there.
    const bearer = /^Bearer\s+(flcli_\S+)$/i.exec(req.get("authorization") ?? "")?.[1];
    if (bearer) {
      const cli = await findCliToken(db, bearer);
      if (!cli) throw unauthorized("CLI sign-in expired. Run the login command again.");
      const m = await db.membership.findUnique({ where: { userId_workspaceId: { userId: cli.userId, workspaceId: cli.workspaceId } } });
      if (!m) throw forbidden("No workspace");
      req.auth = { userId: cli.userId, workspaceId: cli.workspaceId, role: m.role, via: "cli" };
      return next();
    }
    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token !== "string" || token.length === 0) throw unauthorized();
    const session = await findSession(db, token);
    if (!session) throw unauthorized("Session expired");
    const membership = await db.membership.findFirst({
      where: { userId: session.userId },
      orderBy: { createdAt: "asc" },
    });
    if (!membership) throw forbidden("No workspace");
    req.auth = { userId: session.userId, workspaceId: membership.workspaceId, role: membership.role, via: "session" };
    next();
  };
}

export function auth(req: Request): AuthContext {
  if (!req.auth) throw unauthorized();
  return req.auth;
}

export function requireOwner(req: Request): AuthContext {
  const a = auth(req);
  if (a.role !== "owner") throw forbidden("Only workspace owners can do this");
  return a;
}
