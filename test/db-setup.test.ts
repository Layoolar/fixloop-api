import { randomBytes } from "node:crypto";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleanupDbSetups } from "../src/setup/db-setup.js";
import { renderWorkflow } from "../src/setup/workflow-template.js";
import { sweepTasks } from "../src/tasks/service.js";
import { connectGitHub, db, makeApp, makeDeps, resetDb, signup } from "./helpers.js";
import { FakeGitHub } from "./fakes.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

const sealed = () => randomBytes(48 + 60).toString("base64");

async function setup() {
  const github = new FakeGitHub();
  const app = makeApp({ github, oidc: issuer.verifier() });
  const user = await signup(app, "dbsetup");
  await connectGitHub(app, github, user);
  github.workflows.add("acme/api");
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
  await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
  return { github, app, user, repo };
}

async function runnerToken(app: ReturnType<typeof makeApp>, taskId: string) {
  const attempt = await db.taskAttempt.findFirstOrThrow({ where: { taskId, number: 1 }, include: { task: { include: { repository: true } } } });
  const repo = attempt.task.repository;
  const jwt = await issuer.token({ run_id: String(attempt.githubRunId), repository: repo.fullName, repository_id: String(repo.githubRepoId) });
  const res = await request(app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId, attempt: 1, mode: "investigate" });
  expect(res.body.error?.message ?? null).toBeNull();
  return res.body.token as string;
}

const checks = [{ name: "verify", ok: true, detail: "Signed in with the new login" }];

