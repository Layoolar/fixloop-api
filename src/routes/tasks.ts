import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { requireCan } from "../auth/roles.js";
import { notFound } from "../lib/errors.js";
import { cancelTask, retryTask, serializeTask } from "../tasks/service.js";

const listQuery = z.object({
  issueId: z.string().max(100).optional(),
  state: z.enum(["created", "dispatched", "running", "completed", "failed", "cancelled", "expired"]).optional(),
  type: z.enum(["investigate", "fix", "connection_test", "db_setup"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  before: z.coerce.date().optional(),
});

/** Jobs (Plan §13): list, detail, cancel, retry. */
export function taskRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, github } = deps;
  r.use(requireAuth(db));

  r.get("/", async (req, res) => {
    const a = auth(req);
    const q = listQuery.parse(req.query);
    const tasks = await db.task.findMany({
      where: { workspaceId: a.workspaceId, issueId: q.issueId, state: q.state, type: q.type, ...(q.before ? { createdAt: { lt: q.before } } : {}) },
      orderBy: { createdAt: "desc" },
      take: q.limit,
      include: { repository: { select: { fullName: true } }, issue: { select: { summary: true } }, attempts: { orderBy: { number: "desc" }, take: 1, select: { githubRunUrl: true } } },
    });
    res.json({ tasks: tasks.map((t) => ({ ...serializeTask(t), issueSummary: t.issue?.summary ?? null, runUrl: t.attempts[0]?.githubRunUrl ?? null })) });
  });

  r.get("/:id", async (req, res) => {
    const a = auth(req);
    const task = await db.task.findFirst({
      where: { id: String(req.params.id), workspaceId: a.workspaceId },
      include: {
        repository: { select: { fullName: true } },
        pullRequests: true,
        attempts: { orderBy: { number: "asc" } },
        events: { orderBy: { createdAt: "asc" }, take: 500 },
      },
    });
    if (!task) throw notFound("Task not found");
    res.json({
      task: serializeTask(task),
      attempts: task.attempts.map((x) => ({
        number: x.number,
        state: x.state,
        runUrl: x.githubRunUrl,
        dispatchedAt: x.dispatchedAt,
        claimedAt: x.claimedAt,
        finishedAt: x.finishedAt,
      })),
      events: task.events.map((e) => ({ type: e.type, message: e.message, createdAt: e.createdAt })),
    });
  });

  r.post("/:id/cancel", async (req, res) => {
    const a = requireCan(req, "investigate");
    res.json({ task: serializeTask(await cancelTask(db, a.workspaceId, String(req.params.id), a.userId)) });
  });

  r.post("/:id/retry", async (req, res) => {
    const a = requireCan(req, "investigate");
    res.json({ task: serializeTask(await retryTask(db, github, a.workspaceId, String(req.params.id), a.userId)) });
  });

  return r;
}
