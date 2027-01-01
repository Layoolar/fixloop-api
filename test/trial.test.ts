import request from "supertest";
import sodium from "libsodium-wrappers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { logger } from "../src/lib/logger.js";
import { startConnectionTest } from "../src/setup/auto.js";
import { FakeGitHub } from "./fakes.js";
import { connectGitHub, db, makeApp, makeDeps, resetDb, signup } from "./helpers.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

const PROMPT = "secret customer question about order 4242";

function sse(input: number, output: number) {
  const events = [
    { type: "message_start", message: { model: "claude-opus-5-5", usage: { input_tokens: input, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 1 } } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } },
    { type: "message_delta", usage: { output_tokens: output } },
    { type: "message_stop" },
  ];
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

async function setup(over: Record<string, unknown> = {}) {
  const github = new FakeGitHub();
  await sodium.ready;
  const kp = sodium.crypto_box_keypair();
  github.publicKey = sodium.to_base64(kp.publicKey, sodium.base64_variants.ORIGINAL);
  const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
  const modelFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Buffer).toString("utf8") });
    return new Response(sse(1000, 200), { status: 200, headers: { "content-type": "text/event-stream", "request-id": "req_1" } });
  }) as unknown as typeof fetch;
  const config = { ...loadConfig(), TRIAL_ANTHROPIC_API_KEY: "sk-ant-trial-key-000000", ...over };
  const app = makeApp({ github, oidc: issuer.verifier(), modelFetch, config });
  const user = await signup(app, "trial");
  await connectGitHub(app, github, user);
  github.workflows.add("acme/api");
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
  await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
  return { github, app, user, repo, kp, calls, config };
}

type S = Awaited<ReturnType<typeof setup>>;

function openPass(s: S) {
  const saved = s.github.secrets.get("acme/api")!.get("FIXLOOP_PROXY_TOKEN")!;
  return sodium.to_string(sodium.crypto_box_seal_open(sodium.from_base64(saved.encryptedValue, sodium.base64_variants.ORIGINAL), s.kp.publicKey, s.kp.privateKey));
}

async function startJob(s: S, pass?: string) {
  const freshRepo = await db.repository.findUniqueOrThrow({ where: { id: s.repo.id } });
  const task = await startConnectionTest(makeDeps({ github: s.github }), freshRepo, { type: "system" });
  const attempt = await db.taskAttempt.findFirstOrThrow({ where: { taskId: task.id, number: 1 } });
  const jwt = await issuer.token({ run_id: String(attempt.githubRunId), repository: "acme/api", repository_id: String(freshRepo.githubRepoId) });
  const res = await request(s.app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId: task.id, attempt: 1, mode: "investigate", ...(pass ? { proxyPass: pass } : {}) });
  expect(res.body.error?.message ?? null).toBeNull();
  return { taskId: task.id, token: res.body.token as string, modelToken: res.body.modelToken as string | undefined, modelError: res.body.modelError as string | undefined };
}

const call = (s: S, key: string) =>
  request(s.app)
    .post("/api/model/v1/messages")
    .set("x-api-key", key)
    .set("anthropic-version", "2023-06-01")
    .set("content-type", "application/json")
    .send(JSON.stringify({ model: "claude-opus-5-5", max_tokens: 100, stream: true, messages: [{ role: "user", content: PROMPT }] }));

