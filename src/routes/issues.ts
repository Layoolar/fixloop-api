import { Router } from "express";
import { WHATSAPP_WINDOW_MS } from "../channels/send.js";
import { createTrackerTicket } from "../integrations/trackers/service.js";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { randomToken } from "../lib/crypto.js";
import { audit } from "../lib/audit.js";
import { badRequest, notFound } from "../lib/errors.js";
import { createManualDraft, MAX_REPLY_CHARS, serializeDraft } from "../replies/service.js";
import { startFix } from "../tasks/fix.js";
import { startInvestigation } from "../tasks/investigate.js";
import { serializeTask } from "../tasks/service.js";
import { reporterContext } from "../issues/trust.js";
import { vouchReporter } from "../issues/vouch.js";
import { syncDraftCards } from "../integrations/telegram/team.js";
import { joinIssue } from "../issues/duplicates.js";
import { resolutionText } from "../issues/knowledge.js";
import { serializeContact } from "./people.js";

const STATUSES = ["open", "investigating", "awaiting_approval", "replied", "fix_in_progress", "pr_opened", "resolved", "closed"] as const;

const listQuery = z.object({
  status: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(",") : undefined))
    .pipe(z.array(z.enum(STATUSES)).optional()),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.date().optional(),
});

const patchBody = z
  .object({
    // Humans move issues to these; the working statuses are set by the system.
    status: z.enum(["open", "resolved", "closed"]).optional(),
    targetRepoId: z.string().max(100).nullable().optional(),
    systemId: z.string().max(100).nullable().optional(),
  })
  .strict();

