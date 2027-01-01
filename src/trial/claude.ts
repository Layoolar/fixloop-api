import type { Request, Response } from "express";
import type { Config } from "../config.js";
import { trialEnabled } from "../config.js";
import type { AppDeps } from "../deps.js";
import type { Db } from "../db.js";
import { GitHubError } from "../integrations/github/client.js";
import { audit } from "../lib/audit.js";
import { decrypt, encrypt, randomToken, sha256 } from "../lib/crypto.js";
import { HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { sealForGitHub } from "../lib/seal.js";
import { startTestWhenReady } from "../setup/auto.js";

// Trial Claude (Easy setup phase 6 / Checklist phase 26). A trial workspace has no Claude key yet.
// A pass is saved in its GitHub as FIXLOOP_PROXY_TOKEN. Each job swaps that pass, together with
// GitHub's proof of the run (the OIDC exchange), for a key that works for that job only and only
// while it runs. Claude Code in the runner calls our proxy with that key; we forward the call to
// Anthropic with our own key and count tokens. Prompts and outputs are never stored or logged.

export const PASS_SECRET = "FIXLOOP_PROXY_TOKEN";
const PASS_PREFIX = "flpass_";
const MODEL_TOKEN_PREFIX = "flmt_";
const DAY = 24 * 3600_000;

type TrialConfig = Pick<Config, "TRIAL_ANTHROPIC_API_KEY" | "TRIAL_DAYS" | "TRIAL_TOKEN_LIMIT" | "TRIAL_JOB_TOKEN_LIMIT" | "ANTHROPIC_UPSTREAM_URL">;

/** Tokens counted against the limits: cache reads cost about a tenth. */
export const weighted = (u: { inputTokens: number; outputTokens: number; cacheWriteTokens: number; cacheReadTokens: number }) =>
  u.inputTokens + u.outputTokens + u.cacheWriteTokens + Math.ceil(u.cacheReadTokens / 10);

async function usedTokens(db: Db, where: { workspaceId: string } | { attemptId: string }): Promise<number> {
  const s = await db.modelUsage.aggregate({ where, _sum: { inputTokens: true, outputTokens: true, cacheWriteTokens: true, cacheReadTokens: true } });
  return weighted({ inputTokens: s._sum.inputTokens ?? 0, outputTokens: s._sum.outputTokens ?? 0, cacheWriteTokens: s._sum.cacheWriteTokens ?? 0, cacheReadTokens: s._sum.cacheReadTokens ?? 0 });
}

export interface TrialStatus {
  /** This server offers a trial. */
  offered: boolean;
  /** The workspace can start it (offered and never started). */
  available: boolean;
  active: boolean;
  startedAt: Date | null;
  endsAt: Date | null;
  daysLeft: number | null;
  usedTokens: number;
  limitTokens: number;
  /** Why it stopped, when it did. */
  ended: "time" | "tokens" | null;
}

export async function trialStatus(db: Db, config: TrialConfig, workspaceId: string, now = new Date()): Promise<TrialStatus> {
  const ws = await db.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { trialStartedAt: true } });
  const offered = trialEnabled(config);
  const startedAt = ws.trialStartedAt;
  const endsAt = startedAt ? new Date(startedAt.getTime() + config.TRIAL_DAYS * DAY) : null;
  const used = startedAt ? await usedTokens(db, { workspaceId }) : 0;
  const ended = !startedAt ? null : endsAt!.getTime() <= now.getTime() ? "time" : used >= config.TRIAL_TOKEN_LIMIT ? "tokens" : null;
  return {
    offered,
    available: offered && !startedAt,
    active: offered && !!startedAt && !ended,
    startedAt,
    endsAt,
    daysLeft: endsAt && !ended ? Math.max(0, Math.ceil((endsAt.getTime() - now.getTime()) / DAY)) : startedAt ? 0 : config.TRIAL_DAYS,
    usedTokens: used,
    limitTokens: config.TRIAL_TOKEN_LIMIT,
    ended,
  };
}

/**
 * Starts the trial (the first time) and saves the pass into a repo's GitHub secrets, sealed on
 * our side. The pass never goes to the browser.
 */
