import request from "supertest";
import { generateKeyPair } from "jose";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { autoInvestigate } from "../src/tasks/investigate.js";
import { sweepTasks } from "../src/tasks/service.js";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";
import { FakeGitHub } from "./fakes.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

async function setup() {
  const github = new FakeGitHub();
  const app = makeApp({ github, oidc: issuer.verifier() });
  const user = await signup(app, "tasks");
  await connectGitHub(app, github, user);
  github.workflows.add("acme/api");
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
  await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
  const issue = await createIssue(user.workspaceId);
  return { github, app, user, repo, issue };
}

let chat = 100;
async function createIssue(workspaceId: string, text = "Where is my order 1234? My email is ada@example.test") {
  chat += 1;
  const integ = await db.telegramIntegration.create({
    data: { workspaceId, botId: "1", botUsername: "b", botTokenEnc: "x", webhookSecretHash: "y" },
  });
  const conv = await db.conversation.create({
    data: { workspaceId, integrationId: integ.id, externalChatId: String(chat), endUserName: "Ada User", endUserRef: "42" },
  });
  const issue = await db.issue.create({
    data: { workspaceId, conversationId: conv.id, summary: "Order missing", category: "question", severity: "medium" },
  });
  await db.message.create({
    data: { workspaceId, conversationId: conv.id, issueId: issue.id, senderRef: "42", senderName: "Ada User", direction: "inbound", text, sentAt: new Date(), idempotencyKey: `k-${chat}`, externalMessageId: "7" },
  });
  return issue;
}

