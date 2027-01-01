import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";
import { FakeGitHub, FakeTelegram, VALID_BOT_TOKEN } from "./fakes.js";
import { onTaskCompleted } from "../src/tasks/outcomes.js";

beforeEach(resetDb);

const stepState = (steps: Array<{ key: string; state: string }>) => Object.fromEntries(steps.map((s) => [s.key, s.state]));

describe("setup status", () => {
  it("follows real progress from nothing to a passed connection test", async () => {
    const github = new FakeGitHub();
    const telegram = new FakeTelegram();
    const app = makeApp({ github, telegram });
    const user = await signup(app, "setup");
    const get = async () => (await user.agent.get("/api/workspace/setup").expect(200)).body;
    const step = (s: { steps: Array<{ key: string }> }, key: string) => s.steps.find((x) => x.key === key) as Record<string, unknown>;

    let s = await get();
    expect(s.complete).toBe(false);
    expect(s.live).toBe(false);
    expect(stepState(s.steps)).toEqual({ telegram: "todo", knowledge: "todo", try_it: "todo", github: "todo", repositories: "todo", workflow: "todo", connection_test: "todo" });
    expect(s.steps.map((x: { level: number }) => x.level)).toEqual([1, 1, 1, 2, 2, 2, 2]);
    expect(step(s, "telegram")).toMatchObject({ action: "connect_channel" });
    expect(step(s, "knowledge")).toMatchObject({ action: "add_knowledge" });
    expect(step(s, "try_it")).toMatchObject({ action: "test_message" });
    expect(step(s, "github")).toMatchObject({ action: "install_github" });

    // Connecting GitHub picks the main app by itself (acme/api over acme/web) and takes GitHub's descriptions.
    await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
    await connectGitHub(app, github, user, 111, [
      { id: 501, fullName: "acme/api", language: "TypeScript", description: "Orders API" },
      { id: 502, fullName: "acme/web", language: "TypeScript" },
    ]);
    const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
    expect(repo).toMatchObject({ isInvestigationHome: true, description: "Orders API", descriptionSource: "github", language: "TypeScript" });
    s = await get();
    expect(stepState(s.steps)).toMatchObject({ telegram: "done", github: "done", repositories: "done", workflow: "todo", connection_test: "todo" });
    expect(step(s, "workflow")).toMatchObject({ action: "add_helper_file" });
    const list = (await user.agent.get("/api/github/repositories").expect(200)).body;
    const url = new URL(list.repositories.find((r: { fullName: string }) => r.fullName === "acme/api").helperFileUrl);
    expect(url.pathname).toBe("/acme/api/new/main");
    expect(url.searchParams.get("filename")).toBe(".github/workflows/fixloop.yml");
    expect(url.searchParams.get("value")).toBe(list.workflowTemplate);

    // The helper file appears before any Claude key: no test yet (it would only fail).
    github.workflows.add("acme/api");
    await db.repository.updateMany({ where: { workspaceId: user.workspaceId }, data: { lastCheckedAt: null } });
    s = await get();
    expect(stepState(s.steps)).toMatchObject({ workflow: "done", connection_test: "todo" });
    expect(step(s, "connection_test")).toMatchObject({ detail: "Ready to check everything works", action: "run_test" });
    expect(await db.task.count({ where: { repositoryId: repo.id, type: "connection_test" } })).toBe(0);

    // The key is added on GitHub's own page (an organization secret here): the next poll finds it and starts the test once.
    github.secretsAllowed.add("acme/api");
    github.orgSecrets.set("acme/api", ["ANTHROPIC_API_KEY"]);
    await db.repository.updateMany({ where: { workspaceId: user.workspaceId }, data: { lastCheckedAt: null } });
    s = await get();
    await db.repository.updateMany({ where: { workspaceId: user.workspaceId }, data: { lastCheckedAt: null } });
    await get();
    expect(stepState(s.steps)).toMatchObject({ workflow: "done", connection_test: "todo" });
    expect(step(s, "connection_test").detail).toContain("Checking everything works");
    const tests = await db.task.findMany({ where: { repositoryId: repo.id, type: "connection_test" } });
    expect(tests).toHaveLength(1);
    expect(tests[0]!.instructions).toEqual({ kind: "connection_test", describe: true });
    expect(github.dispatches.filter((d) => d.fullName === "acme/api")).toHaveLength(1);
    const test = tests[0]!;

    // A failed test: one sentence, why, and one button.
    await db.task.update({ where: { id: test.id }, data: { state: "failed", failureCategory: "model_auth_failed" } });
    s = await get();
    expect(step(s, "connection_test")).toMatchObject({ state: "action_needed", detail: "Your Claude key didn't work", action: "add_claude_key" });
    expect(step(s, "connection_test").why).toBeTruthy();

    // The run finished but Claude's check failed: not done.
    await db.task.update({ where: { id: test.id }, data: { state: "completed", failureCategory: null, result: { checks: [{ name: "oidc", ok: true, detail: "ok" }, { name: "anthropic", ok: false, detail: "401" }] } } });
    s = await get();
    expect(step(s, "connection_test")).toMatchObject({ state: "action_needed", action: "add_claude_key" });

    // A database address is saved but the check failed: that's a problem to fix, not "optional".
    await db.task.update({ where: { id: test.id }, data: { result: { checks: [{ name: "anthropic", ok: true, detail: "ok" }, { name: "database", ok: false, detail: "Could not connect: timeout" }] } } });
    s = await get();
    expect(step(s, "connection_test")).toMatchObject({ state: "action_needed", detail: "Claude works, but we couldn't read your database", action: "send_to_developer" });
    expect(step(s, "connection_test").fix).toContain("Could not connect: timeout");

    await db.task.update({ where: { id: test.id }, data: { result: { checks: [{ name: "anthropic", ok: true, detail: "ok" }, { name: "database", ok: false, detail: "Not configured" }], repo_description: "Takes orders and payments for the shop." } } });
    await onTaskCompleted(db, test.id);
    expect(await db.repository.findUniqueOrThrow({ where: { id: repo.id } })).toMatchObject({ description: "Takes orders and payments for the shop.", descriptionSource: "runner" });
    s = await get();
    expect(step(s, "connection_test").detail).toContain("isn't connected yet (optional)");
    // Level 2 is done, but Level 1 still needs Knowledge and a first message.
    expect(s.complete).toBe(false);
    expect(s.live).toBe(false);
    await user.agent.post("/api/knowledge/faqs").send({ question: "How long is delivery?", answer: "Two days." }).expect(201);
    const integ = await db.telegramIntegration.findFirstOrThrow({ where: { workspaceId: user.workspaceId } });
    const conv = await db.conversation.create({ data: { workspaceId: user.workspaceId, integrationId: integ.id, externalChatId: "77", endUserName: "Ada", endUserRef: "77" } });
    await db.message.create({ data: { workspaceId: user.workspaceId, conversationId: conv.id, senderRef: "77", senderName: "Ada", direction: "inbound", text: "Hi", sentAt: new Date(), idempotencyKey: "setup-first", externalMessageId: "1" } });
    s = await get();
    expect(stepState(s.steps)).toMatchObject({ knowledge: "done", try_it: "done" });
    expect(s.live).toBe(true);
    expect(s.complete).toBe(true);
  });

  it("asks which repo talks to the database when two look the same; a person's description is never replaced", async () => {
    const github = new FakeGitHub();
    const app = makeApp({ github });
    const user = await signup(app, "tie");
    await connectGitHub(app, github, user, 112, [
      { id: 601, fullName: "acme/orders-api", language: "Go" },
      { id: 602, fullName: "acme/billing-api", language: "Go" },
    ]);
    const s = (await user.agent.get("/api/workspace/setup").expect(200)).body;
    const repos = s.steps.find((x: { key: string }) => x.key === "repositories");
    expect(repos).toMatchObject({ state: "action_needed", action: "choose_home", detail: "Which one talks to your database?" });
    expect(repos.candidates).toHaveLength(2);
    const list = (await user.agent.get("/api/github/repositories").expect(200)).body;
    expect(list.homeCandidates).toHaveLength(2);

    const r = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/orders-api" } });
    await user.agent.patch(`/api/github/repositories/${r.id}`).send({ description: "Our orders", isInvestigationHome: true }).expect(200);
    expect(await db.repository.findUniqueOrThrow({ where: { id: r.id } })).toMatchObject({ descriptionSource: "user", isInvestigationHome: true });
    github.workflows.add("acme/orders-api");
    const t = (await user.agent.post(`/api/github/repositories/${r.id}/test`).expect(201)).body.task;
    expect((await db.task.findUniqueOrThrow({ where: { id: t.id } })).instructions).toEqual({ kind: "connection_test", describe: false });
  });
});

