import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../src/lib/logger.js";
import { looksSealed } from "../src/setup/secrets.js";
import { FakeGitHub } from "./fakes.js";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

const sealed = () => randomBytes(48 + 40).toString("base64");

describe("sealed values only", () => {
  it("accepts sealed boxes and refuses anything a person could have typed", () => {
    expect(looksSealed(sealed())).toBe(true);
    for (const v of ["sk-ant-api03-abcdefghijklmnop", "postgres://u:p@h/db", Buffer.from("sk-ant-api03-" + "a".repeat(80)).toString("base64"), Buffer.from("x".repeat(100)).toString("base64"), randomBytes(20).toString("base64"), "not base64 !!", ""]) {
      expect(looksSealed(v)).toBe(false);
    }
  });
});

describe("save to GitHub from the browser", () => {
  async function setup() {
    const github = new FakeGitHub();
    const app = makeApp({ github });
    const user = await signup(app, "secrets");
    await connectGitHub(app, github, user);
    const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
    return { github, app, user, repo };
  }

  it("without the permission: says so and points to GitHub's page", async () => {
    const { user, repo } = await setup();
    const res = (await user.agent.get(`/api/github/repositories/${repo.id}/secrets`).expect(200)).body;
    expect(res).toMatchObject({ canWrite: false, publicKey: null, secretsPageUrl: "https://github.com/acme/api/settings/secrets/actions/new" });
    const put = await user.agent.put(`/api/github/repositories/${repo.id}/secrets/ANTHROPIC_API_KEY`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(409);
    expect(put.body.error.code).toBe("secrets_permission_missing");
  });

  it("relays sealed values, lists saved names, and never logs the value", async () => {
    const { github, user, repo } = await setup();
    github.secretsAllowed.add("acme/api");
    const info = (await user.agent.get(`/api/github/repositories/${repo.id}/secrets`).expect(200)).body;
    expect(info).toMatchObject({ canWrite: true, publicKey: { keyId: "key-1" }, saved: [] });

    const spies = (["info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(logger, m));
    const value = sealed();
    await user.agent.put(`/api/github/repositories/${repo.id}/secrets/ANTHROPIC_API_KEY`).send({ encryptedValue: value, keyId: "key-1" }).expect(200);
    expect(github.secrets.get("acme/api")!.get("ANTHROPIC_API_KEY")).toEqual({ encryptedValue: value, keyId: "key-1" });
    const bad = await user.agent.put(`/api/github/repositories/${repo.id}/secrets/ANTHROPIC_API_KEY`).send({ encryptedValue: "sk-ant-api03-plaintextkey", keyId: "key-1" }).expect(400);
    expect(bad.body.error.code).toBe("not_sealed");
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toMatch(new RegExp(`${value.slice(0, 20).replace(/[+/]/g, ".")}|sk-ant`));
    spies.forEach((s) => s.mockRestore());

    expect(JSON.stringify(await db.auditEvent.findMany())).not.toContain(value.slice(0, 20));
    await user.agent.put(`/api/github/repositories/${repo.id}/secrets/GITHUB_TOKEN`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(400);
    expect((await user.agent.get(`/api/github/repositories/${repo.id}/secrets`).expect(200)).body.saved).toEqual(["ANTHROPIC_API_KEY"]);
  });

  it("saving a Claude key starts the connection test once the helper file is there", async () => {
    const { github, user, repo } = await setup();
    github.secretsAllowed.add("acme/api");
    await db.repository.update({ where: { id: repo.id }, data: { isInvestigationHome: true, workflowStatus: "present" } });
    const first = await user.agent.put(`/api/github/repositories/${repo.id}/secrets/ANTHROPIC_API_KEY`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(200);
    expect(first.body.testStarted).toBe(true);
    // A test is already running: saving again doesn't start another; other secrets never start one.
    const again = await user.agent.put(`/api/github/repositories/${repo.id}/secrets/ANTHROPIC_API_KEY`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(200);
    expect(again.body.testStarted).toBe(false);
    const logs = await user.agent.put(`/api/github/repositories/${repo.id}/secrets/SENTRY_AUTH_TOKEN`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(200);
    expect(logs.body.testStarted).toBe(false);
    expect(await db.task.count({ where: { repositoryId: repo.id, type: "connection_test" } })).toBe(1);
  });

  it("another workspace can't read the key or save into the repo", async () => {
    const { github, app, repo } = await setup();
    github.secretsAllowed.add("acme/api");
    const other = await signup(app, "other");
    await other.agent.get(`/api/github/repositories/${repo.id}/secrets`).expect(404);
    await other.agent.put(`/api/github/repositories/${repo.id}/secrets/ANTHROPIC_API_KEY`).send({ encryptedValue: sealed(), keyId: "key-1" }).expect(404);
    expect(github.secrets.size).toBe(0);
  });
});