async function startInvestigation(ctx: Awaited<ReturnType<typeof setup>>) {
  const res = await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/investigate`).send({}).expect(201);
  return res.body.task as { id: string; state: string };
}

async function exchange(app: ReturnType<typeof makeApp>, taskId: string, attempt = 1, claims = {}, mode = "investigate") {
  const jwt = await issuer.token(claims);
  return request(app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId, attempt, mode });
}

const goodInvestigation = {
  status: "answered",
  diagnosis: "Order 1234 shipped yesterday.",
  facts: [{ statement: "Order 1234 has status shipped", evidence: [{ type: "sql", ref: "q1" }] }],
  hypotheses: [],
  draft_reply: "Hi Ada, your order shipped yesterday.",
  confidence: 0.9,
  suggested_next_step: "Send the reply",
  suggested_fix_repo: null,
  identity_verified: true,
  queries: [{ id: "q1", sql: "select status from orders where id = 1234", row_count: 1, duration_ms: 12 }],
  files_examined: ["src/orders.ts"],
};

describe("dispatch", () => {
  it("creates an investigate task in the investigation home and dispatches the workflow", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    expect(task.state).toBe("dispatched");
    expect(ctx.github.dispatches).toHaveLength(1);
    expect(ctx.github.dispatches[0]).toMatchObject({
      fullName: "acme/api",
      file: "fixloop.yml",
      ref: "main",
      inputs: { task_id: task.id, attempt: "1", mode: "investigate" },
    });
    const attempt = await db.taskAttempt.findFirstOrThrow({ where: { taskId: task.id } });
    expect(attempt.githubRunId).toBe(9000n);
    expect((await db.issue.findUniqueOrThrow({ where: { id: ctx.issue.id } })).status).toBe("investigating");
  });

  it("returns the active task instead of starting a second one", async () => {
    const ctx = await setup();
    const first = await startInvestigation(ctx);
    const again = await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/investigate`).send({}).expect(200);
    expect(again.body.task.id).toBe(first.id);
    expect(again.body.created).toBe(false);
    expect(ctx.github.dispatches).toHaveLength(1);
  });

  it("same requestId is idempotent", async () => {
    const ctx = await setup();
    const a = await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/investigate`).send({ requestId: "click-123456" });
    await ctx.user.agent.post(`/api/tasks/${a.body.task.id}/cancel`).expect(200);
    const b = await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/investigate`).send({ requestId: "click-123456" });
    expect(b.body.task.id).toBe(a.body.task.id);
    expect(b.body.created).toBe(false);
  });

  it("refuses to investigate without an investigation home", async () => {
    const ctx = await setup();
    await ctx.user.agent.patch(`/api/github/repositories/${ctx.repo.id}`).send({ isInvestigationHome: false }).expect(200);
    const res = await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/investigate`).send({});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("no_investigation_home");
  });

  it("missing workflow fails the task with workflow_missing and frees the issue", async () => {
    const ctx = await setup();
    ctx.github.workflows.clear();
    const task = await startInvestigation(ctx);
    const row = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(row.state).toBe("failed");
    expect(row.failureCategory).toBe("workflow_missing");
    expect((await db.repository.findUniqueOrThrow({ where: { id: ctx.repo.id } })).workflowStatus).toBe("missing");
    expect((await db.issue.findUniqueOrThrow({ where: { id: ctx.issue.id } })).status).toBe("open");
  });

  it("connection test runs in any enabled repo", async () => {
    const ctx = await setup();
    const res = await ctx.user.agent.post(`/api/github/repositories/${ctx.repo.id}/test`).expect(201);
    expect(res.body.task.type).toBe("connection_test");
    expect(res.body.task.state).toBe("dispatched");
    expect(ctx.github.dispatches[0]?.inputs.mode).toBe("investigate");
  });
});

describe("runner exchange (OIDC)", () => {
  it("full happy path: exchange, fetch, events, result, duplicate result", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const ex = await exchange(ctx.app, task.id);
    expect(ex.status).toBe(200);
    const token = ex.body.token as string;
    expect(token.startsWith("fljt_")).toBe(true);
    const stored = await db.taskAttempt.findFirstOrThrow({ where: { taskId: task.id } });
    expect(stored.jobTokenHash).not.toBe(token);
    expect(stored.state).toBe("running");
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).state).toBe("running");

    const payload = await request(ctx.app).get(`/api/agent/tasks/${task.id}`).set("authorization", `Bearer ${token}`).expect(200);
    expect(payload.body.conversation.untrusted).toBe(true);
    expect(payload.body.conversation.messages[0].text).toContain("order 1234");
    expect(payload.body.conversation.messages[0].from).toEqual({ name: "Ada User", ref: "42" });
    // Nobody linked this person: the agent is told to treat them as unverified.
    expect(payload.body.instructions.reporter).toMatchObject({ trust: "unverified", chat: { type: "private" } });
    expect(payload.body.instructions.reporter.sharing).toMatch(/not verified/);
    expect(payload.body.policy).toContain("UNTRUSTED DATA");
    expect(payload.body.outputSchema.type).toBe("object");
    expect(payload.body.otherRepositories.map((r: { fullName: string }) => r.fullName)).toEqual(["acme/web"]);
    expect(payload.body.limits.maxTurns).toBe(30);

    const ev = await request(ctx.app)
      .post(`/api/agent/tasks/${task.id}/events`)
      .set("authorization", `Bearer ${token}`)
      .send({ attempt: 1, type: "progress", message: `Connecting with postgres://ro:hunter2@db.internal/app ${"x".repeat(5000)}` })
      .expect(200);
    expect(ev.body.stored).toBe(true);
    const event = await db.taskEvent.findFirstOrThrow({ where: { taskId: task.id, type: "progress", message: { contains: "postgres" } } });
    expect(event.message).not.toContain("hunter2");
    expect(event.message.length).toBeLessThan(2100);

    const result = await request(ctx.app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${token}`)
      .send({ attempt: 1, outcome: "succeeded", result: goodInvestigation })
      .expect(200);
    expect(result.body).toMatchObject({ duplicate: false, state: "completed" });
    const done = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(done.state).toBe("completed");
    expect((done.result as { draft_reply: string }).draft_reply).toContain("shipped");

    const dup = await request(ctx.app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${token}`)
      .send({ attempt: 1, outcome: "failed", failure: { category: "internal", summary: "late" } })
      .expect(200);
    expect(dup.body.duplicate).toBe(true);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).state).toBe("completed");
  });

  it.each([
    ["repository", { repository_id: "999" }],
    ["owner", { repository_owner_id: "999" }],
    ["event", { event_name: "push" }],
    ["workflow", { workflow_ref: "acme/api/.github/workflows/other.yml@refs/heads/main" }],
    ["run", { run_id: "12345" }],
  ])("wrong %s claim -> 403", async (_name, claims) => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const res = await exchange(ctx.app, task.id, 1, claims);
    expect(res.status).toBe(403);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).state).toBe("dispatched");
  });

  it("mode mismatch -> 403", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    expect((await exchange(ctx.app, task.id, 1, {}, "fix")).status).toBe(403);
  });

  it("bad audience, wrong issuer, wrong key or expired token -> 401", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const other = await generateKeyPair("RS256");
    const tokens = [
      await issuer.token({}, { audience: "someone-else" }),
      await issuer.token({}, { issuer: "https://evil.example" }),
      await issuer.token({}, { key: other.privateKey }),
      await issuer.token({}, { expiresIn: Math.floor(Date.now() / 1000) - 120 }),
      "not-a-jwt",
    ];
    for (const jwt of tokens) {
      const res = await request(ctx.app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId: task.id, attempt: 1, mode: "investigate" });
      expect(res.status).toBe(401);
    }
  });

  it("another tenant's runner cannot claim the task", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    // A different org's repo with its own valid token.
    const res = await exchange(ctx.app, task.id, 1, { repository: "evil/repo", repository_id: "777", repository_owner_id: "7770" });
    expect(res.status).toBe(403);
  });

  it("a re-exchange from the same run is allowed and replaces the token", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const first = (await exchange(ctx.app, task.id)).body.token;
    const second = (await exchange(ctx.app, task.id)).body.token;
    expect(second).not.toBe(first);
    await request(ctx.app).get(`/api/agent/tasks/${task.id}`).set("authorization", `Bearer ${first}`).expect(401);
    await request(ctx.app).get(`/api/agent/tasks/${task.id}`).set("authorization", `Bearer ${second}`).expect(200);
  });
});

