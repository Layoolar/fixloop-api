import { Writable } from "node:stream";
import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/lib/logger.js";
import { RateLimiter } from "../src/lib/rate-limit.js";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";
import { FakeGitHub, FakeTelegram, tgUpdate, VALID_BOT_TOKEN } from "./fakes.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

const SECRET = "sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";

const investigation = (extra: Record<string, unknown> = {}) => ({
  status: "answered",
  diagnosis: "Order shipped.",
  facts: [{ statement: "Order 1234 shipped", evidence: [{ type: "sql", ref: "q1" }] }],
  hypotheses: [],
  draft_reply: "Hi, your order shipped.",
  confidence: 0.9,
  suggested_next_step: "Send",
  suggested_fix_repo: null,
  identity_verified: true,
  queries: [{ id: "q1", sql: "select 1", row_count: 1, duration_ms: 1 }],
  files_examined: [],
  ...extra,
});

async function runnerToken(app: ReturnType<typeof makeApp>, taskId: string, mode: string, repoId = "501", ownerId = "1110") {
  const attempt = await db.taskAttempt.findFirstOrThrow({ where: { taskId, number: 1 } });
  const jwt = await issuer.token({ run_id: String(attempt.githubRunId), repository_id: repoId, repository_owner_id: ownerId });
  return request(app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId, attempt: 1, mode });
}

/** Workspace A with every kind of record: bot, issue, installation, repo, tasks, draft, PR, invite. */
async function richWorkspace(app: ReturnType<typeof makeApp>, telegram: FakeTelegram, github: FakeGitHub) {
  const user = await signup(app, "tenant-a");
  const tg = await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
  const telegramId = tg.body.telegram.id as string;
  const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
  await request(app).post(`/api/webhooks/telegram/${telegramId}`).set("x-telegram-bot-api-secret-token", secret).send(tgUpdate({ chatId: 555, messageId: 77, text: "Where is my order?" })).expect(200);
  const issue = await db.issue.findFirstOrThrow({ where: { workspaceId: user.workspaceId } });
  await connectGitHub(app, github, user);
  github.workflows.add("acme/api");
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
  const installation = await db.gitHubInstallation.findFirstOrThrow({ where: { workspaceId: user.workspaceId } });
  await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
  const inv = (await user.agent.post(`/api/issues/${issue.id}/investigate`).send({}).expect(201)).body.task;
  const t = (await runnerToken(app, inv.id, "investigate")).body.token;
  await request(app).post(`/api/agent/tasks/${inv.id}/result`).set("authorization", `Bearer ${t}`).send({ attempt: 1, outcome: "succeeded", result: investigation() }).expect(200);
  const draft = await db.draftReply.findFirstOrThrow({ where: { issueId: issue.id } });
  const fix = (await user.agent.post(`/api/issues/${issue.id}/fix`).send({ repositoryId: repo.id }).expect(201)).body.task;
  const fixToken = (await runnerToken(app, fix.id, "fix")).body.token as string;
  const invite = (await user.agent.post("/api/workspace/invites").expect(201)).body.invite;
  telegram.sent.length = 0; // the instant acknowledgement
  return { user, telegramId, issue, repo, installation, inv, draft, fix, fixToken, invite };
}

