import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { db, makeApp, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

const join = (app: ReturnType<typeof makeApp>, token: string, label: string) =>
  request.agent(app).post("/api/auth/signup").send({ email: `${label}-${Date.now()}@example.test`, password: "correct horse battery", inviteToken: token });

describe("send to my developer", () => {
  it("gives a one-time link that only ever makes a Developer and lands on setup", async () => {
    const app = makeApp();
    const owner = await signup(app, "handoff");
    await owner.agent.post("/api/workspace/handoff").send({ role: "owner" }).expect(400);
    const res = await owner.agent.post("/api/workspace/handoff").send({}).expect(201);
    expect(res.body.invite.role).toBe("developer");
    expect(res.body.message).toContain("handoff workspace");
    const url = new URL(res.body.url);
    expect(url.searchParams.get("next")).toBe("/setup");
    const token = url.searchParams.get("invite")!;

    const info = (await request(app).get(`/api/auth/invites/${token}`).expect(200)).body;
    expect(info).toMatchObject({ role: "developer", purpose: "handoff", workspaceName: "handoff workspace" });

    const dev = await join(app, token, "dev").expect(201);
    expect(dev.body.workspace.id).toBe(owner.workspaceId);
    const m = await db.membership.findFirstOrThrow({ where: { workspaceId: owner.workspaceId, role: { not: "owner" } } });
    expect(m.role).toBe("developer");

    // Single use.
    const again = await join(app, token, "dev2").expect(400);
    expect(again.body.error.code).toBe("invite_invalid");
  });

  it("expires, and only owners and admins can send it", async () => {
    const app = makeApp();
    const owner = await signup(app, "handoff-exp");
    const res = await owner.agent.post("/api/workspace/handoff").send({}).expect(201);
    await db.workspaceInvite.updateMany({ where: { workspaceId: owner.workspaceId }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await join(app, new URL(res.body.url).searchParams.get("invite")!, "late").expect(400);

    const agentInvite = await owner.agent.post("/api/workspace/invites").send({ role: "agent" }).expect(201);
    const agent = request.agent(app);
    await agent.post("/api/auth/signup").send({ email: `agent-${Date.now()}@example.test`, password: "correct horse battery", inviteToken: new URL(agentInvite.body.url).searchParams.get("invite") }).expect(201);
    await agent.post("/api/workspace/handoff").send({}).expect(403);
  });
});

describe("progress link", () => {
  it("shows plain progress only, is replaced by a new link, and can be turned off", async () => {
    const app = makeApp();
    const owner = await signup(app, "progress");
    await request(app).get("/api/progress/flprog_nope").expect(404);
    expect((await owner.agent.get("/api/workspace/progress-link").expect(200)).body.active).toBe(false);

    const first = new URL((await owner.agent.post("/api/workspace/progress-link").send({}).expect(201)).body.url);
    const token = first.pathname.split("/").pop()!;
    const view = (await request(app).get(`/api/progress/${token}`).expect(200)).body;
    expect(view.company).toBe("progress workspace");
    expect(view.steps).toHaveLength(7);
    for (const st of view.steps) expect(Object.keys(st).sort()).toEqual(["detail", "key", "level", "state"]);
    expect(JSON.stringify(view)).not.toMatch(/fix|copy|candidates|workspaceId/i);

    const second = new URL((await owner.agent.post("/api/workspace/progress-link").send({}).expect(201)).body.url);
    await request(app).get(`/api/progress/${token}`).expect(404);
    await request(app).get(second.pathname.replace("/progress/", "/api/progress/")).expect(200);

    await owner.agent.delete("/api/workspace/progress-link").expect(200);
    await request(app).get(second.pathname.replace("/progress/", "/api/progress/")).expect(404);
  });
});