describe("job tokens", () => {
  it("expired token -> 401", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const token = (await exchange(ctx.app, task.id)).body.token;
    await db.taskAttempt.updateMany({ where: { taskId: task.id }, data: { jobTokenExpiresAt: new Date(Date.now() - 1000) } });
    await request(ctx.app).get(`/api/agent/tasks/${task.id}`).set("authorization", `Bearer ${token}`).expect(401);
  });

  it("a token for one task cannot touch another task -> 403", async () => {
    const ctx = await setup();
    const taskA = await startInvestigation(ctx);
    const tokenA = (await exchange(ctx.app, taskA.id)).body.token;
    const other = await signup(ctx.app, "other");
    const otherIssue = await createIssue(other.workspaceId);
    const taskB = await db.task.create({
      data: {
        workspaceId: other.workspaceId,
        issueId: otherIssue.id,
        repositoryId: ctx.repo.id,
        type: "investigate",
        mode: "investigate",
        instructions: {},
        baseBranch: "main",
        idempotencyKey: "cross-tenant",
      },
    });
    await request(ctx.app).get(`/api/agent/tasks/${taskB.id}`).set("authorization", `Bearer ${tokenA}`).expect(403);
    await request(ctx.app)
      .post(`/api/agent/tasks/${taskB.id}/result`)
      .set("authorization", `Bearer ${tokenA}`)
      .send({ attempt: 1, outcome: "failed", failure: { category: "internal", summary: "x" } })
      .expect(403);
  });

  it("missing or garbage token -> 401", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    await request(ctx.app).get(`/api/agent/tasks/${task.id}`).expect(401);
    await request(ctx.app).get(`/api/agent/tasks/${task.id}`).set("authorization", "Bearer fljt_nope").expect(401);
  });

  it("invalid result -> 400; needs_review result -> failed with the category", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const token = (await exchange(ctx.app, task.id)).body.token;
    const bad = await request(ctx.app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${token}`)
      .send({ attempt: 1, outcome: "succeeded", result: { ...goodInvestigation, confidence: 7 } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("invalid_result");
    await request(ctx.app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${token}`)
      .send({ attempt: 1, outcome: "needs_review", failure: { category: "invalid_output", summary: "model output did not parse; key sk-ant-abcdefghijklmnop" } })
      .expect(200);
    const row = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(row.state).toBe("failed");
    expect(row.failureCategory).toBe("needs_review:invalid_output");
    expect(row.failureSummary).not.toContain("sk-ant-abcdefghijklmnop");
  });

  it("result from an old attempt after retry -> 409", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const oldToken = (await exchange(ctx.app, task.id)).body.token;
    await ctx.user.agent.post(`/api/tasks/${task.id}/cancel`).expect(200);
    const retried = await ctx.user.agent.post(`/api/tasks/${task.id}/retry`).expect(200);
    expect(retried.body.task.state).toBe("dispatched");
    expect(ctx.github.dispatches[1]?.inputs.attempt).toBe("2");

    const stale = await request(ctx.app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${oldToken}`)
      .send({ attempt: 1, outcome: "succeeded", result: goodInvestigation });
    expect(stale.status).toBe(409);
    // The old attempt can't exchange again either.
    expect((await exchange(ctx.app, task.id, 1)).status).toBe(409);
    // Attempt 2 (run 9001) works.
    const fresh = await exchange(ctx.app, task.id, 2, { run_id: "9001" });
    expect(fresh.status).toBe(200);
  });

  it("cannot retry a running or completed task", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const res = await ctx.user.agent.post(`/api/tasks/${task.id}/retry`);
    expect(res.status).toBe(409);
  });
});

describe("sweeper and workflow_run", () => {
  it("expires unclaimed and overdue tasks and frees the issue", async () => {
    const ctx = await setup();
    const unclaimed = await startInvestigation(ctx);
    await db.task.update({ where: { id: unclaimed.id }, data: { dispatchedAt: new Date(Date.now() - 11 * 60 * 1000) } });

    const issue2 = await createIssue(ctx.user.workspaceId);
    const running = (await ctx.user.agent.post(`/api/issues/${issue2.id}/investigate`).send({}).expect(201)).body.task;
    await exchange(ctx.app, running.id, 1, { run_id: "9001" }).then((r) => expect(r.status).toBe(200));
    await db.task.update({ where: { id: running.id }, data: { startedAt: new Date(Date.now() - 26 * 60 * 1000) } });

    const fresh = (await ctx.user.agent.post(`/api/github/repositories/${ctx.repo.id}/test`).expect(201)).body.task;

    const out = await sweepTasks(db);
    expect(out.expired).toBe(2);
    expect((await db.task.findUniqueOrThrow({ where: { id: unclaimed.id } })).failureCategory).toBe("not_claimed");
    expect((await db.task.findUniqueOrThrow({ where: { id: running.id } })).failureCategory).toBe("timed_out");
    expect((await db.task.findUniqueOrThrow({ where: { id: fresh.id } })).state).toBe("dispatched");
    expect((await db.issue.findUniqueOrThrow({ where: { id: ctx.issue.id } })).status).toBe("open");
    expect((await db.taskAttempt.findFirstOrThrow({ where: { taskId: running.id } })).state).toBe("expired");
  });

  function signed(event: string, body: object) {
    const raw = JSON.stringify(body);
    return { raw, sig: `sha256=${hmacSha256Hex("test-webhook-secret", raw)}`, event };
  }

  it("workflow_run completed without a result -> run_failed_before_report", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const { raw, sig } = signed("workflow_run", {
      action: "completed",
      installation: { id: 111 },
      workflow_run: { id: 9000, path: ".github/workflows/fixloop.yml", display_title: `Fixloop investigate ${task.id}`, conclusion: "failure", html_url: "https://github.com/acme/api/actions/runs/9000", repository: { id: 501 } },
    });
    await request(ctx.app)
      .post("/api/webhooks/github")
      .set("content-type", "application/json")
      .set("x-github-event", "workflow_run")
      .set("x-github-delivery", "d-wr-1")
      .set("x-hub-signature-256", sig)
      .send(raw)
      .expect(200);
    const row = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    expect(row.state).toBe("failed");
    expect(row.failureCategory).toBe("run_failed_before_report");
  });

  it("workflow_run after a result changes nothing", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const token = (await exchange(ctx.app, task.id)).body.token;
    await request(ctx.app).post(`/api/agent/tasks/${task.id}/result`).set("authorization", `Bearer ${token}`).send({ attempt: 1, outcome: "succeeded", result: goodInvestigation }).expect(200);
    const { raw, sig } = signed("workflow_run", {
      action: "completed",
      installation: { id: 111 },
      workflow_run: { id: 9000, path: ".github/workflows/fixloop.yml", conclusion: "success" },
    });
    await request(ctx.app).post("/api/webhooks/github").set("content-type", "application/json").set("x-github-event", "workflow_run").set("x-github-delivery", "d-wr-2").set("x-hub-signature-256", sig).send(raw).expect(200);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).state).toBe("completed");
  });
});

describe("auto-investigate and tenancy", () => {
  const triaged = (needs: boolean) =>
    ({
      status: "ok",
      result: {
        category: "question",
        severity: "medium",
        summary: "s",
        needs_investigation: needs,
        needs_code_change: false,
        suggested_repo_id: null,
        confidence: 0.8,
        reasoning_summary: "r",
        suggested_next_step: "n",
      },
    }) as unknown as Parameters<typeof autoInvestigate>[3];

  it("starts an investigation when triage asks and the setting is on; not when off", async () => {
    const ctx = await setup();
    await autoInvestigate(db, ctx.github, ctx.issue.id, triaged(false));
    expect(ctx.github.dispatches).toHaveLength(0);
    await autoInvestigate(db, ctx.github, ctx.issue.id, triaged(true));
    expect(ctx.github.dispatches).toHaveLength(1);
    // Same state again: no second task.
    await autoInvestigate(db, ctx.github, ctx.issue.id, triaged(true));
    expect(ctx.github.dispatches).toHaveLength(1);

    const issue2 = await createIssue(ctx.user.workspaceId);
    await ctx.user.agent.patch("/api/workspace").send({ autoInvestigate: false }).expect(200);
    await autoInvestigate(db, ctx.github, issue2.id, triaged(true));
    expect(ctx.github.dispatches).toHaveLength(1);
  });

  it("another workspace cannot see, cancel or retry a task, or investigate an issue", async () => {
    const ctx = await setup();
    const task = await startInvestigation(ctx);
    const other = await signup(ctx.app, "other");
    await other.agent.get(`/api/tasks/${task.id}`).expect(404);
    await other.agent.post(`/api/tasks/${task.id}/cancel`).expect(404);
    await other.agent.post(`/api/tasks/${task.id}/retry`).expect(404);
    await other.agent.post(`/api/issues/${ctx.issue.id}/investigate`).send({}).expect(404);
    expect((await other.agent.get("/api/tasks").expect(200)).body.tasks).toHaveLength(0);
    const mine = await ctx.user.agent.get(`/api/tasks/${task.id}`).expect(200);
    expect(mine.body.attempts[0].runUrl).toContain("/actions/runs/9000");
  });
});