describe("database without SQL", () => {
  it("needs the Secrets permission and a saved owner URL first", async () => {
    const { github, user, repo } = await setup();
    const noPerm = await user.agent.post(`/api/github/repositories/${repo.id}/db-setup`).send({}).expect(409);
    expect(noPerm.body.error.code).toBe("secrets_permission_missing");
    github.secretsAllowed.add("acme/api");
    const noOwner = await user.agent.post(`/api/github/repositories/${repo.id}/db-setup`).send({}).expect(400);
    expect(noOwner.body.error.code).toBe("owner_url_missing");
  });

  it("saves the sealed read-only URL, deletes the owner secret, then checks the connection", async () => {
    const { github, app, user, repo } = await setup();
    github.secretsAllowed.add("acme/api");
    await user.agent.put(`/api/github/repositories/${repo.id}/secrets/FIXLOOP_DB_OWNER_URL`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(200);

    const started = (await user.agent.post(`/api/github/repositories/${repo.id}/db-setup`).send({ schemas: ["public", "billing"] }).expect(202)).body;
    expect(started.dbSetup.state).toBe("working");
    const task = await db.task.findUniqueOrThrow({ where: { id: started.task.id } });
    expect(task).toMatchObject({ type: "db_setup", mode: "investigate" });
    expect(task.instructions).toMatchObject({ kind: "db_setup", key_id: "key-1", schemas: ["public", "billing"] });
    await user.agent.post(`/api/github/repositories/${repo.id}/db-setup`).send({}).expect(409);

    // The runner gets no code context and no system.
    const token = await runnerToken(app, task.id);
    const payload = (await request(app).get(`/api/agent/tasks/${task.id}`).set("authorization", `Bearer ${token}`).expect(200)).body;
    expect(payload.task.type).toBe("db_setup");
    expect(payload.system).toBeNull();

    const value = sealed();
    await request(app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${token}`)
      .send({ attempt: 1, outcome: "succeeded", result: { sealed_database_url: value, key_id: "key-1", role: "chattaloop_readonly_abc123", schemas: ["public"], checks } })
      .expect(200);

    const saved = github.secrets.get("acme/api")!;
    expect(saved.get("FIXLOOP_DATABASE_URL")).toEqual({ encryptedValue: value, keyId: "key-1" });
    expect(saved.has("FIXLOOP_DB_OWNER_URL")).toBe(false);
    // The sealed text isn't kept once it's in GitHub.
    const after = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(JSON.stringify(after.result)).not.toContain(value.slice(0, 24));
    expect(after.result).toMatchObject({ saved: true, owner_secret_deleted: true, role: "chattaloop_readonly_abc123" });
    // A connection test starts on its own.
    expect(await db.task.count({ where: { repositoryId: repo.id, type: "connection_test" } })).toBe(1);

    const info = (await user.agent.get(`/api/github/repositories/${repo.id}/secrets`).expect(200)).body;
    expect(info.dbSetup).toMatchObject({ state: "done", role: "chattaloop_readonly_abc123" });
    expect(info.saved).toContain("FIXLOOP_DATABASE_URL");
  });

  it("a plain-text answer is never saved; the owner secret is still deleted", async () => {
    const { github, app, user, repo } = await setup();
    github.secretsAllowed.add("acme/api");
    await user.agent.put(`/api/github/repositories/${repo.id}/secrets/FIXLOOP_DB_OWNER_URL`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(200);
    const task = (await user.agent.post(`/api/github/repositories/${repo.id}/db-setup`).send({}).expect(202)).body.task;
    const token = await runnerToken(app, task.id);
    await request(app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${token}`)
      .send({ attempt: 1, outcome: "succeeded", result: { sealed_database_url: "postgres://ro:pw@db.example.com/app", key_id: "key-1", role: "r", schemas: ["public"], checks } })
      .expect(200);
    const saved = github.secrets.get("acme/api")!;
    expect(saved.has("FIXLOOP_DATABASE_URL")).toBe(false);
    expect(saved.has("FIXLOOP_DB_OWNER_URL")).toBe(false);
    const info = (await user.agent.get(`/api/github/repositories/${repo.id}/secrets`).expect(200)).body;
    expect(info.dbSetup.state).toBe("failed");
  });

  it("a failed or expired job still removes the owner secret", async () => {
    const { github, app, user, repo } = await setup();
    github.secretsAllowed.add("acme/api");
    await user.agent.put(`/api/github/repositories/${repo.id}/secrets/FIXLOOP_DB_OWNER_URL`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(200);
    const task = (await user.agent.post(`/api/github/repositories/${repo.id}/db-setup`).send({}).expect(202)).body.task;
    const token = await runnerToken(app, task.id);
    await request(app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${token}`)
      .send({ attempt: 1, outcome: "failed", failure: { category: "database_error", summary: "The saved URL's user can't create logins." } })
      .expect(200);
    expect(github.secrets.get("acme/api")!.has("FIXLOOP_DB_OWNER_URL")).toBe(false);
    expect((await user.agent.get(`/api/github/repositories/${repo.id}/secrets`).expect(200)).body.dbSetup).toMatchObject({ state: "failed", error: "The saved URL's user can't create logins." });

    // Expired: nobody picked it up; the sweeper cleans up.
    await user.agent.put(`/api/github/repositories/${repo.id}/secrets/FIXLOOP_DB_OWNER_URL`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(200);
    const second = (await user.agent.post(`/api/github/repositories/${repo.id}/db-setup`).send({}).expect(202)).body.task;
    await sweepTasks(db, new Date(Date.now() + 11 * 60_000));
    expect((await db.task.findUniqueOrThrow({ where: { id: second.id } })).state).toBe("expired");
    const deps = makeDeps({ github });
    expect(await cleanupDbSetups(deps, new Date(Date.now() + 12 * 60_000))).toBe(1);
    expect(github.secrets.get("acme/api")!.has("FIXLOOP_DB_OWNER_URL")).toBe(false);
    expect(await cleanupDbSetups(deps, new Date(Date.now() + 13 * 60_000))).toBe(0);
  });

  it("the helper file passes the owner URL to investigate jobs only", () => {
    const yml = renderWorkflow("https://api.example.com", "owner/action@sha");
    const [investigate, fix] = yml.split("\n  fix:\n");
    expect(investigate).toContain("db-owner-url: ${{ secrets.FIXLOOP_DB_OWNER_URL }}");
    expect(fix).not.toContain("FIXLOOP_DB_OWNER_URL");
  });
});
