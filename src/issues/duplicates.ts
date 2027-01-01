import type { Issue } from "@prisma/client";
import type { AppDeps } from "../deps.js";
import type { Db } from "../db.js";
import { audit } from "../lib/audit.js";
import { logger } from "../lib/logger.js";
import { postNotice } from "../integrations/telegram/team.js";
import { identifiers, words } from "./text.js";

export { identifiers, words };

// Duplicates (Brainstorm §6): a new report of a problem that's already open joins that issue
// ("3 reporters affected"), and the issue's severity rises with the number of reporters.
// The duplicate keeps its own chat: it gets the "it's fixed" message when the fix goes live,
// but never the first issue's reply, which may hold another client's data.

const WINDOW_DAYS = 14;
const SEVERITY = ["low", "medium", "high", "critical"] as const;
function overlap(a: Set<string>, b: Set<string>) {
  let shared = 0;
  for (const x of a) if (b.has(x)) shared += 1;
  const union = a.size + b.size - shared;
  return { shared, jaccard: union ? shared / union : 0 };
}

/** The severity for this many reporters: 2 -> at least medium, 3 -> high, 5 or more -> critical. */
export function severityFor(current: string | null, reporters: number): string {
  const floor = reporters >= 5 ? 3 : reporters >= 3 ? 2 : reporters >= 2 ? 1 : 0;
  const now = Math.max(0, SEVERITY.indexOf((current ?? "low") as (typeof SEVERITY)[number]));
  return SEVERITY[Math.max(now, floor)]!;
}

async function reportText(db: Db, issue: Issue): Promise<string> {
  const msgs = await db.message.findMany({ where: { issueId: issue.id, direction: "inbound" }, orderBy: { sentAt: "asc" }, take: 5 });
  return [issue.summary ?? "", ...msgs.map((m) => m.text)].join("\n");
}

/** An open issue from another chat that reports the same thing, or null. */
export async function findDuplicate(db: Db, issueId: string): Promise<Issue | null> {
  const issue = await db.issue.findUnique({ where: { id: issueId }, include: { conversation: true } });
  if (!issue || issue.duplicateOfId || issue.conversation.audience !== "customer") return null;
  const text = await reportText(db, issue);
  const ids = identifiers(text);
  const mine = words(text);
  const candidates = await db.issue.findMany({
    where: {
      workspaceId: issue.workspaceId,
      id: { not: issue.id },
      conversationId: { not: issue.conversationId },
      duplicateOfId: null,
      status: { notIn: ["resolved", "closed"] },
      createdAt: { gte: new Date(Date.now() - WINDOW_DAYS * 86_400_000), lte: issue.createdAt },
      conversation: { audience: "customer" },
    },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  let best: { issue: Issue; score: number } | null = null;
  for (const c of candidates) {
    const other = await reportText(db, c);
    const sameId = [...identifiers(other)].some((x) => ids.has(x));
    const { shared, jaccard } = overlap(mine, words(other));
    const similar = shared >= 3 && jaccard >= 0.5 && (!issue.category || !c.category || issue.category === c.category);
    if (!sameId && !similar) continue;
    const score = (sameId ? 1 : 0) + jaccard;
    if (!best || score > best.score) best = { issue: c, score };
  }
  return best?.issue ?? null;
}

/** Joins `issueId` to `primaryId`, raises the primary's severity. Returns the reporter count. */
export async function joinIssue(db: Db, issueId: string, primaryId: string, actor: { type: "system" } | { type: "user"; id: string }): Promise<number> {
  const primary = await db.issue.findUniqueOrThrow({ where: { id: primaryId } });
  await db.issue.update({ where: { id: issueId }, data: { duplicateOfId: primary.id } });
  const reporters = 1 + (await db.issue.count({ where: { duplicateOfId: primary.id } }));
  const severity = severityFor(primary.severity, reporters);
  if (severity !== primary.severity) await db.issue.update({ where: { id: primary.id }, data: { severity } });
  await audit(db, {
    workspaceId: primary.workspaceId,
    actorType: actor.type,
    actorId: actor.type === "user" ? actor.id : undefined,
    action: "issue.duplicate_joined",
    targetType: "issue",
    targetId: primary.id,
    metadata: { duplicateId: issueId, reporters, severity },
  });
  return reporters;
}

/**
 * After triage: a duplicate joins the open issue and tells the team, and no second investigation
 * starts. Returns true when it joined. Never throws.
 */
export async function joinIfDuplicate(deps: Pick<AppDeps, "db" | "telegram" | "slack" | "helpdesk" | "whatsapp" | "config">, issueId: string): Promise<boolean> {
  try {
    const primary = await findDuplicate(deps.db, issueId);
    if (!primary) return false;
    // Shop customers ask the same things about different orders ("where is my order?"): each needs
    // their own answer. Only reports of something broken are joined.
    const issue = await deps.db.issue.findUniqueOrThrow({ where: { id: issueId }, select: { category: true, workspaceId: true } });
    if (!["bug", "incident"].includes(issue.category ?? "") && (await deps.db.shopConnection.count({ where: { workspaceId: issue.workspaceId, status: { not: "removed" } } }))) return false;
    const reporters = await joinIssue(deps.db, issueId, primary.id, { type: "system" });
    await postNotice(
      deps,
      primary.workspaceId,
      `Another report of the same problem: ${primary.summary ?? "open issue"}\n${reporters} reporters affected now. It joined the open issue; everyone is told when the fix is live.`,
      primary.id,
    );
    return true;
  } catch (err) {
    logger.warn({ issueId, err: { message: (err as Error).message } }, "duplicate check failed");
    return false;
  }
}
