import type { Db } from "../db.js";

// Audit log export (Brainstorm §7). Metadata never holds secrets (see lib/audit.ts), so it's
// exported as is. Actor ids are resolved to emails for people on the team.

const MAX_ROWS = 50_000;

export interface AuditRow {
  at: string;
  actorType: string;
  actor: string;
  action: string;
  targetType: string;
  targetId: string;
  details: string;
}

const csvCell = (v: string) => {
  // Quote everything; a leading = + - @ is prefixed so spreadsheets don't run it as a formula.
  const safe = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return `"${safe.replace(/"/g, '""')}"`;
};

export async function auditExport(db: Db, workspaceId: string, q: { from?: Date; to?: Date }): Promise<{ rows: AuditRow[]; csv: string }> {
  const events = await db.auditEvent.findMany({
    where: { workspaceId, createdAt: { gte: q.from, lte: q.to } },
    orderBy: { createdAt: "asc" },
    take: MAX_ROWS,
  });
  const userIds = [...new Set(events.filter((e) => e.actorType === "user" && e.actorId).map((e) => e.actorId!))];
  const users = userIds.length ? await db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, email: true } }) : [];
  const email = new Map(users.map((u) => [u.id, u.email]));
  const rows: AuditRow[] = events.map((e) => ({
    at: e.createdAt.toISOString(),
    actorType: e.actorType,
    actor: (e.actorId && email.get(e.actorId)) ?? e.actorId ?? "",
    action: e.action,
    targetType: e.targetType ?? "",
    targetId: e.targetId ?? "",
    details: e.metadata == null ? "" : JSON.stringify(e.metadata),
  }));
  const header = ["at", "actor_type", "actor", "action", "target_type", "target_id", "details"];
  const lines = rows.map((r) => [r.at, r.actorType, r.actor, r.action, r.targetType, r.targetId, r.details].map(csvCell).join(","));
  return { rows, csv: [header.join(","), ...lines].join("\r\n") + "\r\n" };
}