describe("tenant isolation", () => {
  it("another workspace can't read, change or act on any of A's records, through any route", async () => {
    const telegram = new FakeTelegram();
    const github = new FakeGitHub();
    const app = makeApp({ telegram, github, oidc: issuer.verifier() });
    const a = await richWorkspace(app, telegram, github);
    const b = await signup(app, "tenant-b");
    await connectGitHub(app, github, b, 222, [{ id: 601, fullName: "beta/api" }]);

    const attempts: Array<[string, string, object?]> = [
      ["get", `/api/issues/${a.issue.id}`],
      ["patch", `/api/issues/${a.issue.id}`, { status: "resolved" }],
      ["post", `/api/issues/${a.issue.id}/investigate`, {}],
      ["post", `/api/issues/${a.issue.id}/fix`, { repositoryId: a.repo.id }],
      ["post", `/api/issues/${a.issue.id}/drafts`, { body: "hijack" }],
      ["get", `/api/tasks/${a.inv.id}`],
      ["post", `/api/tasks/${a.fix.id}/cancel`],
      ["post", `/api/tasks/${a.inv.id}/retry`],
      ["patch", `/api/drafts/${a.draft.id}`, { body: "hijack" }],
      ["post", `/api/drafts/${a.draft.id}/approve`],
      ["post", `/api/drafts/${a.draft.id}/discard`],
      ["patch", `/api/github/repositories/${a.repo.id}`, { enabled: false }],
      ["post", `/api/github/repositories/${a.repo.id}/check`],
      ["post", `/api/github/repositories/${a.repo.id}/test`],
      ["post", `/api/github/installations/${a.installation.id}/sync`],
      ["delete", `/api/github/installations/${a.installation.id}`],
      ["delete", `/api/integrations/telegram/${a.telegramId}`],
      ["delete", `/api/workspace/invites/${a.invite.id}`],
      ["delete", `/api/workspace/members/${a.user.userId}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await (b.agent as unknown as Record<string, (p: string) => request.Test>)[method]!(path).send(body ?? {});
      expect([403, 404], `${method.toUpperCase()} ${path} -> ${res.status}`).toContain(res.status);
    }

    // Lists never include A's records.
    const lists = await Promise.all(
      ["/api/issues", "/api/tasks", "/api/github/repositories", "/api/integrations", "/api/workspace/activity", "/api/workspace", "/api/workspace/overview"].map((p) => b.agent.get(p).expect(200)),
    );
    const dump = JSON.stringify(lists.map((l) => l.body));
    for (const id of [a.issue.id, a.inv.id, a.fix.id, a.repo.id, a.installation.id, a.telegramId, a.user.userId, a.draft.id]) expect(dump).not.toContain(id);

    // Nothing of A's changed.
    expect((await db.issue.findUniqueOrThrow({ where: { id: a.issue.id } })).status).not.toBe("resolved");
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: a.draft.id } })).body).not.toBe("hijack");
    expect((await db.task.findUniqueOrThrow({ where: { id: a.fix.id } })).state).not.toBe("cancelled");
    expect((await db.repository.findUniqueOrThrow({ where: { id: a.repo.id } })).enabled).toBe(true);
    expect(github.deleted).toEqual([]);
    expect(telegram.sent).toHaveLength(0);
  });

  it("runner credentials work for their own task only", async () => {
    const telegram = new FakeTelegram();
    const github = new FakeGitHub();
    const app = makeApp({ telegram, github, oidc: issuer.verifier() });
    const a = await richWorkspace(app, telegram, github);
    const b = await signup(app, "tenant-b2");
    await connectGitHub(app, github, b, 222, [{ id: 601, fullName: "beta/api" }]);
    github.workflows.add("beta/api");
    const bRepo = await db.repository.findFirstOrThrow({ where: { workspaceId: b.workspaceId } });
    const bTest = (await b.agent.post(`/api/github/repositories/${bRepo.id}/test`).expect(201)).body.task;

    // A's job token can't read, report events on, or finish B's task.
    await request(app).get(`/api/agent/tasks/${bTest.id}`).set("authorization", `Bearer ${a.fixToken}`).expect(403);
    await request(app).post(`/api/agent/tasks/${bTest.id}/events`).set("authorization", `Bearer ${a.fixToken}`).send({ attempt: 1, type: "progress", message: "x" }).expect(403);
    await request(app).post(`/api/agent/tasks/${bTest.id}/result`).set("authorization", `Bearer ${a.fixToken}`).send({ attempt: 1, outcome: "succeeded", result: { checks: [] } }).expect(403);
    // A's repo's OIDC token can't be exchanged for B's task.
    expect((await runnerToken(app, bTest.id, "investigate", "501", "1110")).status).toBe(403);
    // No token, or a made-up one.
    await request(app).get(`/api/agent/tasks/${a.fix.id}`).expect(401);
    await request(app).get(`/api/agent/tasks/${a.fix.id}`).set("authorization", "Bearer fljt_madeup").expect(401);
    expect((await db.task.findUniqueOrThrow({ where: { id: bTest.id } })).state).toBe("dispatched");
  });
});

describe("secret redaction", () => {
  it("events, results and failure summaries are stored without secrets", async () => {
    const telegram = new FakeTelegram();
    const github = new FakeGitHub();
    const app = makeApp({ telegram, github, oidc: issuer.verifier() });
    const a = await richWorkspace(app, telegram, github);
    const tok = a.fixToken;
    await request(app).post(`/api/agent/tasks/${a.fix.id}/events`).set("authorization", `Bearer ${tok}`).send({ attempt: 1, type: "progress", message: `found ANTHROPIC_API_KEY=${SECRET} in env` }).expect(200);
    await request(app)
      .post(`/api/agent/tasks/${a.fix.id}/result`)
      .set("authorization", `Bearer ${tok}`)
      .send({
        attempt: 1,
        outcome: "succeeded",
        result: {
          status: "pr_opened",
          summary: `Rotated the key ${SECRET}; db at postgres://admin:hunter2pass@db.example.test/prod`,
          files_changed: [{ path: "src/a.ts", additions: 1, deletions: 0 }],
          tests: { status: "passed", command: "npm test", output_excerpt: `token ghp_${"a".repeat(36)}` },
          pr: { number: 5, url: "https://github.com/acme/api/pull/5", branch: "fixloop/x-fix", draft: false },
        },
      })
      .expect(200);
    const stored = JSON.stringify(await db.task.findUniqueOrThrow({ where: { id: a.fix.id }, include: { events: true } }));
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("hunter2pass");
    expect(stored).not.toContain("ghp_aaaa");
    expect(stored).toContain("https://github.com/acme/api/pull/5"); // links survive
    expect(stored).toContain("[REDACTED_ANTHROPIC_KEY]");

    // Failure summaries too.
    const retry = await a.user.agent.post(`/api/issues/${a.issue.id}/investigate`).send({ requestId: "again-12345" }).expect(201);
    const t2 = (await runnerToken(app, retry.body.task.id, "investigate")).body.token;
    await request(app).post(`/api/agent/tasks/${retry.body.task.id}/result`).set("authorization", `Bearer ${t2}`).send({ attempt: 1, outcome: "failed", failure: { category: "internal", summary: `crash with ${SECRET}` } }).expect(200);
    expect((await db.task.findUniqueOrThrow({ where: { id: retry.body.task.id } })).failureSummary).not.toContain(SECRET);
  });

  it("logs drop secret fields and redact secrets in messages and errors", () => {
    const lines: string[] = [];
    const sink = new Writable({ write: (chunk, _enc, cb) => (lines.push(String(chunk)), cb()) });
    const log = createLogger(sink, "info");
    log.warn({ botToken: VALID_BOT_TOKEN, user: { password: "pw-123456" } }, `calling with ${SECRET}`);
    log.error({ err: new Error(`failed: Bearer ${"x".repeat(30)} ${SECRET}`) }, "boom");
    const out = lines.join("");
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(VALID_BOT_TOKEN);
    expect(out).not.toContain("pw-123456");
    expect(out).not.toContain("x".repeat(30));
    expect(out).toContain("REDACTED");
  });
});

