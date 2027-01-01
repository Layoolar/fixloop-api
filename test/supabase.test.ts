import request from "supertest";
import sodium from "libsodium-wrappers";
import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { SupabaseApi } from "../src/integrations/supabase/client.js";
import { readOnlySql } from "../src/setup/supabase.js";
import { FakeGitHub } from "./fakes.js";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

class FakeSupabase implements SupabaseApi {
  sql: string[] = [];
  failSql = false;
  async exchangeCode(opts: { code: string }) {
    if (opts.code !== "good-code") throw new Error("bad code");
    return { accessToken: "sbp_oauth_token_123456", expiresIn: 3600 };
  }
  async listProjects(token: string) {
    expect(token).toBe("sbp_oauth_token_123456");
    return [{ ref: "abcdefghijklmnopqrst", name: "Shop", region: "eu-west-1", status: "ACTIVE_HEALTHY" }];
  }
  async runSql(_t: string, _ref: string, query: string) {
    if (this.failSql && query.startsWith("CREATE")) throw new Error("permission denied");
    this.sql.push(query);
  }
  async pooler() {
    return { host: "aws-0-eu-west-1.pooler.supabase.com", port: 5432, database: "postgres" };
  }
}

async function setup(enabled = true) {
  const github = new FakeGitHub();
  const supabase = new FakeSupabase();
  await sodium.ready;
  const kp = sodium.crypto_box_keypair();
  github.publicKey = sodium.to_base64(kp.publicKey, sodium.base64_variants.ORIGINAL);
  const config = { ...loadConfig(), ...(enabled ? { SUPABASE_OAUTH_CLIENT_ID: "sb-client", SUPABASE_OAUTH_CLIENT_SECRET: "sb-secret" } : {}) };
  const app = makeApp({ github, supabase, config });
  const user = await signup(app, "supa");
  await connectGitHub(app, github, user);
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
  await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
  github.secretsAllowed.add("acme/api");
  github.workflows.add("acme/api");
  return { github, supabase, app, user, repo, kp };
}

async function signIn(s: Awaited<ReturnType<typeof setup>>) {
  const { url } = (await s.user.agent.post("/api/supabase/start").send({ repositoryId: s.repo.id }).expect(200)).body;
  const u = new URL(url);
  expect(u.origin).toBe("https://api.supabase.com");
  expect(u.searchParams.get("redirect_uri")).toMatch(/\/api\/supabase\/callback$/);
  const back = await request(s.app).get(`/api/supabase/callback?code=good-code&state=${encodeURIComponent(u.searchParams.get("state")!)}`).expect(302);
  const loc = new URL(back.headers.location!);
  expect(loc.pathname).toBe("/setup/deeper");
  return loc.searchParams.get("supabase")!;
}

describe("connect Supabase", () => {
  it("is off without the OAuth app", async () => {
    const { user, repo } = await setup(false);
    const res = await user.agent.post("/api/supabase/start").send({ repositoryId: repo.id }).expect(409);
    expect(res.body.error.code).toBe("supabase_unavailable");
    expect((await user.agent.get(`/api/github/repositories/${repo.id}/secrets`).expect(200)).body.supabase).toBe(false);
  });

  it("signs in, makes a read-only login, saves its sealed URL to GitHub, and forgets the sign-in", async () => {
    const s = await setup();
    const sessionId = await signIn(s);
    const row = await db.setupOAuthSession.findUniqueOrThrow({ where: { id: sessionId } });
    expect(row.accessTokenEnc).not.toContain("sbp_oauth_token");

    const { projects } = (await s.user.agent.get(`/api/supabase/sessions/${sessionId}/projects`).expect(200)).body;
    expect(projects).toEqual([expect.objectContaining({ ref: "abcdefghijklmnopqrst", name: "Shop" })]);
    await s.user.agent.post(`/api/supabase/sessions/${sessionId}/connect`).send({ ref: "zzzzzzzzzzzzzzzzzzzz" }).expect(400);

    const out = (await s.user.agent.post(`/api/supabase/sessions/${sessionId}/connect`).send({ ref: "abcdefghijklmnopqrst" }).expect(200)).body;
    expect(out.role).toMatch(/^chattaloop_readonly_[0-9a-f]{6}$/);
    expect(s.supabase.sql[0]).toContain(`CREATE ROLE "${out.role}" LOGIN`);
    expect(s.supabase.sql[0]).toContain("default_transaction_read_only = on");

    const saved = s.github.secrets.get("acme/api")!.get("FIXLOOP_DATABASE_URL")!;
    const url = sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(saved.encryptedValue, sodium.base64_variants.ORIGINAL), s.kp.publicKey, s.kp.privateKey));
    expect(url).toMatch(new RegExp(`^postgresql://${out.role}\\.abcdefghijklmnopqrst:[^@]+@aws-0-eu-west-1\\.pooler\\.supabase\\.com:5432/postgres\\?sslmode=require$`));

    expect(await db.setupOAuthSession.count()).toBe(0);
    expect(await db.task.count({ where: { repositoryId: s.repo.id, type: "connection_test" } })).toBe(1);
    // Nothing secret in the audit log.
    expect(JSON.stringify(await db.auditEvent.findMany())).not.toMatch(/sbp_oauth|postgresql:/);
  });

  it("another person can't use someone's sign-in; a bad state or code goes back with an error", async () => {
    const s = await setup();
    const sessionId = await signIn(s);
    const other = await signup(s.app, "other");
    await other.agent.get(`/api/supabase/sessions/${sessionId}/projects`).expect(404);
    const bad = await request(s.app).get("/api/supabase/callback?code=good-code&state=forged").expect(302);
    expect(bad.headers.location).toContain("supabase=error");
  });

  it("the SQL escapes names and passwords", () => {
    const sql = readOnlySql('ro"x', "p'w", ["public"]);
    expect(sql).toContain(`CREATE ROLE "ro""x" LOGIN PASSWORD 'p''w'`);
    expect(sql).toContain(`ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA "public" GRANT SELECT ON TABLES TO "ro""x"`);
    expect(sql).toContain(`EXECUTE 'ALTER ROLE "ro""x" BYPASSRLS'`);
  });

  it("lets the login past row-level security when the owner may grant it, and never fails when not", async () => {
    const role = `rls_${Date.now().toString(36)}`;
    await db.$executeRawUnsafe(`CREATE ROLE "${role}" LOGIN PASSWORD 'x12345678'`);
    try {
      const line = readOnlySql(role, "x", ["public"]).split("\n").find((l) => l.startsWith("DO $$"))!;
      await db.$executeRawUnsafe(line);
      const rows = await db.$queryRawUnsafe<Array<{ rolbypassrls: boolean }>>(`SELECT rolbypassrls FROM pg_roles WHERE rolname = '${role}'`);
      expect(rows[0]?.rolbypassrls).toBe(true);
    } finally {
      await db.$executeRawUnsafe(`DROP ROLE "${role}"`);
    }
  });
});
