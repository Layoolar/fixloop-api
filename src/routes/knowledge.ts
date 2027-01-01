import express, { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { audit } from "../lib/audit.js";
import { badRequest, conflict, HttpError, notFound } from "../lib/errors.js";
import { CrawlError, realCrawlIo } from "../knowledge/crawl.js";
import { FILE_MAX_BYTES, ImportError, importFile, startSiteImport } from "../knowledge/import.js";
import { SHOP_SOURCE } from "../shops/sync.js";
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

const FROM_SHOP = "This comes from your shop. Change it in WordPress and it updates here.";

/** The team's own docs and playbooks, given to investigations (Brainstorm §6 "Better answers"). */
export function knowledgeRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db } = deps;
  r.use(requireAuth(db));

  r.get("/articles", async (req, res) => {
    const a = auth(req);
    // A shop's products can be thousands; the page shows how many, not each one.
    const products = { source: SHOP_SOURCE, sourceRef: { startsWith: "product:" } };
    const [articles, shopProducts] = await Promise.all([
      db.knowledgeArticle.findMany({ where: { workspaceId: a.workspaceId, NOT: products }, orderBy: { updatedAt: "desc" } }),
      db.knowledgeArticle.count({ where: { workspaceId: a.workspaceId, ...products } }),
    ]);
    res.json({ articles, shopProducts });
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
    if (found.source === SHOP_SOURCE) throw conflict(FROM_SHOP, "from_shop");
    const article = await db.knowledgeArticle.update({ where: { id: found.id }, data: body });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "knowledge.updated", targetType: "knowledge", targetId: found.id });
    res.json({ article });
  });

  r.delete("/articles/:id", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const found = await db.knowledgeArticle.findFirst({ where: { id: String(req.params.id), workspaceId: a.workspaceId } });
    if (!found) throw notFound("Article not found");
    if (found.source === SHOP_SOURCE) throw conflict(FROM_SHOP, "from_shop");
    await db.knowledgeArticle.delete({ where: { id: found.id } });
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

  // ---- Import: website, files and FAQs (Easy-Setup-Plan §3 Level 1, step 3) ----

  const siteView = (w: { siteUrl: string | null; siteStatus: string | null; siteCrawledAt: Date | null; sitePages: number | null; siteError: string | null }) => ({
    url: w.siteUrl,
    status: w.siteStatus ?? "idle",
    crawledAt: w.siteCrawledAt,
    pages: w.sitePages,
    error: w.siteError,
  });

  r.get("/site", async (req, res) => {
    const a = auth(req);
    const w = await db.workspace.findUniqueOrThrow({ where: { id: a.workspaceId } });
    res.json({ site: siteView(w) });
  });

  // Reads the public pages of a website into Knowledge; again later to refresh them.
  r.post("/site", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const { url } = z.object({ url: z.string().trim().min(3).max(500) }).strict().parse(req.body);
    let started: string;
    try {
      started = await startSiteImport({ db, queue: deps.queue, crawlIo: deps.crawlIo ?? realCrawlIo }, a.workspaceId, a.userId, url);
    } catch (err) {
      if (err instanceof CrawlError) throw badRequest(err.message, err.code);
      if (err instanceof ImportError) throw new HttpError(409, err.code, err.message);
      throw err;
    }
    res.status(202).json({ site: siteView({ siteUrl: started, siteStatus: "crawling", siteCrawledAt: new Date(), sitePages: null, siteError: null }) });
  });

  // A PDF, Word or text file sent as the raw body; its name is in the query.
  r.post(
    "/files",
    // Role first, so a viewer's upload isn't even read.
    (req, _res, next) => {
      requireCan(req, "knowledge");
      next();
    },
    express.raw({ type: () => true, limit: FILE_MAX_BYTES }),
    async (req, res) => {
    const a = requireCan(req, "knowledge");
    const { name } = z.object({ name: z.string().trim().min(1).max(200) }).parse(req.query);
    const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      const articles = await importFile(db, a.workspaceId, a.userId, name, req.get("content-type") ?? undefined, data);
      res.status(201).json({ articles: articles.map((x) => ({ id: x.id, title: x.title })) });
    } catch (err) {
      if (err instanceof ImportError) throw badRequest(err.message, err.code);
      throw err;
    }
  },
  );

  // A typed question and answer.
  r.post("/faqs", async (req, res) => {
    const a = requireCan(req, "knowledge");
    const body = z.object({ question: z.string().trim().min(3).max(200), answer: z.string().trim().min(1).max(5000) }).strict().parse(req.body);
    const article = await db.knowledgeArticle.create({ data: { workspaceId: a.workspaceId, title: body.question, body: body.answer, source: "faq", tags: ["faq"] } });
    await audit(db, { workspaceId: a.workspaceId, actorType: "user", actorId: a.userId, action: "knowledge.created", targetType: "knowledge", targetId: article.id, metadata: { source: "faq" } });
    res.status(201).json({ article });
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