const investigateBody = z
  .object({
    requestId: z.string().min(8).max(100).optional(),
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict();

const fixBody = z
  .object({
    repositoryId: z.string().min(1).max(100).optional(),
    requestId: z.string().min(8).max(100).optional(),
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict();

const draftBody =z.object({ body: z.string().trim().min(1).max(MAX_REPLY_CHARS) }).strict();
const joinBody = z.object({ issueId: z.string().min(1).max(100).nullable() }).strict();

/** Inbox and issue detail (Plan §13). */
export function issueRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, github } = deps;
  r.use(requireAuth(db));

  r.get("/", async (req, res) => {
    const a = auth(req);
    const q = listQuery.parse(req.query);
    const issues = await db.issue.findMany({
      where: {
        workspaceId: a.workspaceId,
        ...(q.status ? { status: { in: q.status } } : {}),
        ...(q.before ? { updatedAt: { lt: q.before } } : {}),
      },
      orderBy: { updatedAt: "desc" },
      take: q.limit,
      include: {
        conversation: { select: { endUserName: true, source: true, lastMessageAt: true, chatType: true, title: true, client: { select: { name: true } } } },
        drafts: { where: { status: { in: ["draft", "send_failed"] } }, select: { id: true } },
        _count: { select: { duplicates: true } },
      },
    });
    const lastMessages = await Promise.all(
      issues.map((i) =>
        db.message.findFirst({ where: { issueId: i.id, workspaceId: a.workspaceId }, orderBy: { sentAt: "desc" }, select: { text: true, direction: true, senderName: true } }),
      ),
    );
    res.json({
      issues: issues.map((i, idx) => ({
        id: i.id,
        status: i.status,
        category: i.category,
        severity: i.severity,
        summary: i.summary,
        triageStatus: i.triageStatus,
        endUserName: i.conversation.endUserName,
        chatType: i.conversation.chatType,
        chatTitle: i.conversation.title,
        clientName: i.conversation.client?.name ?? null,
        source: i.conversation.source,
        lastMessage: lastMessages[idx]
          ? { text: lastMessages[idx]!.text.slice(0, 200), direction: lastMessages[idx]!.direction, senderName: lastMessages[idx]!.senderName }
          : null,
        pendingDrafts: i.drafts.length,
        /** This issue and the reports that joined it. */
        reporters: 1 + i._count.duplicates,
        duplicateOfId: i.duplicateOfId,
        fixedAt: i.fixedAt,
        createdAt: i.createdAt,
        updatedAt: i.updatedAt,
      })),
    });
  });

  r.get("/:id", async (req, res) => {
    const a = auth(req);
    const issue = await db.issue.findFirst({
      where: { id: String(req.params.id), workspaceId: a.workspaceId },
      include: {
        conversation: { include: { integration: { select: { botUsername: true, status: true } }, slack: { select: { teamName: true, status: true } }, helpdesk: { select: { kind: true, status: true } }, whatsapp: { select: { status: true, listenOnly: true } }, shop: { select: { status: true, chatEnabled: true } }, client: true } },
        duplicateOf: { select: { id: true, summary: true, status: true } },
        duplicates: { select: { id: true, summary: true, status: true, createdAt: true, conversation: { select: { title: true, endUserName: true, client: { select: { name: true } } } } }, orderBy: { createdAt: "asc" } },
      },
    });
    if (!issue) throw notFound("Issue not found");
    const [messages, tasks, drafts] = await Promise.all([
      db.message.findMany({ where: { issueId: issue.id, workspaceId: a.workspaceId }, orderBy: { sentAt: "asc" }, take: 200 }),
      db.task.findMany({ where: { issueId: issue.id, workspaceId: a.workspaceId }, orderBy: { createdAt: "desc" }, include: { repository: { select: { fullName: true } }, pullRequests: true } }),
      db.draftReply.findMany({ where: { issueId: issue.id, workspaceId: a.workspaceId }, orderBy: { createdAt: "desc" } }),
    ]);
    const reporter = await reporterContext(db, issue);
    const people = reporter.people.length
      ? await db.contact.findMany({
          where: { workspaceId: a.workspaceId, source: issue.conversation.source, externalRef: { in: reporter.people.map((p) => p.ref) } },
          include: { client: true },
        })
      : [];
    const targetIds = [issue.id, ...tasks.map((t) => t.id), ...drafts.map((d) => d.id)];
    const timeline = await db.auditEvent.findMany({
      where: { workspaceId: a.workspaceId, targetId: { in: targetIds } },
      orderBy: { createdAt: "asc" },
      take: 300,
    });
    res.json({
      issue: {
        id: issue.id,
        status: issue.status,
        category: issue.category,
        severity: issue.severity,
        summary: issue.summary,
        triage: issue.triage,
        triageStatus: issue.triageStatus,
        suggestedRepoId: issue.suggestedRepoId,
        targetRepoId: issue.targetRepoId,
        systemId: issue.systemId,
        duplicateOf: issue.duplicateOf,
        duplicates: issue.duplicates.map((d) => ({
          id: d.id,
          summary: d.summary,
          status: d.status,
          from: d.conversation.client?.name ?? d.conversation.title ?? d.conversation.endUserName ?? null,
          createdAt: d.createdAt,
        })),
        reporters: 1 + issue.duplicates.length,
        firstReplyAt: issue.firstReplyAt,
        resolvedAt: issue.resolvedAt,
        fixedAt: issue.fixedAt,
        ticket: issue.trackerUrl ? { kind: issue.trackerKind, ref: issue.trackerRef, url: issue.trackerUrl } : null,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
      },
      conversation: {
        id: issue.conversation.id,
        source: issue.conversation.source,
        chatType: issue.conversation.chatType,
        title: issue.conversation.title,
        audience: issue.conversation.audience,
        client: issue.conversation.client ? { id: issue.conversation.client.id, name: issue.conversation.client.name } : null,
        endUserName: issue.conversation.endUserName,
        bot: issue.conversation.integration?.botUsername ?? issue.conversation.slack?.teamName ?? null,
        botActive: issue.conversation.shop ? issue.conversation.shop.status !== "removed" && issue.conversation.shop.chatEnabled : (issue.conversation.integration ?? issue.conversation.slack ?? issue.conversation.helpdesk ?? issue.conversation.whatsapp)?.status === "active",
        /** Helpdesk tickets: "Approve" posts a private note; the team replies from the helpdesk. */
        noteOnly: !!issue.conversation.helpdesk,
        /** WhatsApp in listen-only mode: replies go out from another channel, not from Fixloop. */
        listenOnly: !!issue.conversation.whatsapp?.listenOnly,
        /** WhatsApp: free-form replies only within 24 hours of the customer's last message. */
        replyWindowEndsAt: issue.conversation.whatsappIntegrationId && issue.conversation.lastInboundAt ? new Date(issue.conversation.lastInboundAt.getTime() + WHATSAPP_WINDOW_MS) : null,
        messages: messages.map((m) => ({ id: m.id, direction: m.direction, text: m.text, attachments: m.attachments, sentAt: m.sentAt, senderName: m.senderName, senderRef: m.senderRef })),
      },
      trust: { level: reporter.trust, client: reporter.client, customerRef: reporter.customer_ref, sharing: reporter.sharing },
      people: people.map(serializeContact),
      tasks: tasks.map(serializeTask),
      drafts: drafts.map(serializeDraft),
      timeline: timeline.map((e) => ({ action: e.action, actorType: e.actorType, targetType: e.targetType, createdAt: e.createdAt, metadata: e.metadata })),
    });
  });

  r.patch("/:id", async (req, res) => {
    const a = requireCan(req, "triage");
    const body = patchBody.parse(req.body);
    const issue = await db.issue.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!issue) throw notFound("Issue not found");
    if (body.targetRepoId) {
      const repo = await db.repository.findFirst({ where: { id: body.targetRepoId, workspaceId: a.workspaceId } });
      if (!repo) throw badRequest("Unknown repository");
    }
    if (body.systemId) {
      const system = await db.system.findFirst({ where: { id: body.systemId, workspaceId: a.workspaceId } });
      if (!system) throw badRequest("Unknown system");
    }
    const closing = (body.status === "resolved" || body.status === "closed") && issue.status !== body.status;
    const reopening = body.status === "open" && (issue.status === "resolved" || issue.status === "closed");
    const updated = await db.issue.update({
      where: { id: issue.id },
      data: {
        ...body,
        ...(closing ? { resolvedAt: issue.resolvedAt ?? new Date(), resolution: await resolutionText(db, issue.id) } : {}),
        ...(reopening ? { resolvedAt: null } : {}),
      },
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "issue.updated", targetType: "issue", targetId: issue.id, metadata: body });
    res.json({ issue: { id: updated.id, status: updated.status, targetRepoId: updated.targetRepoId, systemId: updated.systemId } });
  });

  // Join another open issue as a duplicate (issueId), or split it off again (null).
  // Send the issue to the team's tracker (Linear, Jira, GitHub Issues) with the findings.
  r.post("/:id/ticket", async (req, res) => {
    const a = requireCan(req, "triage");
    const { kind } = z.object({ kind: z.enum(["linear", "jira", "github"]) }).strict().parse(req.body);
    const ticket = await createTrackerTicket(deps, a.workspaceId, String(req.params.id), kind, a.userId);
    res.status(201).json({ ticket: { kind, ...ticket } });
  });

  r.post("/:id/join", async (req, res) => {
    const a = requireCan(req, "triage");
    const body = joinBody.parse(req.body);
    const issue = await db.issue.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!issue) throw notFound("Issue not found");
    if (body.issueId === null) {
      await db.issue.update({ where: { id: issue.id }, data: { duplicateOfId: null } });
      await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "issue.duplicate_split", targetType: "issue", targetId: issue.id, metadata: { from: issue.duplicateOfId } });
      res.json({ ok: true, reporters: 1 });
      return;
    }
    const primary = await db.issue.findFirst({ where: { id: body.issueId, workspaceId: a.workspaceId } });
    if (!primary || primary.id === issue.id) throw badRequest("Unknown issue");
    // One level only: join the issue the other one joined, and bring this one's own duplicates along.
    const target = primary.duplicateOfId ?? primary.id;
    if (target === issue.id) throw badRequest("That issue already joined this one");
    await db.issue.updateMany({ where: { duplicateOfId: issue.id }, data: { duplicateOfId: target } });
    const reporters = await joinIssue(db, issue.id, target, { type: "user", id: a.userId });
    res.json({ ok: true, reporters });
  });

  r.post("/:id/investigate", async (req, res) => {
    const a = requireCan(req, "investigate");
    const body = investigateBody.parse(req.body ?? {});
    const { task, created } = await startInvestigation(db, github, {
      workspaceId: a.workspaceId,
      issueId: String(req.params.id),
      actor: { type: "user", id: a.userId },
      nonce: body.requestId ?? randomToken(12),
      notes: body.notes,
    });
    res.status(created ? 201 : 200).json({ task: serializeTask(task), created });
  });

  r.post("/:id/fix", async (req, res) => {
    const a = requireCan(req, "fix");
    const body = fixBody.parse(req.body ?? {});
    const { task, created } = await startFix(db, github, {
      workspaceId: a.workspaceId,
      issueId: String(req.params.id),
      repositoryId: body.repositoryId,
      actor: { type: "user", id: a.userId },
      nonce: body.requestId ?? randomToken(12),
      notes: body.notes,
    });
    res.status(created ? 201 : 200).json({ task: serializeTask(task), created });
  });

  // "Who is this?": a support agent confirms which customer the reporter is.
  r.post("/:id/vouch", async (req, res) => {
    const a = requireCan(req, "directory");
    const { customerRef } = z.object({ customerRef: z.string().trim().min(1).max(200) }).strict().parse(req.body);
    const out = await vouchReporter(db, { workspaceId: a.workspaceId, issueId: String(req.params.id), userId: a.userId, customerRef });
    if (out.draft) await syncDraftCards(deps, out.draft.id).catch(() => undefined);
    res.json({ redrafted: out.redrafted, draft: out.draft ? serializeDraft(out.draft) : null });
  });

  // A human-written reply, e.g. when the investigation failed or wasn't needed.
  r.post("/:id/drafts", async (req, res) => {
    const a = requireCan(req, "reply");
    const body = draftBody.parse(req.body);
    const draft = await createManualDraft(db, a.workspaceId, String(req.params.id), body.body, a.userId);
    res.status(201).json({ draft: serializeDraft(draft) });
  });

  return r;
}
