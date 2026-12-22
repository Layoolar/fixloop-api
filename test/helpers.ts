import request from "supertest";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { getPrisma } from "../src/db.js";
import type { AppDeps } from "../src/deps.js";
import { BackgroundQueue } from "../src/jobs/queue.js";
import { FakeTelegram } from "./fakes.js";

export const db = getPrisma();

export function makeDeps(overrides: Partial<AppDeps> = {}): AppDeps {
  return {
    db,
    config: loadConfig(),
    queue: new BackgroundQueue(),
    telegram: new FakeTelegram(),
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
