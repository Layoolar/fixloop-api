import type { GitHubRepo } from "../src/integrations/github/client.js";
import request from "supertest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { getPrisma } from "../src/db.js";
import type { AppDeps } from "../src/deps.js";
import { BackgroundQueue } from "../src/jobs/queue.js";
import { FakeGitHub, FakeTelegram, FakeHelpdesk, FakeSlack, FakeTrackers, FakeWhatsApp, type FakeShop } from "./fakes.js";
import { randomToken, sha256, signState } from "../src/lib/crypto.js";
import { signedHeaders } from "../src/shops/signing.js";

/** Links a fake GitHub installation to a workspace through the real callback flow. */
export async function connectGitHub(
  app: ReturnType<typeof makeApp>,
  github: FakeGitHub,
  user: { workspaceId: string; userId: string },
  installationId = 111,
  repos: Array<Partial<GitHubRepo> & { id: number; fullName: string }> = [{ id: 501, fullName: "acme/api" }, { id: 502, fullName: "acme/web" }],
) {
  github.addInstallation(installationId, "acme", repos);
  const code = `code-${installationId}-${user.userId}`;
  github.oauthCodes.set(code, [installationId]);
  const state = signState({ w: user.workspaceId, u: user.userId }, 600);
  const res = await request(app)
    .get("/api/github/callback")
    .query({ code, installation_id: String(installationId), setup_action: "install", state });
  return res;
}

export const db = getPrisma();

export function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    db,
    config: loadConfig(),
    queue: new BackgroundQueue(),
    telegram: new FakeTelegram(),
    slack: new FakeSlack(),
    helpdesk: new FakeHelpdesk(),
    whatsapp: new FakeWhatsApp(),
    trackers: new FakeTrackers(),
    github: new FakeGitHub(),
    // Rejects everything unless a test passes a TestOidcIssuer verifier.
    oidc: {
      verify: async () => {
        throw new Error("no test OIDC issuer configured");
      },
    },
    ...overrides,
  };
}

export function makeApp(overrides: Partial<AppDeps> = {}) {
  return createApp(makeDeps(overrides));
}

/** Empties every table. Only ever runs against TEST_DATABASE_URL (see setup-env.ts). */
export async function resetDb(): Promise<void> {
  if (!process.env.TEST_DATABASE_URL) throw new Error("TEST_DATABASE_URL must be set for DB tests");
  const rows = await db.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (rows.length === 0) return;
  // Most tables are empty, and TRUNCATE takes over half a second for all of them, so rows are deleted
  // instead (workspaces and users take nearly everything with them). TRUNCATE only if any are left.
  const filled = () => db.$queryRawUnsafe<Array<{ t: string }>>(rows.map((r) => `SELECT '${r.tablename}' AS t WHERE EXISTS (SELECT 1 FROM "public"."${r.tablename}")`).join(" UNION ALL "));
  try {
    await db.$executeRaw`DELETE FROM "Workspace"`;
    await db.$executeRaw`DELETE FROM "User"`;
    for (const { t } of await filled()) await db.$executeRawUnsafe(`DELETE FROM "public"."${t}"`);
    if ((await filled()).length === 0) return;
  } catch {
    // A row another table still needs: TRUNCATE below clears everything.
  }
  const list = rows.map((r) => `"public"."${r.tablename}"`).join(", ");
  await db.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

let counter = 0;
/** Signs up a new user + workspace and returns a cookie-carrying agent. */
export async function signup(app: ReturnType<typeof makeApp>, label = "user") {
  counter += 1;
  const agent = request.agent(app);
  const email = `${label}-${counter}-${Date.now()}@example.test`;
  const res = await agent
    .post("/api/auth/signup")
    .send({ email, password: "correct horse battery", workspaceName: `${label} workspace` });
  if (res.status !== 201) throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return {
    agent,
    email,
    userId: res.body.user.id as string,
    workspaceId: res.body.workspace.id as string,
  };
}

/** Connects a fake shop to a workspace through the real approve and exchange steps. */
export async function connectShop(app: ReturnType<typeof makeApp>, user: { agent: ReturnType<typeof request.agent> }, shop: FakeShop, site = "https://shop.example.com") {
  const verifier = randomToken(32);
  const approved = await user.agent
    .post("/api/shops/connect")
    .send({ siteUrl: site, restUrl: `${site}/wp-json/`, returnUrl: `${site}/wp-admin/admin.php?page=chattaloop`, state: "state-0123456789abcdef", challenge: sha256(verifier) });
  if (approved.status !== 201) throw new Error(`connect failed: ${approved.status} ${JSON.stringify(approved.body)}`);
  const code = new URL(approved.body.redirectUrl).searchParams.get("chattaloop_code")!;
  const got = await request(app).post("/api/plugin/exchange").send({ code, verifier, site_url: site, plugin_version: "1.0.0" });
  if (got.status !== 200) throw new Error(`exchange failed: ${got.status} ${JSON.stringify(got.body)}`);
  shop.secret = got.body.secret as string;
  return { shopId: got.body.shop_id as string, secret: got.body.secret as string };
}

/** A call the plugin makes to us, signed like the plugin signs it. */
export function pluginCall(app: ReturnType<typeof makeApp>, conn: { shopId: string; secret: string }, path: string, payload: unknown = {}, opts: { headers?: Record<string, string>; now?: number } = {}) {
  const body = JSON.stringify(payload);
  const { headers } = signedHeaders(conn.secret, conn.shopId, { direction: "shop-to-api", method: "POST", path, body }, opts.now);
  return request(app).post(path).set("content-type", "application/json").set({ ...headers, ...opts.headers }).send(body);
}