describe("rate and size limits", () => {
  function limitedApp(overrides = {}) {
    return makeApp({ config: { ...loadConfig(), RATE_LIMIT_ENABLED: true }, rateLimiter: new RateLimiter(), ...overrides });
  }

  it("limits login attempts per email, with Retry-After", async () => {
    const app = limitedApp();
    for (let i = 0; i < 10; i++) await request(app).post("/api/auth/login").send({ email: "victim@example.test", password: "wrong" }).expect(401);
    const res = await request(app).post("/api/auth/login").send({ email: "Victim@Example.test", password: "wrong" }).expect(429);
    expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
    expect(res.body.error.code).toBe("rate_limited");
    // Another email is unaffected by that email's limit.
    await request(app).post("/api/auth/login").send({ email: "other@example.test", password: "wrong" }).expect(401);
  });

  it("limits auth calls per IP and runner calls per token", async () => {
    const app = limitedApp();
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await request(app).post("/api/auth/login").send({ email: `u${i}@example.test`, password: "x" })).status;
    expect(last).toBe(429);

    const app2 = limitedApp();
    let status = 0;
    for (let i = 0; i < 241; i++) status = (await request(app2).get("/api/agent/tasks/x").set("authorization", "Bearer fljt_one-token-value")).status;
    expect(status).toBe(429);
    // A different runner token has its own budget.
    expect((await request(app2).get("/api/agent/tasks/x").set("authorization", "Bearer fljt_another-token")).status).toBe(401);
  });

  it("rejects oversized bodies and over-long fields", async () => {
    const app = makeApp();
    const user = await signup(app, "sizes");
    const big = await user.agent.post("/api/issues/x/drafts").set("content-type", "application/json").send(JSON.stringify({ body: "a".repeat(300 * 1024) }));
    expect(big.status).toBe(413);
    await user.agent.patch("/api/workspace").send({ name: "n".repeat(101) }).expect(400);
    await user.agent.post("/api/integrations/telegram").send({ botToken: "t".repeat(201) }).expect(400);
    await request(app).post("/api/auth/signup").send({ email: `${"e".repeat(250)}@example.test`, password: "correct horse battery", workspaceName: "x" }).expect(400);
  });
});

