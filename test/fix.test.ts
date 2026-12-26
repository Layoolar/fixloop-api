import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";
import { FakeGitHub } from "./fakes.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

let chat = 900;
async function setup() {
  const github = new FakeGitHub();
  const app = makeApp({ github, oidc: issuer.verifier() });
  const user = await signup(app, "fix");
  await connectGitHub(app, github, user);
  github.workflows.add("acme/api");
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
  await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
  chat += 1;
  const integ = await db.telegramIntegration.create({ data: { workspaceId: user.workspaceId, botId: "1", botUsername: "b", botTokenEnc: "x", webhookSecretHash: "y" } });
  const conv = await db.conversation.create({ data: { workspaceId: user.workspaceId, integrationId: integ.id, externalChatId: String(chat), endUserName: "Ada", endUserRef: "42" } });
  const issue = await db.issue.create({ data: { workspaceId: user.workspaceId, conversationId: conv.id, summary: "Checkout total wrong", category: "bug", severity: "high" } });
  await db.message.create({
    data: { workspaceId: user.workspaceId, conversationId: conv.id, issueId: issue.id, direction: "inbound", text: "Checkout total is wrong", sentAt: new Date(), idempotencyKey: `fx-${chat}`, externalMessageId: "7" },
  });
  return { github, app, user, repo, issue };
}

async function token(app: ReturnType<typeof makeApp>, taskId: string, mode: string) {
  // The run id the (fake) dispatch returned is bound to the attempt; the runner's OIDC token carries it.
  const attempt = await db.taskAttempt.findFirstOrThrow({ where: { taskId, number: 1 } });
  const jwt = await issuer.token({ run_id: String(attempt.githubRunId) });
  const res = await request(app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId, attempt: 1, mode });
  expect(res.body.error?.message ?? null).toBeNull();
  return res.body.token as string;
}

const investigation = {
  status: "needs_code_change",
  diagnosis: "add() subtracts.",
  facts: [{ statement: "calc.ts line 3 uses minus", evidence: [{ type: "code", ref: "src/calc.ts:3" }] }],
  hypotheses: [],
  draft_reply: "",
  confidence: 0.8,
  suggested_next_step: "Fix add()",
  suggested_fix_repo: "acme/api",
  identity_verified: false,
  queries: [],
  files_examined: ["src/calc.ts"],
};

const prResult = (draft: boolean, status: "pr_opened" | "tests_failed" = "pr_opened") => ({
  status,
  summary: "Fixed add()",
  files_changed: [{ path: "src/calc.ts", additions: 1, deletions: 1 }],
  tests: { status: draft ? "failed" : "passed", command: "npm test", output_excerpt: "ok" },
  pr: { number: 17, url: "https://github.com/acme/api/pull/17", branch: "fixloop/abc-fix", draft },
});

function webhook(app: ReturnType<typeof makeApp>, event: string, body: object, delivery: string) {
  const raw = JSON.stringify({ installation: { id: 111 }, ...body });
  return request(app)
    .post("/api/webhooks/github")
    .set("content-type", "application/json")
    .set("x-github-event", event)
    .set("x-github-delivery", delivery)
    .set("x-hub-signature-256", `sha256=${hmacSha256Hex("test-webhook-secret", raw)}`)
    .send(raw)
    .expect(200);
}

describe("create fix", () => {
  it("links to the latest investigation, passes its diagnosis, and dispatches in fix mode", async () => {
    const ctx = await setup();
    const inv = (await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/investigate`).send({}).expect(201)).body.task;
    const t1 = await token(ctx.app, inv.id, "investigate");
    await request(ctx.app).post(`/api/agent/tasks/${inv.id}/result`).set("authorization", `Bearer ${t1}`).send({ attempt: 1, outcome: "succeeded", result: investigation }).expect(200);

    const res = await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/fix`).send({ repositoryId: ctx.repo.id, notes: "Keep it small" }).expect(201);
    expect(res.body.task).toMatchObject({ type: "fix", mode: "fix", state: "dispatched", parentTaskId: inv.id });
    expect(ctx.github.dispatches.at(-1)).toMatchObject({ fullName: "acme/api", inputs: { mode: "fix", task_id: res.body.task.id } });
    const row = await db.task.findUniqueOrThrow({ where: { id: res.body.task.id } });
    expect(row.instructions).toMatchObject({ kind: "fix", diagnosis: "add() subtracts.", notes: "Keep it small", facts: [{ statement: "calc.ts line 3 uses minus" }] });
    expect((await db.issue.findUniqueOrThrow({ where: { id: ctx.issue.id } })).status).toBe("fix_in_progress");

    // The runner sees the instructions in its payload.
    const t2 = await token(ctx.app, row.id, "fix");
    const payload = (await request(ctx.app).get(`/api/agent/tasks/${row.id}`).set("authorization", `Bearer ${t2}`).expect(200)).body;
    expect(payload.instructions.diagnosis).toBe("add() subtracts.");
  });

  it("works without an investigation, uses the issue's target repo, and a second click returns the running task", async () => {
    const ctx = await setup();
    await db.issue.update({ where: { id: ctx.issue.id }, data: { targetRepoId: ctx.repo.id } });
    const a = await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/fix`).send({}).expect(201);
    expect(a.body.task.parentTaskId).toBeNull();
    const b = await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/fix`).send({}).expect(200);
    expect(b.body).toMatchObject({ created: false, task: { id: a.body.task.id } });
  });

  it("needs a repo, and only one of this workspace", async () => {
    const ctx = await setup();
    await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/fix`).send({}).expect(400);
    const other = await signup(ctx.app, "fix-other");
    await other.agent.post(`/api/issues/${ctx.issue.id}/fix`).send({ repositoryId: ctx.repo.id }).expect(404);
    await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/fix`).send({ repositoryId: "nope-not-a-repo" }).expect(400);
  });
});

