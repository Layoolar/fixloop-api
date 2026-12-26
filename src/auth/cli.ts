import { randomInt } from "node:crypto";
import type { Db } from "../db.js";
import { randomToken, sha256 } from "../lib/crypto.js";

// Browser sign-in for the setup CLI (OAuth device-flow style). The CLI asks for a login and keeps
// the long device code; the person opens the app, checks the short user code matches their
// terminal, and approves. The CLI then trades the device code for a CLI token, once.

export const CLI_TOKEN_PREFIX = "flcli_";
export const DEVICE_CODE_PREFIX = "flcd_";
export const CLI_LOGIN_TTL_MS = 10 * 60 * 1000;
export const CLI_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CLI_POLL_INTERVAL_S = 3;
// No 0/O, 1/I/L or vowels: easy to compare by eye and can't spell words.
const USER_CODE_ALPHABET = "BCDFGHJKMNPQRSTVWXZ23456789";

export function newUserCode(): string {
  const pick = () => USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  const part = () => Array.from({ length: 4 }, pick).join("");
  return `${part()}-${part()}`;
}

export function normalizeUserCode(input: string): string {
  const raw = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return raw.length === 8 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
}

export async function startCliLogin(db: Db, label: string | null) {
  const deviceCode = `${DEVICE_CODE_PREFIX}${randomToken(32)}`;
  // A clash on the unique user code is astronomically rare; retry a few times anyway.
  for (let i = 0; i < 5; i++) {
    const userCode = newUserCode();
    try {
      await db.cliLogin.create({
        data: { deviceCodeHash: sha256(deviceCode), userCode, label, expiresAt: new Date(Date.now() + CLI_LOGIN_TTL_MS) },
      });
      return { deviceCode, userCode };
    } catch (err) {
      if (i === 4) throw err;
    }
  }
  throw new Error("unreachable");
}

export type ApproveResult = "approved" | "not_found" | "expired" | "already_used";

export async function approveCliLogin(db: Db, userCode: string, who: { userId: string; workspaceId: string }): Promise<ApproveResult> {
  const login = await db.cliLogin.findUnique({ where: { userCode: normalizeUserCode(userCode) } });
  if (!login) return "not_found";
  // Used first: a code that already worked should say so, not "expired".
  if (login.approvedAt || login.consumedAt) return "already_used";
  if (login.expiresAt <= new Date()) return "expired";
  const updated = await db.cliLogin.updateMany({
    where: { id: login.id, approvedAt: null, consumedAt: null },
    data: { approvedAt: new Date(), userId: who.userId, workspaceId: who.workspaceId },
  });
  return updated.count === 1 ? "approved" : "already_used";
}

export type ExchangeResult =
  | { status: "pending" }
  | { status: "expired" }
  | { status: "approved"; token: string; expiresAt: Date; userId: string; workspaceId: string };

/** Trades an approved device code for a CLI token. Works once; unknown codes look expired. */
export async function exchangeDeviceCode(db: Db, deviceCode: string): Promise<ExchangeResult> {
  const login = await db.cliLogin.findUnique({ where: { deviceCodeHash: sha256(deviceCode) } });
  if (!login || login.consumedAt || login.expiresAt <= new Date()) return { status: "expired" };
  if (!login.approvedAt || !login.userId || !login.workspaceId) return { status: "pending" };
  const claimed = await db.cliLogin.updateMany({ where: { id: login.id, consumedAt: null }, data: { consumedAt: new Date() } });
  if (claimed.count === 0) return { status: "expired" };
  const token = `${CLI_TOKEN_PREFIX}${randomToken(32)}`;
  const expiresAt = new Date(Date.now() + CLI_TOKEN_TTL_MS);
  await db.cliToken.create({
    data: { userId: login.userId, workspaceId: login.workspaceId, tokenHash: sha256(token), label: login.label, expiresAt },
  });
  return { status: "approved", token, expiresAt, userId: login.userId, workspaceId: login.workspaceId };
}

/** Resolves a bearer CLI token, or null. Revoked and expired tokens don't work. */
export async function findCliToken(db: Db, token: string) {
  if (!token.startsWith(CLI_TOKEN_PREFIX)) return null;
  const row = await db.cliToken.findUnique({ where: { tokenHash: sha256(token) } });
  if (!row || row.revokedAt || row.expiresAt <= new Date()) return null;
  // Throttled: at most one write per token per minute.
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) {
    await db.cliToken.update({ where: { id: row.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  }
  return row;
}
