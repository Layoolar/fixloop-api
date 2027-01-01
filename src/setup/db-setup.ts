import type { Repository, Task } from "@prisma/client";
import type { Prisma } from "@prisma/client";
import type { AppDeps } from "../deps.js";
import { GitHubError } from "../integrations/github/client.js";
import { audit } from "../lib/audit.js";
import { randomToken } from "../lib/crypto.js";
import { badRequest, conflict, HttpError } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { createTask, dispatchTask } from "../tasks/service.js";
import { startConnectionTest } from "./auto.js";
import { looksSealed } from "./secrets.js";

// Database without SQL (Easy-Setup-Plan §4.3). The customer saves their owner database URL once
// as FIXLOOP_DB_OWNER_URL (sealed in the browser). A db_setup job in their own runner makes a
// read-only login and seals its URL with the repo's key; we relay the sealed text to GitHub as
// FIXLOOP_DATABASE_URL and delete the owner secret, whatever the outcome. We never see either URL.

export const OWNER_SECRET = "FIXLOOP_DB_OWNER_URL";
export const DATABASE_SECRET = "FIXLOOP_DATABASE_URL";

type Deps = Pick<AppDeps, "db" | "github">;
type RepoWithInstall = Repository & { installation: { installationId: bigint | number | string } };

const inst = (repo: RepoWithInstall) => Number(repo.installation.installationId);
const ACTIVE = ["created", "dispatched", "running"] as const;

/** Starts the job. Needs the Secrets permission and a saved owner URL. */
export async function startDbSetup(deps: Deps, repo: RepoWithInstall, actor: { type: "user"; id: string }, schemas: string[] = ["public"]): Promise<Task> {
  const { db, github } = deps;
  if (!repo.isInvestigationHome) throw badRequest("Set this repo as the main app first: the database belongs to it.", "not_home");
  let key: { keyId: string; key: string };
  let names: string[];
  try {
    [key, names] = await Promise.all([github.getSecretsPublicKey(inst(repo), repo.fullName), github.listSecretNames(inst(repo), repo.fullName)]);
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) throw new HttpError(409, "secrets_permission_missing", "GitHub didn't allow saving secrets. Accept the new permission on GitHub, or use the SQL way.");
    throw err;
  }
  if (!names.includes(OWNER_SECRET)) throw badRequest("Save the database address first.", "owner_url_missing");
  const active = await db.task.count({ where: { repositoryId: repo.id, type: "db_setup", state: { in: [...ACTIVE] } } });
  if (active) throw conflict("The database is already being set up.", "already_running");

  const { task } = await createTask(db, {
    workspaceId: repo.workspaceId,
    repositoryId: repo.id,
    type: "db_setup",
    idempotencyKey: `${repo.id}:db_setup:${randomToken(12)}`,
    instructions: { kind: "db_setup", public_key: key.key, key_id: key.keyId, schemas },
    actor,
  });
  return dispatchTask(db, github, task.id, actor);
}

async function deleteOwnerSecret(deps: Deps, task: Task, repo: RepoWithInstall): Promise<boolean> {
  try {
    await deps.github.deleteSecret(inst(repo), repo.fullName, OWNER_SECRET);
  } catch (err) {
    if (!(err instanceof GitHubError && err.status === 404)) {
      logger.warn({ repo: repo.fullName, err: { message: (err as Error).message } }, "could not delete the owner database secret");
      return false;
    }
  }
  await audit(deps.db, { workspaceId: task.workspaceId, actorType: "system", action: "github.secret_deleted", targetType: "repository", targetId: repo.id, metadata: { name: OWNER_SECRET, taskId: task.id } });
  return true;
}

/**
 * After a db_setup task ends (any way): saves the sealed read-only URL when there is one, then
 * deletes the owner secret and starts a connection test. Idempotent; never throws.
 */
