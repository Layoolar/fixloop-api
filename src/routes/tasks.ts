import { Router } from "express";
import { z } from "zod";
import type { AppDeps } from "../deps.js";
import { auth, requireAuth } from "../auth/middleware.js";
import { notFound } from "../lib/errors.js";
import { randomToken } from "../lib/crypto.js";
import { cancelTask, retryTask, serializeTask } from "../tasks/service.js";
import { startInvestigation } from "../tasks/investigate.js";

const listQuery = z.object({
  issueId: z.string().max(100).optional(),
  state: z.enum(["created", "dispatched", "running", "completed", "failed", "cancelled", "expired"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

const investigateBody = z
  .object({
    requestId: z.string().min(8).max(100).optional(),
    notes: z.string().max(2000).nullable().optional(),
  })
  .strict();

/** Jobs (Plan §13): list, detail, cancel, retry. */
export function taskRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, github } = deps;
  r.use(requireAuth(db));

  r.get("/", async (req, res) => {
    const a = auth(req);
    const q = listQuery.parse(req.query);
    const tasks = await db.task.findMany({
      where: { workspaceId: a.workspaceId, issueId: q.issueId, state: q.state },
      orderBy: { createdAt: "desc" },
      take: q.limit,
      include: { repository: { select: { fullName: true } } },
    });
    res.json({ tasks: tasks.map(serializeTask) });
  });

  r.get("/:id", async (req, res) => {
    const a = auth(req);
    const task = await db.task.findFirst({
      where: { id: String(req.params.id), workspaceId: a.workspaceId },
      include: {
        repository: { select: { fullName: true } },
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
    const a = auth(req);
    res.json({ task: serializeTask(await cancelTask(db, a.workspaceId, String(req.params.id), a.userId)) });
  });

  r.post("/:id/retry", async (req, res) => {
    const a = auth(req);
    res.json({ task: serializeTask(await retryTask(db, github, a.workspaceId, String(req.params.id), a.userId)) });
  });

  return r;
}

/** Issue actions that start tasks. Inbox and detail routes join this router in Phase 7. */
export function issueTaskRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, github } = deps;
  r.use(requireAuth(db));

  r.post("/:id/investigate", async (req, res) => {
    const a = auth(req);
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

  return r;
}