export async function useTrial(deps: Pick<AppDeps, "db" | "github" | "config">, who: { workspaceId: string; userId: string }, repositoryId: string) {
  const { db, github, config } = deps;
  const status = await trialStatus(db, config, who.workspaceId);
  if (!status.offered) throw new HttpError(409, "trial_unavailable", "The trial isn't offered here. Add your own Claude key.");
  if (status.startedAt && !status.active) throw new HttpError(409, "trial_over", "Your trial has ended. Add your own Claude key to keep going.");
  const repo = await db.repository.findFirst({ where: { id: repositoryId, workspaceId: who.workspaceId, enabled: true, installation: { status: "active" } }, include: { installation: true } });
  if (!repo) throw notFound();

  const ws = await db.workspace.findUniqueOrThrow({ where: { id: who.workspaceId }, select: { trialPassEnc: true } });
  const pass = ws.trialPassEnc ? decrypt(ws.trialPassEnc) : `${PASS_PREFIX}${randomToken(32)}`;
  const inst = Number(repo.installation.installationId);
  try {
    const key = await github.getSecretsPublicKey(inst, repo.fullName);
    await github.putSecret(inst, repo.fullName, PASS_SECRET, await sealForGitHub(pass, key.key), key.keyId);
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) throw new HttpError(409, "secrets_permission_missing", "GitHub didn't allow saving secrets. Accept the new permission on GitHub, or add your own Claude key.");
    throw err;
  }
  if (!ws.trialPassEnc) {
    await db.workspace.update({ where: { id: who.workspaceId }, data: { trialStartedAt: status.startedAt ?? new Date(), trialPassHash: sha256(pass), trialPassEnc: encrypt(pass) } });
    await audit(db, { workspaceId: who.workspaceId, actorType: "user", actorId: who.userId, action: "trial.started", targetType: "workspace", targetId: who.workspaceId, metadata: { days: config.TRIAL_DAYS } });
  }
  await audit(db, { workspaceId: who.workspaceId, actorType: "user", actorId: who.userId, action: "github.secret_saved", targetType: "repository", targetId: repo.id, metadata: { name: PASS_SECRET } });
  await startTestWhenReady(deps, repo, { claudeSaved: true, actor: { type: "user", id: who.userId } });
  return trialStatus(db, config, who.workspaceId);
}

/**
 * Called right after a job's OIDC exchange when it sent a pass. Returns a key for this job only
 * (it stops working when the job ends or after the job token's lifetime), or why not.
 */
export async function issueModelToken(
  db: Db,
  config: TrialConfig,
  taskId: string,
  attemptNumber: number,
  pass: string,
  expiresAt: Date,
): Promise<{ modelToken: string } | { modelError: string }> {
  const task = await db.task.findUniqueOrThrow({ where: { id: taskId }, select: { workspaceId: true } });
  const ws = await db.workspace.findFirst({ where: { id: task.workspaceId, trialPassHash: sha256(pass) }, select: { id: true } });
  if (!ws) return { modelError: "The FIXLOOP_PROXY_TOKEN secret doesn't belong to this workspace. Turn on the trial again on the Setup page, or add your own Claude key." };
  const status = await trialStatus(db, config, ws.id);
  if (!status.active) {
    return { modelError: status.offered ? "Your Chattaloop trial has ended. Add your own Claude key (ANTHROPIC_API_KEY) on the Setup page to keep going." : "Trial Claude isn't offered any more. Add your own Claude key on the Setup page." };
  }
  const modelToken = `${MODEL_TOKEN_PREFIX}${randomToken(32)}`;
  await db.taskAttempt.update({ where: { taskId_number: { taskId, number: attemptNumber } }, data: { modelTokenHash: sha256(modelToken), modelTokenExpiresAt: expiresAt } });
  return { modelToken };
}

/** Anthropic-shaped error, so Claude Code shows the message. */
function fail(res: Response, status: number, type: string, message: string) {
  res.status(status).json({ type: "error", error: { type, message } });
}

const ALLOWED_PATHS = new Set(["/v1/messages", "/v1/messages/count_tokens"]);

/** Reads token counts out of a response as it streams by (SSE or one JSON body). */
class UsageMeter {
  input = 0;
  output = 0;
  cacheWrite = 0;
  cacheRead = 0;
  model = "";
  private pending = "";
  private json = "";

  constructor(private readonly streaming: boolean) {}

  push(chunk: string) {
    if (!this.streaming) {
      // A non-streamed answer is one JSON object; keep at most 4 MB of it to read its usage.
      if (this.json.length < 4_000_000) this.json += chunk;
      return;
    }
    this.pending += chunk;
    const lines = this.pending.split("\n");
    this.pending = lines.pop() ?? "";
    for (const line of lines) if (line.startsWith("data:")) this.event(line.slice(5).trim());
  }

  end() {
    if (this.streaming) {
      if (this.pending.startsWith("data:")) this.event(this.pending.slice(5).trim());
      return;
    }
    try {
      const j = JSON.parse(this.json) as { model?: string; usage?: Record<string, number>; input_tokens?: number };
      if (j.usage) this.take(j.usage);
      if (j.model) this.model = j.model;
    } catch {
      /* not JSON (an error page): nothing to count */
    }
  }

  private take(u: Record<string, number>) {
    if (typeof u.input_tokens === "number") this.input = u.input_tokens;
    if (typeof u.output_tokens === "number") this.output = u.output_tokens;
    if (typeof u.cache_creation_input_tokens === "number") this.cacheWrite = u.cache_creation_input_tokens;
    if (typeof u.cache_read_input_tokens === "number") this.cacheRead = u.cache_read_input_tokens;
  }