describe("overview and jobs", () => {
  it("counts issues by status, running jobs and open PRs; failed jobs carry a fix", async () => {
    const github = new FakeGitHub();
    const app = makeApp({ github });
    const user = await signup(app, "overview");
    await connectGitHub(app, github, user);
    github.workflows.add("acme/api");
    const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
    const t = (await user.agent.post(`/api/github/repositories/${repo.id}/test`).expect(201)).body.task;
    await db.task.update({ where: { id: t.id }, data: { state: "failed", failureCategory: "pr_failed", finishedAt: new Date() } });

    const o = (await user.agent.get("/api/workspace/overview").expect(200)).body;
    expect(o).toMatchObject({ jobs: { running: 0, failedLast7Days: 1 }, prsOpen: 0, setupComplete: false });
    expect(o.activity.length).toBeGreaterThan(0);

    const jobs = (await user.agent.get("/api/tasks?type=connection_test").expect(200)).body.tasks;
    expect(jobs[0].failureHelp.fix).toContain("Allow GitHub Actions to create and approve pull requests");
    expect(jobs[0].repository).toBe("acme/api");
    expect((await user.agent.get("/api/tasks?type=fix").expect(200)).body.tasks).toHaveLength(0);
  });
});

describe("members and invites", () => {
  it("owner invites; the link joins the workspace once as a member", async () => {
    const app = makeApp();
    const owner = await signup(app, "owner");
    const inv = (await owner.agent.post("/api/workspace/invites").expect(201)).body;
    const token = new URL(inv.url).searchParams.get("invite")!;
    expect(token).toMatch(/^flinv_/);
    expect(await db.workspaceInvite.count({ where: { tokenHash: token } })).toBe(0); // only the hash is stored

    expect((await request(app).get(`/api/auth/invites/${token}`).expect(200)).body.workspaceName).toBe("owner workspace");

    const agent = request.agent(app);
    const joined = await agent.post("/api/auth/signup").send({ email: "teammate@example.test", password: "correct horse battery", inviteToken: token }).expect(201);
    expect(joined.body.workspace.id).toBe(owner.workspaceId);
    const me = (await agent.get("/api/me").expect(200)).body;
    expect(me).toMatchObject({ role: "agent", workspace: { id: owner.workspaceId } });

    // Used once only.
    await request(app).post("/api/auth/signup").send({ email: "second@example.test", password: "correct horse battery", inviteToken: token }).expect(400);
    expect(await db.user.count({ where: { email: "second@example.test" } })).toBe(0);
    await request(app).get(`/api/auth/invites/${token}`).expect(404);

    // Members can't invite or change the workspace; they can read it.
    await agent.post("/api/workspace/invites").expect(403);
    await agent.patch("/api/workspace").send({ name: "x" }).expect(403);
    const ws = (await agent.get("/api/workspace").expect(200)).body;
    expect(ws.members).toHaveLength(2);

    // Removing the member ends their session.
    await owner.agent.delete(`/api/workspace/members/${joined.body.user.id}`).expect(200);
    await agent.get("/api/me").expect(401);
    await owner.agent.delete(`/api/workspace/members/${owner.userId}`).expect(400);
  });

  it("expired and revoked invites don't work, and invites stay inside their workspace", async () => {
    const app = makeApp();
    const owner = await signup(app, "owner2");
    const other = await signup(app, "other");
    const inv = (await owner.agent.post("/api/workspace/invites").expect(201)).body;
    const token = new URL(inv.url).searchParams.get("invite")!;

    await other.agent.delete(`/api/workspace/invites/${inv.invite.id}`).expect(404);
    expect((await other.agent.get("/api/workspace/invites").expect(200)).body.invites).toHaveLength(0);
    await other.agent.delete(`/api/workspace/members/${owner.userId}`).expect(404);

    await db.workspaceInvite.update({ where: { id: inv.invite.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await request(app).post("/api/auth/signup").send({ email: "late@example.test", password: "correct horse battery", inviteToken: token }).expect(400);

    const inv2 = (await owner.agent.post("/api/workspace/invites").expect(201)).body;
    expect((await owner.agent.get("/api/workspace/invites").expect(200)).body.invites).toHaveLength(1);
    await owner.agent.delete(`/api/workspace/invites/${inv2.invite.id}`).expect(200);
    const token2 = new URL(inv2.url).searchParams.get("invite")!;
    await request(app).get(`/api/auth/invites/${token2}`).expect(404);

    // Signup without invite still needs a workspace name.
    await request(app).post("/api/auth/signup").send({ email: "nows@example.test", password: "correct horse battery" }).expect(400);
  });
});
