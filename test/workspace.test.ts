import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";
import { FakeGitHub, FakeTelegram, VALID_BOT_TOKEN } from "./fakes.js";

beforeEach(resetDb);

const stepState = (steps: Array<{ key: string; state: string }>) => Object.fromEntries(steps.map((s) => [s.key, s.state]));

describe("setup status", () => {
  it("follows real progress from nothing to a passed connection test", async () => {
    const github = new FakeGitHub();
    const telegram = new FakeTelegram();
    const app = makeApp({ github, telegram });
    const user = await signup(app, "setup");

    let s = (await user.agent.get("/api/workspace/setup").expect(200)).body;
    expect(s.complete).toBe(false);
    expect(stepState(s.steps)).toEqual({ telegram: "todo", github: "todo", repositories: "todo", workflow: "todo", connection_test: "todo" });
    expect(s.steps[0].fix).toContain("@BotFather");

    await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
    await connectGitHub(app, github, user);
    const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
    await db.repository.updateMany({ where: { workspaceId: user.workspaceId }, data: { enabled: false } });
    await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ enabled: true }).expect(200);
    s = (await user.agent.get("/api/workspace/setup").expect(200)).body;
    expect(stepState(s.steps)).toMatchObject({ telegram: "done", github: "done", repositories: "action_needed" });

    await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
    await db.repository.update({ where: { id: repo.id }, data: { workflowStatus: "missing" } });
    s = (await user.agent.get("/api/workspace/setup").expect(200)).body;
    expect(stepState(s.steps)).toMatchObject({ repositories: "done", workflow: "action_needed" });
    expect(s.steps.find((x: { key: string }) => x.key === "workflow").copy).toBe("CLAUDE_CODE_OAUTH_TOKEN");

    github.workflows.add("acme/api");
    await user.agent.post(`/api/github/repositories/${repo.id}/check`).expect(200);
    const test = (await user.agent.post(`/api/github/repositories/${repo.id}/test`).expect(201)).body.task;
    s = (await user.agent.get("/api/workspace/setup").expect(200)).body;
    expect(stepState(s.steps)).toMatchObject({ workflow: "done", connection_test: "todo" });

    // A failed test shows the fix for its failure category.
    await db.task.update({ where: { id: test.id }, data: { state: "failed", failureCategory: "model_auth_failed" } });
    s = (await user.agent.get("/api/workspace/setup").expect(200)).body;
    const ct = s.steps.find((x: { key: string }) => x.key === "connection_test");
    expect(ct).toMatchObject({ state: "action_needed", detail: "Claude credential rejected", copy: "CLAUDE_CODE_OAUTH_TOKEN" });

    await db.task.update({ where: { id: test.id }, data: { state: "completed", failureCategory: null } });
    s = (await user.agent.get("/api/workspace/setup").expect(200)).body;
    expect(s.complete).toBe(true);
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
    expect(me).toMatchObject({ role: "member", workspace: { id: owner.workspaceId } });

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
