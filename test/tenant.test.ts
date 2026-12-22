import { beforeEach, describe, expect, it } from "vitest";
import { db, makeApp, resetDb, signup } from "./helpers.js";

describe("tenant isolation (workspace + activity)", () => {
  beforeEach(resetDb);

  it("each user only sees their own workspace and activity", async () => {
    const app = makeApp();
    const a = await signup(app, "tenant-a");
    const b = await signup(app, "tenant-b");

    const wa = await a.agent.get("/api/workspace");
    const wb = await b.agent.get("/api/workspace");
    expect(wa.body.workspace.id).toBe(a.workspaceId);
    expect(wb.body.workspace.id).toBe(b.workspaceId);
    expect(wa.body.members.map((m: { id: string }) => m.id)).toEqual([a.userId]);

    const actA = await a.agent.get("/api/workspace/activity");
    expect(actA.body.events.length).toBeGreaterThan(0);
    for (const e of actA.body.events) expect(e.workspaceId).toBe(a.workspaceId);
  });

  it("ignores a workspaceId supplied by the client", async () => {
    const app = makeApp();
    const a = await signup(app, "tenant-a");
    const b = await signup(app, "tenant-b");
    const res = await a.agent.patch("/api/workspace").send({ name: "renamed", workspaceId: b.workspaceId });
    // strict schema rejects unknown fields outright
    expect(res.status).toBe(400);
    const wsB = await db.workspace.findUniqueOrThrow({ where: { id: b.workspaceId } });
    expect(wsB.name).toBe("tenant-b workspace");
  });

  it("members cannot change workspace settings; owners can", async () => {
    const app = makeApp();
    const a = await signup(app, "owner");
    const member = await signup(app, "member");
    // move the second user into workspace A as a plain member
    await db.membership.deleteMany({ where: { userId: member.userId } });
    await db.membership.create({ data: { userId: member.userId, workspaceId: a.workspaceId, role: "member" } });

    const denied = await member.agent.patch("/api/workspace").send({ autoInvestigate: false });
    expect(denied.status).toBe(403);
    const ok = await a.agent.patch("/api/workspace").send({ autoInvestigate: false });
    expect(ok.status).toBe(200);
    expect(ok.body.workspace.autoInvestigate).toBe(false);
  });
});
