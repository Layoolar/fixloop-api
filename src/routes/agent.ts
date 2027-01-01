import { Router } from "express";
import type { AppDeps } from "../deps.js";
import { unauthorized } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { eventBody, exchangeBody, resultBody } from "../tasks/contract.js";
import { alertTaskFinished } from "../integrations/telegram/team.js";
import { continueInvestigation } from "../tasks/investigate.js";
import { finishDbSetup } from "../setup/db-setup.js";
import { issueModelToken } from "../trial/claude.js";
import { authenticateJobToken, buildTaskPayload, exchangeJobToken, recordEvent, recordResult } from "../tasks/runner.js";

/** Runner endpoints (Plan §13). No session: OIDC for the exchange, a job token for the rest. */
export function agentRoutes(deps: AppDeps): Router {
  const r = Router();
  const { db, config } = deps;

  r.post("/exchange", async (req, res) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "");
    if (!match?.[1]) throw unauthorized("Missing OIDC token");
    let claims;
    try {
      claims = await deps.oidc.verify(match[1]);
    } catch (err) {
      logger.warn({ err: { message: (err as Error).message } }, "oidc verification failed");
      throw unauthorized("OIDC token is invalid", "oidc_invalid");
    }
    const body = exchangeBody.parse(req.body);
    const { token, expiresAt } = await exchangeJobToken(db, claims, body);
    // Trial Claude: the pass alone is useless; with this run's proof it becomes a key for this job.
    const model = body.proxyPass ? await issueModelToken(db, config, body.taskId, body.attempt, body.proxyPass, expiresAt) : {};
    res.json({ token, expiresAt, ...model });
  });

  r.get("/tasks/:id", async (req, res) => {
    const ctx = await authenticateJobToken(db, req.get("authorization"), String(req.params.id));
    res.json(await buildTaskPayload(db, config.PUBLIC_APP_URL, ctx));
  });

  r.post("/tasks/:id/events", async (req, res) => {
    const ctx = await authenticateJobToken(db, req.get("authorization"), String(req.params.id));
    const body = eventBody.parse(req.body);
    res.json(await recordEvent(db, ctx, body));
  });

  r.post("/tasks/:id/result", async (req, res) => {
    const ctx = await authenticateJobToken(db, req.get("authorization"), String(req.params.id));
    const body = resultBody.parse(req.body);
    const out = await recordResult(db, ctx, body, req.rawBody?.length ?? 0);
    if (!out.duplicate) {
      deps.onTaskFinished?.(ctx.task.id);
      if (ctx.task.type === "db_setup") await finishDbSetup(deps, ctx.task.id);
      await continueInvestigation(db, deps.github, ctx.task.id);
      await alertTaskFinished(deps, ctx.task.id);
    }
    res.json(out);
  });

  return r;
}
