import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { matchRepos, parseCodeWorkspace } from "../src/systems/service.js";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";
import { FakeGitHub } from "./fakes.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

const REPOS = [
  { id: 501, fullName: "acme/backend", topics: ["fixloop-system-shop"] },
  { id: 502, fullName: "acme/risk-service", topics: ["fixloop-system-shop"] },
  { id: 503, fullName: "acme/poket-widget", topics: [] },
  { id: 504, fullName: "acme/marketing-site", topics: [] },
];

const CODE_WORKSPACE = `{
  // the folders of the product
  "folders": [
    { "path": "backend" },
    { "path": "../risk_service" }, /* underscore vs dash */
    { "path": "C:\\\\dev\\\\poket-widget\\\\" },
    { "path": "not-on-github" },
  ],
  "settings": {},
}`;

let chat = 3000;
async function setup(installationId = 111) {
  const github = new FakeGitHub();
  const app = makeApp({ github, oidc: issuer.verifier() });
  const user = await signup(app, "sys");
  await connectGitHub(app, github, user, installationId, REPOS);
  for (const r of REPOS) github.workflows.add(r.fullName);
  const repos = Object.fromEntries((await db.repository.findMany({ where: { workspaceId: user.workspaceId } })).map((r) => [r.fullName.split("/")[1]!, r]));
  await user.agent.patch(`/api/github/repositories/${repos.backend!.id}`).send({ isInvestigationHome: true }).expect(200);
  chat += 1;
  const integ = await db.telegramIntegration.create({ data: { workspaceId: user.workspaceId, botId: "1", botUsername: "b", botTokenEnc: "x", webhookSecretHash: "y" } });
  const conv = await db.conversation.create({ data: { workspaceId: user.workspaceId, integrationId: integ.id, externalChatId: String(chat), endUserName: "Ada", endUserRef: "42" } });
  const issue = await db.issue.create({ data: { workspaceId: user.workspaceId, conversationId: conv.id, summary: "Checkout declined", category: "bug", severity: "high" } });
  await db.message.create({ data: { workspaceId: user.workspaceId, conversationId: conv.id, issueId: issue.id, direction: "inbound", text: "My payment was declined", sentAt: new Date(), idempotencyKey: `sys-${chat}` } });
  return { github, app, user, repos, issue };
}

async function runnerToken(app: ReturnType<typeof makeApp>, taskId: string, mode: string) {
  const attempt = await db.taskAttempt.findFirstOrThrow({ where: { taskId, number: 1 }, include: { task: { include: { repository: true } } } });
  const repo = attempt.task.repository;
  const jwt = await issuer.token({ run_id: String(attempt.githubRunId), repository: repo.fullName, repository_id: String(repo.githubRepoId) });
  const res = await request(app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId, attempt: 1, mode });
  expect(res.body.error?.message ?? null).toBeNull();
  return res.body.token as string;
}

