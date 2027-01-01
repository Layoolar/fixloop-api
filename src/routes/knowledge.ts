import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { audit } from "../lib/audit.js";
import { notFound } from "../lib/errors.js";
import { CATEGORIES } from "../triage/schema.js";
import { SAVED_MINUTES, workspaceMetrics } from "../workspace/metrics.js";

const words = z.array(z.string().trim().min(1).max(60)).max(30);
const articleBody = z
  .object({ title: z.string().trim().min(1).max(200), body: z.string().trim().min(1).max(20_000), tags: words.optional() })
  .strict();
const playbookBody = z
  .object({
    name: z.string().trim().min(1).max(200),
    categories: z.array(z.enum(CATEGORIES)).max(10).optional(),
    keywords: words.optional(),
    steps: z.string().trim().min(1).max(5000),
    enabled: z.boolean().optional(),
  })
  .strict();

/** The team's own docs and playbooks, given to investigations (Brainstorm §6 "Better answers"). */
export function knowledgeRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;
  r.use(requireAuth(db));

  r.get("/articles", async (req, res) => {
    const a = auth(req);
    const articles = await db.knowledgeArticle.findMany({ where: { workspaceId: a.workspaceId }, orderBy: { updatedAt: "desc" } });
    res.json({ articles });
  });

  r.post("/articles", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const body = articleBody.parse(req.body);
    const article = await db.knowledgeArticle.create({ data: { workspaceId: a.workspaceId, title: body.title, body: body.body, tags: body.tags ?? [] } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "knowledge.created", targetType: "knowledge", targetId: article.id });
    res.status(201).json({ article });
  });

  r.patch("/articles/:id", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const body = articleBody.partial().strict().parse(req.body);
    const found = await db.knowledgeArticle.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!found) throw notFound("Article not found");
    const article = await db.knowledgeArticle.update({ where: { id: found.id }, data: body });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "knowledge.updated", targetType: "knowledge", targetId: found.id });
    res.json({ article });
  });

  r.delete("/articles/:id", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const gone = await db.knowledgeArticle.deleteMany({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!gone.count) throw notFound("Article not found");
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "knowledge.deleted", targetType: "knowledge", targetId: String(req.params.id) });
    res.json({ ok: true });
  });

  r.get("/playbooks", async (req, res) => {
    const a = auth(req);
    const playbooks = await db.playbook.findMany({ where: { workspaceId: a.workspaceId }, orderBy: { createdAt: "asc" } });
    res.json({ playbooks, categories: CATEGORIES });
  });

  r.post("/playbooks", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const body = playbookBody.parse(req.body);
    const playbook = await db.playbook.create({
      data: { workspaceId: a.workspaceId, name: body.name, steps: body.steps, categories: body.categories ?? [], keywords: body.keywords ?? [], enabled: body.enabled ?? true },
    });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "playbook.created", targetType: "playbook", targetId: playbook.id });
    res.status(201).json({ playbook });
  });

  r.patch("/playbooks/:id", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const body = playbookBody.partial().strict().parse(req.body);
    const found = await db.playbook.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!found) throw notFound("Playbook not found");
    const playbook = await db.playbook.update({ where: { id: found.id }, data: body });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "playbook.updated", targetType: "playbook", targetId: found.id });
    res.json({ playbook });
  });

  r.delete("/playbooks/:id", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const gone = await db.playbook.deleteMany({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!gone.count) throw notFound("Playbook not found");
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "playbook.deleted", targetType: "playbook", targetId: String(req.params.id) });
    res.json({ ok: true });
  });

  // How the team edited the agent's drafts: what the next investigations learn from (same-client rule applies there).
  r.get("/edits", async (req, res) => {
    const a = auth(req);
    const drafts = await db.draftReply.findMany({
      where: { workspaceId: a.workspaceId, status: "sent", kind: "reply", originalBody: { not: null } },
      orderBy: { sentAt: "desc" },
      take: 50,
      select: { id: true, issueId: true, originalBody: true, body: true, sentAt: true },
    });
    res.json({ edits: drafts.filter((d) => d.originalBody!.trim() !== d.body.trim()).slice(0, 20).map((d) => ({ id: d.id, issueId: d.issueId, before: d.originalBody, after: d.body, sentAt: d.sentAt })) });
  });

  return r;
}

/** Dashboard numbers. */
export function metricsRoutes(deps: AppDeps): Router {
  const r = Router();
  r.use(requireAuth(deps.db));
  r.get("/", async (req, res) => {
    const a = auth(req);
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    res.json({ metrics: await workspaceMetrics(deps.db, a.workspaceId, days), savedMinutes: SAVED_MINUTES });
  });
  return r;
}
