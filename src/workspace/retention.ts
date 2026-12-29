import { Prisma } from "@prisma/client";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { logger } from "../lib/logger.js";

// Data retention (Brainstorm §7). With retentionDays set, customer conversation data older than
// that is deleted: chat messages, sent or discarded drafts, team group cards, job logs, and the
// instructions and results stored on finished jobs. Issues (status, timings, links to PRs),
// knowledge articles and the audit log are kept, so metrics and history still work.

const DAY_MS = 24 * 60 * 60 * 1000;
const EVERY_MS = 60 * 60 * 1000;
let lastRun = 0;

export interface RetentionCounts {
  messages: number;
  drafts: number;
  teamAlerts: number;
  taskEvents: number;
  tasksScrubbed: number;
}

export async function applyRetentionFor(db: Db, workspaceId: string, days: number, now = new Date()): Promise<RetentionCounts> {
  const cutoff = new Date(now.getTime() - days * DAY_MS);
  const [messages, drafts, teamAlerts, taskEvents, tasksScrubbed] = await db.$transaction([
    db.message.deleteMany({ where: { workspaceId, sentAt: { lt: cutoff } } }),
    db.draftReply.deleteMany({ where: { workspaceId, status: { in: ["sent", "discarded"] }, updatedAt: { lt: cutoff } } }),
    db.teamAlert.deleteMany({ where: { workspaceId, createdAt: { lt: cutoff } } }),
    db.taskEvent.deleteMany({ where: { task: { workspaceId }, createdAt: { lt: cutoff } } }),
    db.task.updateMany({
      where: { workspaceId, finishedAt: { lt: cutoff }, NOT: { instructions: { equals: { removed: "retention" } } } },
      data: { instructions: { removed: "retention" }, result: Prisma.DbNull },
    }),
  ]);
  const counts = { messages: messages.count, drafts: drafts.count, teamAlerts: teamAlerts.count, taskEvents: taskEvents.count, tasksScrubbed: tasksScrubbed.count };
  if (Object.values(counts).some(Boolean)) {
    await audit(db, { workspaceId, actorType: "system", action: "retention.applied", metadata: { days, ...counts } });
  }
  return counts;
}

/** Runs at most once an hour; called from the periodic sweeper. */
export async function applyRetention(db: Db, opts: { force?: boolean; now?: Date } = {}): Promise<number> {
  const now = opts.now ?? new Date();
  if (!opts.force && now.getTime() - lastRun < EVERY_MS) return 0;
  lastRun = now.getTime();
  const workspaces = await db.workspace.findMany({ where: { retentionDays: { not: null } }, select: { id: true, retentionDays: true } });
  let done = 0;
  for (const ws of workspaces) {
    try {
      await applyRetentionFor(db, ws.id, ws.retentionDays!, now);
      done++;
    } catch (err) {
      logger.error({ err: { message: (err as Error).message }, workspaceId: ws.id }, "retention failed");
    }
  }
  return done;
}
