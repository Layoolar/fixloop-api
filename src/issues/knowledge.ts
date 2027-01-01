import type { Conversation, Issue } from "@prisma/client";
import type { Db } from "../db.js";
import { articleCandidates } from "../knowledge/pick.js";
import { words } from "./text.js";

// Better answers (Brainstorm §6): what an investigation gets besides the issue itself.
// - articles: the team's docs and runbooks kept in Fixloop (the repo's own docs are read in the runner);
// - playbook: the steps to try first for this kind of issue;
// - similar_issues: how past issues like this one were resolved;
// - style: the team's style notes and how they edited earlier drafts.
// Past issues and edited drafts can hold a customer's data, so they only come from the same
// client (or the same chat when there's no client). Internal chats see all of them.

const ARTICLE_MAX = 3000;
const ARTICLES_TOTAL = 8000;
const CUT = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** What resolved an issue: the latest diagnosis and the last reply sent. */
export async function resolutionText(db: Db, issueId: string): Promise<string | null> {
  const [inv, reply] = await Promise.all([
    db.task.findFirst({ where: { issueId, type: "investigate", state: "completed" }, orderBy: { finishedAt: "desc" } }),
    db.draftReply.findFirst({ where: { issueId, status: "sent", kind: "reply" }, orderBy: { sentAt: "desc" } }),
  ]);
  const diagnosis = typeof (inv?.result as { diagnosis?: unknown } | null)?.diagnosis === "string" ? ((inv!.result as { diagnosis: string }).diagnosis) : null;
  const parts = [diagnosis ? `Diagnosis: ${CUT(diagnosis, 800)}` : null, reply ? `Reply sent: ${CUT(reply.body, 800)}` : null].filter(Boolean);
  return parts.length ? parts.join("\n") : null;
}

function score(text: Set<string>, other: string): number {
  let n = 0;
  for (const w of words(other)) if (text.has(w)) n += 1;
  return n;
}

/** Same client, or the same chat when there is no client; internal chats see everything. */
function sameScope(conv: Conversation) {
  if (conv.audience === "internal") return {};
  if (conv.clientId) return { conversation: { clientId: conv.clientId } };
  return { conversationId: conv.id };
}

export async function buildKnowledge(db: Db, issue: Issue & { conversation: Conversation }) {
  const msgs = await db.message.findMany({ where: { issueId: issue.id, direction: "inbound" }, orderBy: { sentAt: "asc" }, take: 10 });
  const text = [issue.summary ?? "", ...msgs.map((m) => m.text)].join("\n");
  const mine = words(text);
  const lower = text.toLowerCase();

  const [articles, playbooks, workspace, pastIssues, edited] = await Promise.all([
    articleCandidates(db, issue.workspaceId, mine, 200),
    db.playbook.findMany({ where: { workspaceId: issue.workspaceId, enabled: true }, take: 100 }),
    db.workspace.findUnique({ where: { id: issue.workspaceId }, select: { styleNotes: true } }),
    db.issue.findMany({
      where: { workspaceId: issue.workspaceId, id: { not: issue.id }, resolution: { not: null }, status: { in: ["resolved", "closed"] }, ...sameScope(issue.conversation) },
      orderBy: { resolvedAt: "desc" },
      take: 100,
      select: { summary: true, resolution: true, category: true },
    }),
    db.draftReply.findMany({
      where: { workspaceId: issue.workspaceId, status: "sent", kind: "reply", originalBody: { not: null }, issue: sameScope(issue.conversation) },
      orderBy: { sentAt: "desc" },
      take: 30,
      select: { originalBody: true, body: true },
    }),
  ]);

  let budget = ARTICLES_TOTAL;
  const pickedArticles = articles
    .map((a) => ({ a, s: score(mine, `${a.title} ${a.tags.join(" ")} ${a.title} ${a.body.slice(0, 4000)}`) }))
    .filter((x) => x.s > 0)
    .sort((x, y) => y.s - x.s)
    .slice(0, 3)
    .flatMap(({ a }) => {
      const body = CUT(a.body, Math.min(ARTICLE_MAX, budget));
      if (budget <= 200) return [];
      budget -= body.length;
      return [{ title: a.title, body }];
    });

  // Keywords make a playbook specific; one without keywords applies to its whole category.
  const playbook =
    playbooks
      .filter((p) => !p.categories.length || (issue.category ? p.categories.includes(issue.category) : false))
      .map((p) => ({ p, hits: p.keywords.filter((k) => k.trim() && lower.includes(k.toLowerCase())).length }))
      .filter(({ p, hits }) => !p.keywords.length || hits > 0)
      .sort((x, y) => y.hits - x.hits || y.p.categories.length - x.p.categories.length)[0]?.p ?? null;

  const similar = pastIssues
    .map((i) => ({ i, s: score(mine, `${i.summary ?? ""} ${i.resolution ?? ""}`) + (i.category && i.category === issue.category ? 1 : 0) }))
    .filter((x) => x.s >= 2)
    .sort((x, y) => y.s - x.s)
    .slice(0, 3)
    .map(({ i }) => ({ summary: CUT(i.summary ?? "", 300), resolution: CUT(i.resolution ?? "", 1200) }));

  const examples = edited
    .filter((d) => d.originalBody && d.originalBody.trim() !== d.body.trim())
    .slice(0, 3)
    .map((d) => ({ before: CUT(d.originalBody!, 600), after: CUT(d.body, 600) }));

  const notes = workspace?.styleNotes?.trim() ? CUT(workspace.styleNotes.trim(), 1500) : null;
  if (!pickedArticles.length && !playbook && !similar.length && !examples.length && !notes) return null;
  return {
    articles: pickedArticles,
    playbook: playbook ? { name: playbook.name, steps: CUT(playbook.steps, 3000) } : null,
    similar_issues: similar,
    style: notes || examples.length ? { notes, edited_drafts: examples } : null,
  };
}