  private event(data: string) {
    if (!data.includes("usage")) return;
    try {
      const e = JSON.parse(data) as { type?: string; message?: { model?: string; usage?: Record<string, number> }; usage?: Record<string, number> };
      if (e.type === "message_start" && e.message?.usage) {
        this.take(e.message.usage);
        if (e.message.model) this.model = e.message.model;
      } else if (e.type === "message_delta" && e.usage) {
        this.take(e.usage);
      }
    } catch {
      /* partial or odd line */
    }
  }
}

/**
 * The model proxy: POST /api/model/v1/messages (and count_tokens). The request body is passed to
 * Anthropic as bytes and the answer streamed back; only token counts are kept.
 */
export async function proxyModelCall(deps: Pick<AppDeps, "db" | "config" | "modelFetch">, req: Request, res: Response): Promise<void> {
  const { db, config } = deps;
  if (!ALLOWED_PATHS.has(req.path)) return fail(res, 404, "not_found_error", "Only the Messages API is available through the trial.");
  if (!trialEnabled(config)) return fail(res, 403, "permission_error", "Trial Claude isn't offered here.");
  const key = req.get("x-api-key") ?? /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "")?.[1] ?? "";
  if (!key.startsWith(MODEL_TOKEN_PREFIX)) return fail(res, 401, "authentication_error", "This key isn't a trial key.");
  const attempt = await db.taskAttempt.findUnique({ where: { modelTokenHash: sha256(key) }, include: { task: { select: { id: true, workspaceId: true, state: true } } } });
  const now = new Date();
  if (!attempt || attempt.state !== "running" || !attempt.modelTokenExpiresAt || attempt.modelTokenExpiresAt <= now || attempt.task.state !== "running") {
    return fail(res, 401, "authentication_error", "This trial key has expired: it only works while its job runs.");
  }
  const status = await trialStatus(db, config, attempt.task.workspaceId, now);
  if (!status.active) return fail(res, 403, "permission_error", "Your Chattaloop trial has ended. Add your own Claude key on the Setup page.");
  if ((await usedTokens(db, { attemptId: attempt.id })) >= config.TRIAL_JOB_TOKEN_LIMIT) return fail(res, 429, "rate_limit_error", "This job used its share of the trial. Narrow the question down and try again.");

  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  let parsed: { model?: unknown; stream?: unknown };
  try {
    parsed = JSON.parse(body.toString("utf8")) as { model?: unknown; stream?: unknown };
  } catch {
    return fail(res, 400, "invalid_request_error", "The request body isn't JSON.");
  }
  if (typeof parsed.model !== "string" || !/^claude-[a-z0-9.-]{1,60}$/.test(parsed.model)) return fail(res, 400, "invalid_request_error", "Only Claude models are available.");

  const headers: Record<string, string> = { "content-type": "application/json", "x-api-key": config.TRIAL_ANTHROPIC_API_KEY, "anthropic-version": req.get("anthropic-version") ?? "2023-06-01" };
  const beta = req.get("anthropic-beta");
  if (beta) headers["anthropic-beta"] = beta;
  const upstream = `${config.ANTHROPIC_UPSTREAM_URL.replace(/\/+$/, "")}${req.path}${req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : ""}`;
  let up: globalThis.Response;
  try {
    up = await (deps.modelFetch ?? fetch)(upstream, { method: "POST", headers, body, signal: AbortSignal.timeout(15 * 60_000) });
  } catch (err) {
    logger.warn({ err: { message: (err as Error).message } }, "trial model proxy: upstream unreachable");
    return fail(res, 502, "api_error", "Couldn't reach Claude. Try again.");
  }

  res.status(up.status);
  for (const h of ["content-type", "request-id", "retry-after", "anthropic-ratelimit-requests-remaining"]) {
    const v = up.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  const counting = req.path === "/v1/messages" && up.ok;
  const meter = new UsageMeter(parsed.stream === true || (up.headers.get("content-type") ?? "").includes("text/event-stream"));
  const decoder = new TextDecoder();
  if (up.body) {
    const reader = up.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
      if (counting) meter.push(decoder.decode(value, { stream: true }));
    }
  }
  res.end();
  if (!counting) return;
  meter.end();
  await db.modelUsage.create({
    data: {
      workspaceId: attempt.task.workspaceId,
      taskId: attempt.task.id,
      attemptId: attempt.id,
      model: (meter.model || parsed.model).slice(0, 80),
      inputTokens: meter.input,
      outputTokens: meter.output,
      cacheWriteTokens: meter.cacheWrite,
      cacheReadTokens: meter.cacheRead,
    },
  });
}
