import { randomBytes } from "node:crypto";
import type { Repository } from "@prisma/client";
import type { Config } from "../config.js";
import type { AppDeps } from "../deps.js";
import { GitHubError } from "../integrations/github/client.js";
import { createSupabaseClient, SUPABASE_API, type SupabaseApi } from "../integrations/supabase/client.js";
import { audit } from "../lib/audit.js";
import { decrypt } from "../lib/crypto.js";
import { badRequest, HttpError, notFound } from "../lib/errors.js";
import { logger } from "../lib/logger.js";
import { sealForGitHub } from "../lib/seal.js";
import { startConnectionTest } from "./auto.js";
import { DATABASE_SECRET } from "./db-setup.js";

// "Connect Supabase" (Easy-Setup-Plan §4.3): the customer signs in to Supabase and picks a project.
// We run the SQL that makes a read-only login, seal its URL with the repo's key and save it to
// GitHub. The URL exists on our server only in memory for that one request; the Supabase sign-in
// is kept encrypted for at most 20 minutes, then deleted.

export const SESSION_MS = 20 * 60_000;
const ROLE_PREFIX = "chattaloop_readonly";

export const supabaseRedirectUri = (c: Pick<Config, "PUBLIC_API_URL">) => `${c.PUBLIC_API_URL}/api/supabase/callback`;

export function supabaseAuthorizeUrl(c: Pick<Config, "PUBLIC_API_URL" | "SUPABASE_OAUTH_CLIENT_ID">, state: string): string {
  const q = new URLSearchParams({ client_id: c.SUPABASE_OAUTH_CLIENT_ID, redirect_uri: supabaseRedirectUri(c), response_type: "code", state });
  return `${SUPABASE_API}/v1/oauth/authorize?${q.toString()}`;
}

export const supabaseApi = (deps: Pick<AppDeps, "supabase">): SupabaseApi => deps.supabase ?? createSupabaseClient();

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** The SQL that makes a SELECT-only login. Default privileges cover tables the app's owner (postgres) makes later. */
export function readOnlySql(role: string, password: string, schemas: string[]): string {
  const r = ident(role);
  const lines = [`CREATE ROLE ${r} LOGIN PASSWORD '${password.replace(/'/g, "''")}' CONNECTION LIMIT 5;`, `GRANT CONNECT ON DATABASE postgres TO ${r};`];
  for (const s of schemas) {
    lines.push(`GRANT USAGE ON SCHEMA ${ident(s)} TO ${r};`, `GRANT SELECT ON ALL TABLES IN SCHEMA ${ident(s)} TO ${r};`, `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA ${ident(s)} GRANT SELECT ON TABLES TO ${r};`);
  }
  lines.push(`ALTER ROLE ${r} SET default_transaction_read_only = on;`, `ALTER ROLE ${r} SET statement_timeout = '30s';`);
  // Row-level security hides rows from logins without a rule. BYPASSRLS keeps the login read-only
  // but lets it see what the owner sees; if the project doesn't allow it, the rest still applies.
  lines.push(`DO $$ BEGIN EXECUTE 'ALTER ROLE ${r.replace(/'/g, "''")} BYPASSRLS'; EXCEPTION WHEN insufficient_privilege THEN NULL; END $$;`);
  return lines.join("\n");
}

async function session(deps: Pick<AppDeps, "db">, id: string, who: { workspaceId: string; userId: string }) {
  const s = await deps.db.setupOAuthSession.findFirst({ where: { id, workspaceId: who.workspaceId, userId: who.userId, provider: "supabase" } });
  if (!s) throw notFound("This Supabase sign-in has ended. Connect Supabase again.", "supabase_session_missing");
  if (s.expiresAt.getTime() < Date.now()) {
    await deps.db.setupOAuthSession.delete({ where: { id } }).catch(() => undefined);
    throw notFound("This Supabase sign-in has ended. Connect Supabase again.", "supabase_session_missing");
  }
  return s;
}

export async function listSupabaseProjects(deps: Pick<AppDeps, "db" | "supabase">, id: string, who: { workspaceId: string; userId: string }) {
  const s = await session(deps, id, who);
  const projects = await supabaseApi(deps).listProjects(decrypt(s.accessTokenEnc));
  return { projects, repositoryId: s.repositoryId };
}

/** Makes the read-only login in the chosen project and saves its URL to GitHub, sealed. */
export async function connectSupabaseProject(deps: Pick<AppDeps, "db" | "github" | "supabase">, id: string, who: { workspaceId: string; userId: string }, ref: string) {
  const { db, github } = deps;
  const s = await session(deps, id, who);
  const repo = await db.repository.findFirst({ where: { id: s.repositoryId, workspaceId: who.workspaceId, enabled: true, installation: { status: "active" } }, include: { installation: true } });
  if (!repo) throw notFound("The repo for this database is no longer connected.");
  const inst = Number(repo.installation.installationId);
  const api = supabaseApi(deps);
  const token = decrypt(s.accessTokenEnc);

  const projects = await api.listProjects(token);
  if (!projects.some((p) => p.ref === ref)) throw badRequest("That project isn't in this Supabase account.", "supabase_project_unknown");

  let key: { keyId: string; key: string };
  try {
    key = await github.getSecretsPublicKey(inst, repo.fullName);
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) throw new HttpError(409, "secrets_permission_missing", "GitHub didn't allow saving secrets. Accept the new permission on GitHub first.");
    throw err;
  }
  const pooler = await api.pooler(token, ref);
  // GitHub's runners can't reach Supabase's direct address (IPv6 only), so the pooler is required.
  if (!pooler) throw badRequest("Supabase didn't give a connection pooler address for this project.", "supabase_no_pooler");

  const role = `${ROLE_PREFIX}_${randomBytes(3).toString("hex")}`;
  const password = randomBytes(24).toString("base64url");
  try {
    await api.runSql(token, ref, readOnlySql(role, password, ["public"]));
  } catch (err) {
    logger.warn({ err: { message: (err as Error).message } }, "supabase role creation failed");
    throw new HttpError(502, "supabase_sql_failed", "Supabase refused to create the read-only login. Try again, or use the SQL way.");
  }
  try {
    const url = `postgresql://${encodeURIComponent(`${role}.${ref}`)}:${encodeURIComponent(password)}@${pooler.host}:${pooler.port}/${encodeURIComponent(pooler.database)}?sslmode=require`;
    await github.putSecret(inst, repo.fullName, DATABASE_SECRET, await sealForGitHub(url, key.key), key.keyId);
  } catch (err) {
    await api.runSql(token, ref, `DROP OWNED BY ${ident(role)}; DROP ROLE ${ident(role)};`).catch(() => undefined);
    logger.warn({ err: { message: (err as Error).message } }, "saving the supabase database secret failed");
    throw new HttpError(502, "secret_save_failed", "Couldn't save the database address to GitHub. Try again.");
  }
  // Done with the sign-in.
  await db.setupOAuthSession.delete({ where: { id } }).catch(() => undefined);
  await audit(db, { workspaceId: who.workspaceId, actorType: "user", actorId: who.userId, action: "github.secret_saved", targetType: "repository", targetId: repo.id, metadata: { name: DATABASE_SECRET, via: "supabase", role } });
  if (repo.isInvestigationHome) {
    const { installation: _i, ...plain } = repo;
    await startConnectionTest(deps, plain as Repository, { type: "user", id: who.userId }).catch((err: Error) => logger.warn({ err: { message: err.message } }, "connection test after supabase failed to start"));
  }
  return { role, project: ref };
}

