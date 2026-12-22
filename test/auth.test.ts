import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { sha256 } from "../src/lib/crypto.js";
import { db, makeApp, resetDb, signup } from "./helpers.js";

describe("auth", () => {
  beforeEach(resetDb);

  it("signs up, creates an owner membership and a session", async () => {
    const app = makeApp();
    const { agent, workspaceId } = await signup(app, "alice");
    const me = await agent.get("/api/me");
    expect(me.status).toBe(200);
    expect(me.body.workspace.id).toBe(workspaceId);
    expect(me.body.role).toBe("owner");
  });

  it("stores only a hash of the session token and bcrypt password", async () => {
    const app = makeApp();
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ email: "hash@example.test", password: "correct horse battery", workspaceName: "W" });
    const cookie = String(res.headers["set-cookie"]);
    const token = /fl_session=([^;]+)/.exec(cookie)?.[1];
    expect(token).toBeTruthy();
    const session = await db.session.findFirstOrThrow();
    expect(session.tokenHash).toBe(sha256(decodeURIComponent(token!)));
    expect(session.tokenHash).not.toContain(token!);
    const user = await db.user.findFirstOrThrow();
    expect(user.passwordHash.startsWith("$2")).toBe(true);
    expect(cookie).toContain("HttpOnly");
  });

  it("rejects duplicate email", async () => {
    const app = makeApp();
    const body = { email: "dup@example.test", password: "correct horse battery", workspaceName: "W" };
    await request(app).post("/api/auth/signup").send(body).expect(201);
    const res = await request(app).post("/api/auth/signup").send(body);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("email_taken");
  });

  it("validates input", async () => {
    const res = await request(makeApp()).post("/api/auth/signup").send({ email: "bad", password: "short" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("validation_error");
  });

  it("logs in with correct password and gives the same error for wrong password or unknown email", async () => {
    const app = makeApp();
    const { email } = await signup(app, "bob");
    const ok = await request(app).post("/api/auth/login").send({ email, password: "correct horse battery" });
    expect(ok.status).toBe(200);
    const wrong = await request(app).post("/api/auth/login").send({ email, password: "wrong password!!" });
    const unknown = await request(app).post("/api/auth/login").send({ email: "nobody@example.test", password: "x" });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
  });

  it("logout invalidates the session", async () => {
    const app = makeApp();
    const { agent } = await signup(app, "carol");
    await agent.post("/api/auth/logout").expect(200);
    const me = await agent.get("/api/me");
    expect(me.status).toBe(401);
    expect(await db.session.count()).toBe(0);
  });

  it("rejects requests without a session", async () => {
    const res = await request(makeApp()).get("/api/workspace");
    expect(res.status).toBe(401);
  });
});