const investigation = (extra: Record<string, unknown> = {}) => ({
  status: "insufficient_evidence",
  diagnosis: "The backend forwards the payment to the risk service, which declined it.",
  facts: [],
  hypotheses: ["The risk score threshold is too strict"],
  draft_reply: "We're still checking.",
  confidence: 0.4,
  suggested_next_step: "Look at the risk service",
  suggested_fix_repo: null,
  identity_verified: false,
  queries: [],
  files_examined: [],
  ...extra,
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

describe("importing a system", () => {
  it("reads .code-workspace folder names, with comments and trailing commas", () => {
    expect(parseCodeWorkspace(CODE_WORKSPACE)).toEqual(["backend", "risk_service", "poket-widget", "not-on-github"]);
    const { matched, unmatched } = matchRepos(["backend", "risk_service", "nope"], REPOS.map((r) => ({ id: String(r.id), fullName: r.fullName })));
    expect(matched.map((m) => m.fullName)).toEqual(["acme/backend", "acme/risk-service"]);
    expect(unmatched).toEqual(["nope"]);
    expect(() => parseCodeWorkspace("not json")).toThrow(/valid/);
  });

  it("imports from a workspace file or a GitHub topic; databases, service map and the workflow file", async () => {
    const { user, repos } = await setup();
    const res = await user.agent.post("/api/systems/import").send({ name: "Shop", codeWorkspace: CODE_WORKSPACE }).expect(201);
    expect(res.body.system.repositories.map((r: { fullName: string }) => r.fullName)).toEqual(["acme/backend", "acme/poket-widget", "acme/risk-service"]);
    expect(res.body.unmatched).toEqual(["not-on-github"]);
    // The investigation home is the hub.
    expect(res.body.system.hubRepoId).toBe(repos.backend!.id);
    const id = res.body.system.id as string;

    const patched = await user.agent
      .patch(`/api/systems/${id}`)
      .send({
        hubAccess: "github_app",
        databases: [{ name: "accounts", description: "users and orders" }, { name: "risk" }],
        serviceMap: { edges: [{ from: "poket-widget", to: "backend", via: "BACKEND_URL" }, { from: "backend", to: "risk-service", via: "RISK_SERVICE_URL" }] },
      })
      .expect(200);
    expect(patched.body.system.databases).toEqual([
      { name: "accounts", description: "users and orders", secret: "FIXLOOP_DB_ACCOUNTS" },
      { name: "risk", description: null, secret: "FIXLOOP_DB_RISK" },
    ]);
    expect(patched.body.system.serviceMap.edges).toHaveLength(2);
    await user.agent.patch(`/api/systems/${id}`).send({ databases: [{ name: "Bad-Name" }] }).expect(400);
    await user.agent.patch(`/api/systems/${id}`).send({ databases: [{ name: "a" }, { name: "a" }] }).expect(400);

    const detail = await user.agent.get(`/api/systems/${id}`).expect(200);
    expect(detail.body.workflowTemplate).toContain("accounts=${{ secrets.FIXLOOP_DB_ACCOUNTS }}");
    expect(detail.body.workflowTemplate).toContain("risk=${{ secrets.FIXLOOP_DB_RISK }}");
    expect(detail.body.workflowTemplate).toContain("actions/create-github-app-token@");
    expect(detail.body.workflowTemplate).toContain("hub-token: ${{ steps.hub.outputs.token || secrets.FIXLOOP_HUB_TOKEN }}");

    // Removing the hub repo from the system clears the hub.
    await user.agent.patch(`/api/systems/${id}`).send({ repositoryIds: [repos["risk-service"]!.id] }).expect(200);
    expect((await user.agent.get(`/api/systems/${id}`).expect(200)).body.system.hubRepoId).toBeNull();
    await user.agent.patch(`/api/systems/${id}`).send({ hubRepoId: repos["marketing-site"]!.id }).expect(400);

    // By topic.
    const topic = await user.agent.post("/api/systems/import").send({ name: "Shop 2", topic: "fixloop-system-shop" }).expect(201);
    expect(topic.body.system.repositories.map((r: { fullName: string }) => r.fullName)).toEqual(["acme/backend", "acme/risk-service"]);
    await user.agent.post("/api/systems/import").send({ name: "Shop 2", topic: "fixloop-system-shop" }).expect(409);
    await user.agent.post("/api/systems/import").send({ name: "None", topic: "nothing-here" }).expect(400);
  });

  it("another workspace can't see or use a system or its repos", async () => {
    const a = await setup();
    const sys = (await a.user.agent.post("/api/systems").send({ name: "Shop", repositoryIds: [a.repos.backend!.id] }).expect(201)).body.system;
    const b = await setup(222);
    expect((await b.user.agent.get("/api/systems").expect(200)).body.systems).toEqual([]);
    await b.user.agent.get(`/api/systems/${sys.id}`).expect(404);
    await b.user.agent.patch(`/api/systems/${sys.id}`).send({ name: "x" }).expect(404);
    await b.user.agent.delete(`/api/systems/${sys.id}`).expect(404);
    await b.user.agent.post("/api/systems").send({ name: "Steal", repositoryIds: [a.repos.backend!.id] }).expect(400);
    await b.user.agent.patch(`/api/issues/${b.issue.id}`).send({ systemId: sys.id }).expect(400);
  });
});

describe("jobs in a system", () => {
  it("investigations run in the system's hub repo and get the system in their payload", async () => {
    const { app, user, repos, issue } = await setup();
    const sys = (await user.agent.post("/api/systems").send({ name: "Shop", repositoryIds: [repos.backend!.id, repos["risk-service"]!.id], hubRepoId: repos["risk-service"]!.id }).expect(201)).body.system;
    await user.agent.patch(`/api/systems/${sys.id}`).send({ hubAccess: "token", databases: [{ name: "risk" }], serviceMap: { edges: [{ from: "backend", to: "risk-service", via: "RISK_SERVICE_URL" }] } }).expect(200);
    const inv = await user.agent.post(`/api/issues/${issue.id}/investigate`).send({});
    expect(inv.body.error ?? null).toBeNull();
    const task = inv.body.task;
    expect(task.repository ?? (await db.repository.findUniqueOrThrow({ where: { id: task.repositoryId } })).fullName).toBe("acme/risk-service");
    const token = await runnerToken(app, task.id, "investigate");
    const payload = (await request(app).get(`/api/agent/tasks/${task.id}`).set("authorization", `Bearer ${token}`).expect(200)).body;
    expect(payload.system).toEqual({
      name: "Shop",
      description: null,
      hub: true,
      repositories: [{ full_name: "acme/backend", description: null, default_branch: "main" }],
      service_map: { edges: [{ from: "backend", to: "risk-service", via: "RISK_SERVICE_URL" }] },
      databases: [{ name: "risk", description: null }],
    });
  });

  it("without hub access, an investigation hands over to another repo of the system, at most 3 hops", async () => {
    const { app, github, user, repos, issue } = await setup();
    await user.agent.post("/api/systems").send({ name: "Shop", repositoryIds: [repos.backend!.id, repos["risk-service"]!.id] }).expect(201);
    const first = (await user.agent.post(`/api/issues/${issue.id}/investigate`).send({}).expect(201)).body.task;
    const t1 = await runnerToken(app, first.id, "investigate");
    await request(app)
      .post(`/api/agent/tasks/${first.id}/result`)
      .set("authorization", `Bearer ${t1}`)
      .send({ attempt: 1, outcome: "succeeded", result: investigation({ continue_in_repo: "acme/risk-service", handoff_notes: "Check the score threshold for merchant 12" }) })
      .expect(200);

    // No draft from the hop; a follow-up runs in the risk service with the findings.
    expect(await db.draftReply.count({ where: { issueId: issue.id } })).toBe(0);
    const follow = await db.task.findFirstOrThrow({ where: { parentTaskId: first.id } });
    expect(follow).toMatchObject({ type: "investigate", repositoryId: repos["risk-service"]!.id, state: "dispatched" });
    expect((follow.instructions as { previousFindings: unknown[] }).previousFindings).toEqual([
      expect.objectContaining({ repository: "acme/backend", handoffNotes: "Check the score threshold for merchant 12" }),
    ]);
    expect(github.dispatches.at(-1)!.fullName).toBe("acme/risk-service");
    expect((await db.issue.findUniqueOrThrow({ where: { id: issue.id } })).status).toBe("investigating");

    // A repo outside the system is never a hand-over target: the draft is kept instead.
    const t2 = await runnerToken(app, follow.id, "investigate");
    await request(app)
      .post(`/api/agent/tasks/${follow.id}/result`)
      .set("authorization", `Bearer ${t2}`)
      .send({ attempt: 1, outcome: "succeeded", result: investigation({ continue_in_repo: "acme/marketing-site", draft_reply: "The risk check declined it; we're adjusting." }) })
      .expect(200);
    expect(await db.task.count({ where: { parentTaskId: follow.id } })).toBe(0);
    expect((await db.draftReply.findFirstOrThrow({ where: { issueId: issue.id } })).body).toContain("risk check");
  });

  it("a cross-repo fix is one change set; PR webhooks update each PR", async () => {
    const { app, user, repos, issue } = await setup();
    await user.agent.post("/api/systems").send({ name: "Shop", repositoryIds: [repos.backend!.id, repos["poket-widget"]!.id] }).expect(201);
    const fix = (await user.agent.post(`/api/issues/${issue.id}/fix`).send({ repositoryId: repos.backend!.id }).expect(201)).body.task;
    const t = await runnerToken(app, fix.id, "fix");
    await request(app)
      .post(`/api/agent/tasks/${fix.id}/result`)
      .set("authorization", `Bearer ${t}`)
      .send({
        attempt: 1,
        outcome: "succeeded",
        result: {
          status: "pr_opened",
          summary: "Fixed the amount rounding in both",
          files_changed: [{ path: "src/a.ts", additions: 1, deletions: 1 }],
          tests: { status: "passed", command: "npm test", output_excerpt: "ok" },
          pr: { number: 17, url: "https://github.com/acme/backend/pull/17", branch: "fixloop/x", draft: false },
          pull_requests: [
            { repository: "acme/poket-widget", number: 4, url: "https://github.com/acme/poket-widget/pull/4", branch: "fixloop/x", merge_order: 2 },
            { repository: "acme/backend", number: 17, url: "https://github.com/acme/backend/pull/17", branch: "fixloop/x", merge_order: 1 },
          ],
        },
      })
      .expect(200);
    const detail = async () => (await user.agent.get(`/api/tasks/${fix.id}`).expect(200)).body.task.changeSet;
    expect(await detail()).toMatchObject({ merged: 0, total: 2, pullRequests: [{ repository: "acme/backend", mergeOrder: 1 }, { repository: "acme/poket-widget", mergeOrder: 2 }] });

    await webhook(app, "pull_request", { action: "closed", number: 17, pull_request: { number: 17, merged: true }, repository: { id: 501, full_name: "acme/backend" } }, "cs-1");
    expect(await detail()).toMatchObject({ merged: 1, total: 2 });
    await webhook(app, "pull_request", { action: "closed", number: 4, pull_request: { number: 4, merged: true }, repository: { id: 503, full_name: "acme/poket-widget" } }, "cs-2");
    expect(await detail()).toMatchObject({ merged: 2, total: 2 });
    // A late "closed" doesn't undo a merge.
    await webhook(app, "pull_request", { action: "closed", number: 4, pull_request: { number: 4, merged: false }, repository: { id: 503, full_name: "acme/poket-widget" } }, "cs-3");
    expect(await detail()).toMatchObject({ merged: 2 });
  });
});