describe("trial Claude", () => {
  it("is not offered without our key", async () => {
    const s = await setup({ TRIAL_ANTHROPIC_API_KEY: "" });
    expect((await s.user.agent.get("/api/workspace/trial").expect(200)).body).toMatchObject({ offered: false, available: false });
    expect((await s.user.agent.post("/api/workspace/trial").send({ repositoryId: s.repo.id }).expect(409)).body.error.code).toBe("trial_unavailable");
  });

  it("saves a pass into GitHub; each job swaps it for its own key; calls pass through and are counted, never logged", async () => {
    const s = await setup();
    expect((await s.user.agent.get("/api/workspace/trial").expect(200)).body).toMatchObject({ offered: true, available: true, active: false, daysLeft: 14 });
    expect((await s.user.agent.post("/api/workspace/trial").send({ repositoryId: s.repo.id }).expect(409)).body.error.code).toBe("secrets_permission_missing");
    s.github.secretsAllowed.add("acme/api");
    const st = (await s.user.agent.post("/api/workspace/trial").send({ repositoryId: s.repo.id }).expect(200)).body;
    expect(st).toMatchObject({ active: true, available: false, daysLeft: 14 });
    const pass = openPass(s);
    expect(pass).toMatch(/^flpass_/);
    // Saving again (another repo, or a retry) keeps the same pass and the same trial.
    await s.user.agent.post("/api/workspace/trial").send({ repositoryId: s.repo.id }).expect(200);
    expect(openPass(s)).toBe(pass);

    const spies = (["info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(logger, m));
    const job = await startJob(s, pass);
    expect(job.modelToken).toMatch(/^flmt_/);
    const res = await call(s, job.modelToken!).expect(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.text).toContain("message_stop");
    expect(s.calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(s.calls[0]!.headers["x-api-key"]).toBe("sk-ant-trial-key-000000");
    expect(s.calls[0]!.body).toContain(PROMPT);
    for (const spy of spies) expect(JSON.stringify(spy.mock.calls)).not.toContain("order 4242");
    spies.forEach((sp) => sp.mockRestore());

    const usage = await db.modelUsage.findMany();
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ model: "claude-opus-5-5", inputTokens: 1000, outputTokens: 200, cacheReadTokens: 100 });
    expect(JSON.stringify(usage)).not.toContain("4242");
    expect((await s.user.agent.get("/api/workspace/trial").expect(200)).body.usedTokens).toBe(1210);

    // The job key stops with the job.
    await request(s.app).post(`/api/agent/tasks/${job.taskId}/result`).set("authorization", `Bearer ${job.token}`).send({ attempt: 1, outcome: "succeeded", result: { checks: [] } }).expect(200);
    await call(s, job.modelToken!).expect(401);
    // The pass itself is not a key, and other paths are closed.
    await call(s, pass).expect(401);
    await request(s.app).post("/api/model/v1/complete").set("x-api-key", job.modelToken!).send("{}").expect(404);
  });

  it("no key for a wrong pass, after the trial's days, or past its tokens; a job can't use more than its share", async () => {
    const s = await setup({ TRIAL_JOB_TOKEN_LIMIT: 1000, TRIAL_TOKEN_LIMIT: 2500 });
    s.github.secretsAllowed.add("acme/api");
    await s.user.agent.post("/api/workspace/trial").send({ repositoryId: s.repo.id }).expect(200);
    const pass = openPass(s);

    expect((await startJob(s, "flpass_not_the_right_one_123")).modelError).toMatch(/doesn't belong/);

    const job = await startJob(s, pass);
    await call(s, job.modelToken!).expect(200);
    // 1210 used: over this job's share of 1000.
    expect((await call(s, job.modelToken!).expect(429)).body.error.type).toBe("rate_limit_error");
    await request(s.app).post(`/api/agent/tasks/${job.taskId}/result`).set("authorization", `Bearer ${job.token}`).send({ attempt: 1, outcome: "succeeded", result: { checks: [] } }).expect(200);

    const job2 = await startJob(s, pass);
    await call(s, job2.modelToken!).expect(200);
    // 2420 of 2500 used: still active; one more call goes over.
    await db.taskAttempt.updateMany({ where: { taskId: job2.taskId }, data: { modelTokenExpiresAt: new Date(Date.now() - 1000) } });
    await call(s, job2.modelToken!).expect(401);
    await request(s.app).post(`/api/agent/tasks/${job2.taskId}/result`).set("authorization", `Bearer ${job2.token}`).send({ attempt: 1, outcome: "succeeded", result: { checks: [] } }).expect(200);

    await db.workspace.update({ where: { id: s.user.workspaceId }, data: { trialStartedAt: new Date(Date.now() - 15 * 24 * 3600_000) } });
    expect((await s.user.agent.get("/api/workspace/trial").expect(200)).body).toMatchObject({ active: false, ended: "time", daysLeft: 0 });
    expect((await startJob(s, pass)).modelError).toMatch(/trial has ended/);
    expect((await s.user.agent.post("/api/workspace/trial").send({ repositoryId: s.repo.id }).expect(409)).body.error.code).toBe("trial_over");
  });
});
