import type { AppDeps } from "../deps.js";
import { applyRetention } from "./retention.js";
import type { Db } from "../db.js";
import { logger } from "../lib/logger.js";
import { postNotice } from "../integrations/telegram/team.js";

// Proof of value (Brainstorm §6): the dashboard numbers, the weekly summary to the team group,
// and the "no reply yet" alert for client issues.

/** Rough minutes of human work each item saves (shown on the dashboard next to the estimate). */
export const SAVED_MINUTES = { investigation: 45, draftUnchanged: 15, draftEdited: 5, prMerged: 120 } as const;
const ROWS = 5000;

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

const round = (n: number | null, digits = 1) => (n === null ? null : Math.round(n * 10 ** digits) / 10 ** digits);

export async function workspaceMetrics(db: Db, workspaceId: string, days: number) {
  const since = new Date(Date.now() - days * 86_400_000);
  const [created, replied, resolved, drafts, prsOpened, prsMerged, fixesLive, investigations] = await Promise.all([
    db.issue.count({ where: { workspaceId, createdAt: { gte: since } } }),
    db.issue.findMany({ where: { workspaceId, createdAt: { gte: since }, firstReplyAt: { not: null } }, select: { createdAt: true, firstReplyAt: true }, take: ROWS }),
    db.issue.findMany({ where: { workspaceId, resolvedAt: { gte: since } }, select: { createdAt: true, resolvedAt: true }, take: ROWS }),
    db.draftReply.findMany({ where: { workspaceId, status: "sent", sentAt: { gte: since }, kind: "reply" }, select: { body: true, originalBody: true }, take: ROWS }),
    db.taskPullRequest.count({ where: { task: { workspaceId }, createdAt: { gte: since } } }),
    db.taskPullRequest.count({ where: { task: { workspaceId }, mergedAt: { gte: since } } }),
    db.issue.count({ where: { workspaceId, fixedAt: { gte: since }, duplicateOfId: null } }),
    db.task.count({ where: { workspaceId, type: "investigate", state: "completed", finishedAt: { gte: since } } }),
  ]);
  const machine = drafts.filter((d) => d.originalBody !== null);
  const unchanged = machine.filter((d) => d.originalBody!.trim() === d.body.trim()).length;
  const edited = machine.length - unchanged;
  const minutes =
    investigations * SAVED_MINUTES.investigation + unchanged * SAVED_MINUTES.draftUnchanged + edited * SAVED_MINUTES.draftEdited + prsMerged * SAVED_MINUTES.prMerged;
  return {
    days,
    issues: created,
    firstReplyMinutes: round(median(replied.map((i) => (i.firstReplyAt!.getTime() - i.createdAt.getTime()) / 60_000))),
    resolutionHours: round(median(resolved.map((i) => (i.resolvedAt!.getTime() - i.createdAt.getTime()) / 3_600_000))),
    resolved: resolved.length,
    investigations,
    drafts: { sent: drafts.length, unchanged, edited, manual: drafts.length - machine.length },
    pullRequests: { opened: prsOpened, merged: prsMerged },
    fixesLive,
    hoursSaved: round(minutes / 60),
  };
}

export function summaryText(name: string, m: Awaited<ReturnType<typeof workspaceMetrics>>): string {
  const lines = [
    `Weekly summary for ${name} (last ${m.days} days)`,
    "",
    `Issues: ${m.issues} new, ${m.resolved} resolved`,
    `First reply: ${m.firstReplyMinutes === null ? "no replies yet" : `${m.firstReplyMinutes} min (median)`}`,
    `Resolution: ${m.resolutionHours === null ? "none resolved" : `${m.resolutionHours} h (median)`}`,
    `Investigations: ${m.investigations}`,
    `Drafts sent: ${m.drafts.sent} (${m.drafts.unchanged} unchanged, ${m.drafts.edited} edited)`,
    `Fixes: ${m.pullRequests.opened} PRs opened, ${m.pullRequests.merged} merged, ${m.fixesLive} live`,
    `Time saved: about ${m.hoursSaved} h`,
  ];
  return lines.join("\n");
}

/** Once a week per workspace (a new workspace waits a week). Returns how many were sent. */
export async function sendWeeklySummaries(deps: Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config">, now = new Date()): Promise<number> {
  const weekAgo = new Date(now.getTime() - 7 * 86_400_000);
  const due = await deps.db.workspace.findMany({
    where: { weeklySummary: true, OR: [{ lastWeeklySummaryAt: null }, { lastWeeklySummaryAt: { lte: weekAgo } }] },
    take: 50,
  });
  let sent = 0;
  for (const ws of due) {
    // Claim it first, so two servers don't both send.
    const claimed = await deps.db.workspace.updateMany({
      where: { id: ws.id, lastWeeklySummaryAt: ws.lastWeeklySummaryAt },
      data: { lastWeeklySummaryAt: now },
    });
    if (!claimed.count || !ws.lastWeeklySummaryAt) continue;
    const text = summaryText(ws.name, await workspaceMetrics(deps.db, ws.id, 7));
    if ((await postNotice(deps, ws.id, text)) > 0) sent += 1;
  }
  return sent;
}

/** Client issues with no human reply after the workspace's SLA: one alert each to the team group. */
export async function alertLateReplies(deps: Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config">, now = new Date()): Promise<number> {
  const candidates = await deps.db.issue.findMany({
    where: {
      status: { in: ["open", "investigating", "awaiting_approval"] },
      firstReplyAt: null,
      slaAlertedAt: null,
      duplicateOfId: null,
      createdAt: { lte: new Date(now.getTime() - 60_000) },
      workspace: { slaMinutes: { not: null } },
      conversation: { audience: "customer", clientId: { not: null } },
    },
    include: { workspace: { select: { slaMinutes: true } }, conversation: { include: { client: true } } },
    orderBy: { createdAt: "asc" },
    take: 200,
  });
  let alerted = 0;
  for (const issue of candidates) {
    const minutes = issue.workspace.slaMinutes!;
    if (now.getTime() - issue.createdAt.getTime() < minutes * 60_000) continue;
    const claimed = await deps.db.issue.updateMany({ where: { id: issue.id, slaAlertedAt: null }, data: { slaAlertedAt: now } });
    if (!claimed.count) continue;
    const waited = Math.round((now.getTime() - issue.createdAt.getTime()) / 60_000);
    await postNotice(
      deps,
      issue.workspaceId,
      `No reply yet after ${waited} min: ${issue.summary ?? "new issue"}\nFrom ${issue.conversation.client?.name ?? "a client"}. Your target is ${minutes} min.`,
      issue.id,
    );
    alerted += 1;
  }
  return alerted;
}

/** The once-a-minute checks besides task expiry. Never throws. */
export async function runPeriodicChecks(deps: Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config">): Promise<void> {
  try {
    const late = await alertLateReplies(deps);
    if (late) logger.info({ late }, "late reply alerts sent");
    const weekly = await sendWeeklySummaries(deps);
    if (weekly) logger.info({ weekly }, "weekly summaries sent");
    await applyRetention(deps.db);
  } catch (err) {
    logger.error({ err: { message: (err as Error).message } }, "periodic checks failed");
  }
}