describe("fix result and PR status", () => {
  async function toPr(draft = false) {
    const ctx = await setup();
    const task = (await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/fix`).send({ repositoryId: ctx.repo.id }).expect(201)).body.task;
    const t = await token(ctx.app, task.id, "fix");
    await request(ctx.app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${t}`)
      .send({ attempt: 1, outcome: "succeeded", result: prResult(draft, draft ? "tests_failed" : "pr_opened") })
      .expect(200);
    return { ...ctx, task };
  }

  it("a PR moves the issue to pr_opened and shows on the issue", async () => {
    const ctx = await toPr();
    expect((await db.issue.findUniqueOrThrow({ where: { id: ctx.issue.id } })).status).toBe("pr_opened");
    const detail = await ctx.user.agent.get(`/api/issues/${ctx.issue.id}`).expect(200);
    expect(detail.body.tasks[0]).toMatchObject({ state: "completed", pr: { number: 17, status: "open" }, result: { tests: { status: "passed" } } });
  });

  it("a draft PR from failing tests still links the PR", async () => {
    const ctx = await toPr(true);
    const row = await db.task.findUniqueOrThrow({ where: { id: ctx.task.id } });
    expect(row).toMatchObject({ state: "completed", prNumber: 17, prStatus: "open" });
  });

  it("no_change frees the issue", async () => {
    const ctx = await setup();
    const task = (await ctx.user.agent.post(`/api/issues/${ctx.issue.id}/fix`).send({ repositoryId: ctx.repo.id }).expect(201)).body.task;
    const t = await token(ctx.app, task.id, "fix");
    await request(ctx.app)
      .post(`/api/agent/tasks/${task.id}/result`)
      .set("authorization", `Bearer ${t}`)
      .send({ attempt: 1, outcome: "succeeded", result: { status: "no_change", summary: "Nothing to change", files_changed: [], tests: { status: "not_run", command: null, output_excerpt: null }, pr: null } })
      .expect(200);
    expect((await db.issue.findUniqueOrThrow({ where: { id: ctx.issue.id } })).status).toBe("open");
  });

  it("pull_request webhook tracks closed and merged, and ignores other PRs and repos", async () => {
    const ctx = await toPr();
    await webhook(ctx.app, "pull_request", { action: "closed", number: 99, pull_request: { number: 99, merged: true }, repository: { id: 501 } }, "pr-1");
    await webhook(ctx.app, "pull_request", { action: "closed", number: 17, pull_request: { number: 17, merged: true }, repository: { id: 999 } }, "pr-2");
    expect((await db.task.findUniqueOrThrow({ where: { id: ctx.task.id } })).prStatus).toBe("open");

    await webhook(ctx.app, "pull_request", { action: "closed", number: 17, pull_request: { number: 17, merged: false }, repository: { id: 501 } }, "pr-3");
    expect((await db.task.findUniqueOrThrow({ where: { id: ctx.task.id } })).prStatus).toBe("closed");
    await webhook(ctx.app, "pull_request", { action: "reopened", number: 17, pull_request: { number: 17 }, repository: { id: 501 } }, "pr-4");
    await webhook(ctx.app, "pull_request", { action: "closed", number: 17, pull_request: { number: 17, merged: true }, repository: { id: 501 } }, "pr-5");
    expect((await db.task.findUniqueOrThrow({ where: { id: ctx.task.id } })).prStatus).toBe("merged");
    // A late "closed" doesn't undo merged.
    await webhook(ctx.app, "pull_request", { action: "closed", number: 17, pull_request: { number: 17, merged: false }, repository: { id: 501 } }, "pr-6");
    expect((await db.task.findUniqueOrThrow({ where: { id: ctx.task.id } })).prStatus).toBe("merged");
    const events = await db.auditEvent.findMany({ where: { targetId: ctx.task.id, action: { startsWith: "pr." } } });
    expect(events.map((e) => e.action)).toEqual(expect.arrayContaining(["pr.closed", "pr.open", "pr.merged"]));
  });
});
