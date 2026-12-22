import type { Request, RequestHandler } from "express";
import type { Role } from "@prisma/client";
import type { Db } from "../db.js";
import { forbidden, unauthorized } from "../lib/errors.js";
import { findSession, SESSION_COOKIE } from "./session.js";

export interface AuthContext {
  userId: string;
  workspaceId: string;
  role: Role;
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
    const token = req.cookies?.[SESSION_COOKIE];
    if (typeof token !== "string" || token.length === 0) throw unauthorized();
    const session = await findSession(db, token);
    if (!session) throw unauthorized("Session expired");
    const membership = await db.membership.findFirst({
      where: { userId: session.userId },
      orderBy: { createdAt: "asc" },
    });
    if (!membership) throw forbidden("No workspace");
    req.auth = { userId: session.userId, workspaceId: membership.workspaceId, role: membership.role };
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
