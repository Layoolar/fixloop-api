import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { normalizeUserCode } from "../src/auth/cli.js";
import { db, makeApp, resetDb, signup } from "./helpers.js";

async function signIn(app: ReturnType<typeof makeApp>, user: Awaited<ReturnType<typeof signup>>) {
  const start = await request(app).post("/api/cli/device").send({ label: "laptop" }).expect(201);
  expect(start.body.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  expect(start.body.verifyUrl).toContain(`/cli?code=${start.body.userCode}`);
  expect((await request(app).post("/api/cli/token").send({ deviceCode: start.body.deviceCode }).expect(200)).body.status).toBe("pending");
  await user.agent.post("/api/cli/device/approve").send({ userCode: start.body.userCode.toLowerCase().replace("-", "") }).expect(200);
  const done = await request(app).post("/api/cli/token").send({ deviceCode: start.body.deviceCode }).expect(200);
  expect(done.body).toMatchObject({ status: "approved", workspace: { id: user.workspaceId } });
  return { token: done.body.token as string, deviceCode: start.body.deviceCode as string, userCode: start.body.userCode as string };
}

describe("CLI sign-in", () => {
  beforeEach(resetDb);

  it("device code -> approve in the app -> token that works like a session, once", async () => {
    const app = makeApp();
    const user = await signup(app, "cli");
    const { token, deviceCode } = await signIn(app, user);
    expect(token.startsWith("flcli_")).toBe(true);
    const stored = await db.cliToken.findFirstOrThrow();
    expect(stored.tokenHash).not.toBe(token);

    const ws = await request(app).get("/api/workspace").set("authorization", `Bearer ${token}`).expect(200);
    expect(ws.body.workspace.id).toBe(user.workspaceId);
    // The device code can't be traded twice.
    await request(app).post("/api/cli/token").send({ deviceCode }).expect(410);
    expect(await db.auditEvent.count({ where: { action: "cli.signed_in", actorId: user.userId } })).toBe(1);
  });

  it("only the app's session can approve; bad, used and expired codes are refused", async () => {
    const app = makeApp();
    const user = await signup(app, "cli");
    const { token, userCode } = await signIn(app, user);

    const other = await request(app).post("/api/cli/device").send({}).expect(201);
    await request(app).post("/api/cli/device/approve").set("authorization", `Bearer ${token}`).send({ userCode: other.body.userCode }).expect(403);
    await request(app).post("/api/cli/device/approve").send({ userCode: other.body.userCode }).expect(401);
    await user.agent.post("/api/cli/device/approve").send({ userCode: "ZZZZ-ZZZZ" }).expect(404);
    await user.agent.post("/api/cli/device/approve").send({ userCode }).expect(409);

    await db.cliLogin.updateMany({ where: { userCode: other.body.userCode }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await user.agent.post("/api/cli/device/approve").send({ userCode: other.body.userCode }).expect(410);
    await request(app).post("/api/cli/token").send({ deviceCode: other.body.deviceCode }).expect(410);
    await request(app).post("/api/cli/token").send({ deviceCode: "flcd_not-a-real-code" }).expect(410);

    // Approving again after the code worked and then timed out says "already approved", not "expired".
    await db.cliLogin.updateMany({ where: { userCode }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const again = await user.agent.post("/api/cli/device/approve").send({ userCode }).expect(409);
    expect(again.body.error.message).toMatch(/already approved/);
  });

  it("logout revokes the token; expired tokens and lost membership stop working", async () => {
    const app = makeApp();
    const user = await signup(app, "cli");
    const a = await signIn(app, user);
    await request(app).delete("/api/cli/token").set("authorization", `Bearer ${a.token}`).expect(200);
    await request(app).get("/api/workspace").set("authorization", `Bearer ${a.token}`).expect(401);

    const b = await signIn(app, user);
    await db.cliToken.updateMany({ where: { revokedAt: null }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await request(app).get("/api/workspace").set("authorization", `Bearer ${b.token}`).expect(401);

    const c = await signIn(app, user);
    await db.membership.deleteMany({ where: { userId: user.userId } });
    await request(app).get("/api/workspace").set("authorization", `Bearer ${c.token}`).expect(403);
  });

  it("a CLI token only reaches its own workspace", async () => {
    const app = makeApp();
    const mine = await signup(app, "cli");
    const theirs = await signup(app, "other");
    await theirs.agent.post("/api/directory/clients").send({ name: "Their Client" }).expect(201);
    const { token } = await signIn(app, mine);
    const res = await request(app).get("/api/directory/clients").set("authorization", `Bearer ${token}`).expect(200);
    expect(res.body.clients).toEqual([]);
  });

  it("normalizes typed codes", () => {
    expect(normalizeUserCode("bcdf ghjk")).toBe("BCDF-GHJK");
    expect(normalizeUserCode("BCDF-GHJK")).toBe("BCDF-GHJK");
  });
});