export async function finishDbSetup(deps: Deps, taskId: string): Promise<void> {
  const { db, github } = deps;
  try {
    const task = await db.task.findUnique({ where: { id: taskId }, include: { repository: { include: { installation: true } } } });
    if (!task || task.type !== "db_setup" || (ACTIVE as readonly string[]).includes(task.state)) return;
    const result = (task.result ?? {}) as Record<string, unknown>;
    if (result.owner_secret_deleted === true) return;
    const repo = task.repository as RepoWithInstall;
    const out: Record<string, unknown> = { ...result };
    delete out.sealed_database_url;

    let saved = false;
    if (task.state === "completed") {
      const sealed = typeof result.sealed_database_url === "string" ? result.sealed_database_url : "";
      const keyId = typeof result.key_id === "string" ? result.key_id : "";
      if (!looksSealed(sealed) || !keyId) {
        out.save_error = "The job's answer was not a sealed value, so nothing was saved.";
      } else {
        try {
          await github.putSecret(inst(repo), repo.fullName, DATABASE_SECRET, sealed, keyId);
          saved = true;
          await audit(db, { workspaceId: task.workspaceId, actorType: "system", action: "github.secret_saved", targetType: "repository", targetId: repo.id, metadata: { name: DATABASE_SECRET, taskId, role: result.role ?? null } });
        } catch (err) {
          out.save_error = err instanceof GitHubError && err.status === 422 ? "GitHub refused the sealed value (the repo's key changed). Run it again." : "GitHub didn't allow saving the secret.";
        }
      }
      out.saved = saved;
    }
    out.owner_secret_deleted = await deleteOwnerSecret(deps, task, repo);
    await db.task.update({ where: { id: taskId }, data: { result: out as Prisma.InputJsonValue } });

    if (saved) {
      const { installation: _i, ...plain } = repo;
      await startConnectionTest(deps, plain as Repository, { type: "system" }).catch((err: Error) =>
        logger.warn({ repo: repo.fullName, err: { message: err.message } }, "connection test after db setup failed to start"),
      );
    }
  } catch (err) {
    logger.warn({ taskId, err: { message: (err as Error).message } }, "finishDbSetup failed");
  }
}

/** Sweeper: ended db_setup jobs whose owner secret is still there (expired, or a failed delete). */
export async function cleanupDbSetups(deps: Deps, now = new Date()): Promise<number> {
  const recent = await deps.db.task.findMany({
    where: { type: "db_setup", state: { in: ["completed", "failed", "expired", "cancelled"] }, finishedAt: { gt: new Date(now.getTime() - 3 * 24 * 3600_000) } },
    select: { id: true, result: true },
    take: 50,
  });
  let n = 0;
  for (const t of recent) {
    if ((t.result as { owner_secret_deleted?: unknown } | null)?.owner_secret_deleted === true) continue;
    await finishDbSetup(deps, t.id);
    n += 1;
  }
  return n;
}

/** Sweeper helper for "Connect Supabase" sign-ins past their 20 minutes. */
export async function deleteExpiredSessions(deps: Pick<AppDeps, "db">, now = new Date()): Promise<number> {
  return (await deps.db.setupOAuthSession.deleteMany({ where: { expiresAt: { lt: now } } })).count;
}

/** The latest db_setup of a repo, for the page. */
export async function dbSetupStatus(deps: Pick<AppDeps, "db">, repositoryId: string) {
  const t = await deps.db.task.findFirst({ where: { repositoryId, type: "db_setup" }, orderBy: { createdAt: "desc" } });
  if (!t) return null;
  const r = (t.result ?? {}) as { saved?: boolean; save_error?: string; role?: string; schemas?: string[]; checks?: Array<{ name: string; ok: boolean; detail: string }> };
  const state = (ACTIVE as readonly string[]).includes(t.state) ? "working" : t.state === "completed" && r.saved ? "done" : t.state === "completed" && r.saved === undefined ? "saving" : "failed";
  return {
    taskId: t.id,
    state,
    role: r.role ?? null,
    schemas: r.schemas ?? [],
    checks: r.checks ?? [],
    error: state === "failed" ? (r.save_error ?? t.failureSummary ?? "The job stopped before it finished.") : null,
    finishedAt: t.finishedAt,
  };
}
