// Minimal Supabase Management API client for "Connect Supabase" (Easy setup phase 25).
// Scopes used: projects (read), database (write: runs the SQL that makes a read-only login).
// Errors never include the access token or any password.

export const SUPABASE_API = "https://api.supabase.com";

export interface SupabaseProject {
  ref: string;
  name: string;
  region: string | null;
  status: string | null;
}

export interface SupabasePooler {
  host: string;
  /** Session-mode port (5432) works with ordinary SQL clients. */
  port: number;
  database: string;
}

export interface SupabaseApi {
  exchangeCode(opts: { clientId: string; clientSecret: string; code: string; redirectUri: string }): Promise<{ accessToken: string; expiresIn: number }>;
  listProjects(token: string): Promise<SupabaseProject[]>;
  /** Runs SQL as the project's owner. */
  runSql(token: string, ref: string, query: string): Promise<void>;
  pooler(token: string, ref: string): Promise<SupabasePooler | null>;
}

export class SupabaseError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
  }
}

async function call<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(`${SUPABASE_API}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  if (!res.ok) {
    let msg = `Supabase answered ${res.status}`;
    try {
      const j = JSON.parse(text) as { message?: unknown; error?: unknown };
      const m = typeof j.message === "string" ? j.message : typeof j.error === "string" ? j.error : "";
      // Never echo SQL back (it holds the new password).
      if (m) msg = `${msg}: ${m.replace(/PASSWORD\s+'[^']*'/gi, "PASSWORD '…'").slice(0, 300)}`;
    } catch {
      /* not JSON */
    }
    throw new SupabaseError(msg, res.status);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export function createSupabaseClient(): SupabaseApi {
  const bearer = (t: string) => ({ authorization: `Bearer ${t}`, accept: "application/json" });
  return {
    async exchangeCode({ clientId, clientSecret, code, redirectUri }) {
      const out = await call<{ access_token?: string; expires_in?: number }>("/v1/oauth/token", {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri }).toString(),
      });
      if (!out?.access_token) throw new SupabaseError("Supabase sent no access token");
      return { accessToken: out.access_token, expiresIn: out.expires_in ?? 3600 };
    },
    async listProjects(token) {
      const rows = await call<Array<{ id?: string; ref?: string; name?: string; region?: string; status?: string }>>("/v1/projects", { headers: bearer(token) });
      return (rows ?? [])
        .map((p) => ({ ref: String(p.ref ?? p.id ?? ""), name: String(p.name ?? p.ref ?? p.id ?? ""), region: p.region ?? null, status: p.status ?? null }))
        .filter((p) => /^[a-z0-9]{10,40}$/.test(p.ref));
    },
    async runSql(token, ref, query) {
      await call(`/v1/projects/${encodeURIComponent(ref)}/database/query`, {
        method: "POST",
        headers: { ...bearer(token), "content-type": "application/json" },
        body: JSON.stringify({ query }),
      });
    },
    async pooler(token, ref) {
      const rows = await call<Array<{ db_host?: string; db_name?: string; database_type?: string }>>(`/v1/projects/${encodeURIComponent(ref)}/config/database/pooler`, { headers: bearer(token) });
      const primary = (rows ?? []).find((r) => r.database_type === "PRIMARY" && r.db_host) ?? (rows ?? []).find((r) => r.db_host);
      return primary?.db_host ? { host: primary.db_host, port: 5432, database: primary.db_name ?? "postgres" } : null;
    },
  };
}