describe("workspace deletion", () => {
  it("owner deletes everything after typing the name; outside hooks removed; other workspaces untouched", async () => {
    const telegram = new FakeTelegram();
    const github = new FakeGitHub();
    const app = makeApp({ telegram, github, oidc: issuer.verifier() });
    const a = await richWorkspace(app, telegram, github);
    const other = await signup(app, "survivor");
    const memberToken = new URL((await a.user.agent.post("/api/workspace/invites").expect(201)).body.url).searchParams.get("invite")!;
    const member = request.agent(app);
    await member.post("/api/auth/signup").send({ email: "member-del@example.test", password: "correct horse battery", inviteToken: memberToken }).expect(201);

    await member.delete("/api/workspace").send({ confirmName: "tenant-a workspace" }).expect(403);
    await a.user.agent.delete("/api/workspace").send({ confirmName: "wrong" }).expect(400);
    await a.user.agent.delete("/api/workspace").send({ confirmName: "tenant-a workspace" }).expect(200);

    expect(telegram.webhooks.has(VALID_BOT_TOKEN)).toBe(false);
    expect(github.deleted).toContain(111);
    const ws = a.user.workspaceId;
    for (const count of [
      db.workspace.count({ where: { id: ws } }),
      db.issue.count({ where: { workspaceId: ws } }),
      db.message.count({ where: { workspaceId: ws } }),
      db.task.count({ where: { workspaceId: ws } }),
      db.draftReply.count({ where: { workspaceId: ws } }),
      db.auditEvent.count({ where: { workspaceId: ws } }),
      db.repository.count({ where: { workspaceId: ws } }),
      db.user.count({ where: { email: { in: [a.user.email, "member-del@example.test"] } } }),
    ]) {
      expect(await count).toBe(0);
    }
    await a.user.agent.get("/api/me").expect(401);
    await member.get("/api/me").expect(401);
    // Its runner token is dead too.
    await request(app).get(`/api/agent/tasks/${a.fix.id}`).set("authorization", `Bearer ${a.fixToken}`).expect(401);
    await other.agent.get("/api/me").expect(200);
  });
});
