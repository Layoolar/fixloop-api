import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { can } from "../src/auth/roles.js";
import { luhnOk, maskPii } from "../src/lib/pii.js";
import { applyRetention } from "../src/workspace/retention.js";
import { FakeTelegram, tgUpdate, VALID_BOT_TOKEN } from "./fakes.js";
import { db, makeApp, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

/** The owner invites someone with a role; they sign up through the link. */
async function invite(app: ReturnType<typeof makeApp>, owner: Awaited<ReturnType<typeof signup>>, role: string, label: string) {
  const inv = (await owner.agent.post("/api/workspace/invites").send({ role }).expect(201)).body;
  expect(inv.invite.role).toBe(role);
  const token = new URL(inv.url).searchParams.get("invite")!;
  expect((await request(app).get(`/api/auth/invites/${token}`).expect(200)).body.role).toBe(role);
  const agent = request.agent(app);
  const joined = await agent.post("/api/auth/signup").send({ email: `${label}@example.test`, password: "correct horse battery", inviteToken: token }).expect(201);
  return { agent, userId: joined.body.user.id as string };
}

describe("roles", () => {
  it("maps capabilities to roles", () => {
    expect(can("owner", "members")).toBe(true);
    expect(can("admin", "audit")).toBe(true);
    expect(can("agent", "reply")).toBe(true);
    expect(can("agent", "fix")).toBe(false);
    expect(can("developer", "fix")).toBe(true);
    expect(can("developer", "reply")).toBe(false);
    expect(can("viewer", "triage")).toBe(false);
  });

  it("invites join with their role, and each role can only do its own work", async () => {
    const app = makeApp();
    const owner = await signup(app, "owner");
    const agent = await invite(app, owner, "agent", "agent");
    const dev = await invite(app, owner, "developer", "dev");
    const viewer = await invite(app, owner, "viewer", "viewer");

    const me = (await dev.agent.get("/api/me").expect(200)).body;
    expect(me.role).toBe("developer");
    expect(me.can).toContain("fix");
    expect(me.can).not.toContain("reply");

    // Support agents manage people and clients; developers and viewers can't.
    await agent.agent.post("/api/directory/clients").send({ name: "Acme" }).expect(201);
    const denied = await dev.agent.post("/api/directory/clients").send({ name: "Beta" }).expect(403);
    expect(denied.body.error.message).toBe("A developer can't change clients and people. Ask an owner or admin.");
    await viewer.agent.post("/api/directory/clients").send({ name: "Gamma" }).expect(403);

    // Developers manage systems; support agents can't.
    await dev.agent.post("/api/systems").send({ name: "Payments" }).expect(201);
    await agent.agent.post("/api/systems").send({ name: "Other" }).expect(403);

    // Nobody but owners and admins changes settings or members.
    for (const m of [agent, dev, viewer]) {
      await m.agent.patch("/api/workspace").send({ autoInvestigate: false }).expect(403);
      await m.agent.post("/api/workspace/invites").send({}).expect(403);
    }

    // Everyone can read.
    await viewer.agent.get("/api/issues").expect(200);
    await viewer.agent.get("/api/workspace").expect(200);
  });

  it("changes roles; only an owner adds or removes owners, and the last owner stays", async () => {
    const app = makeApp();
    const owner = await signup(app, "owner");
    const admin = await invite(app, owner, "admin", "admin");
    const sam = await invite(app, owner, "agent", "sam");

    await owner.agent.patch(`/api/workspace/members/${owner.userId}`).send({ role: "admin" }).expect(400);
    await admin.agent.patch(`/api/workspace/members/${sam.userId}`).send({ role: "developer" }).expect(200);
    expect((await sam.agent.get("/api/me").expect(200)).body.role).toBe("developer");
    await admin.agent.patch(`/api/workspace/members/${sam.userId}`).send({ role: "owner" }).expect(403);
    await admin.agent.patch(`/api/workspace/members/${owner.userId}`).send({ role: "viewer" }).expect(403);
    await admin.agent.post("/api/workspace/invites").send({ role: "owner" }).expect(403);

    await owner.agent.patch(`/api/workspace/members/${admin.userId}`).send({ role: "owner" }).expect(200);
    await owner.agent.patch(`/api/workspace/members/${owner.userId}`).send({ role: "admin" }).expect(200);
    const roles = (await admin.agent.get("/api/workspace").expect(200)).body.members.map((m: { role: string }) => m.role).sort();
    expect(roles).toEqual(["admin", "developer", "owner"]);
    expect(await db.auditEvent.count({ where: { action: "member.role_changed" } })).toBe(3);
  });

  it("exports the audit log as CSV or JSON for owners and admins only", async () => {
    const app = makeApp();
    const owner = await signup(app, "owner");
    const viewer = await invite(app, owner, "viewer", "viewer");
    await owner.agent.patch("/api/workspace").send({ name: "=cmd" }).expect(200);

    const csv = await owner.agent.get("/api/workspace/audit?format=csv").expect(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.headers["content-disposition"]).toMatch(/attachment; filename="fixloop-audit-\d{4}-\d{2}-\d{2}\.csv"/);
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe("at,actor_type,actor,action,target_type,target_id,details");
    expect(csv.text).toContain(`"${owner.email}","workspace.updated"`);

    const json = (await owner.agent.get("/api/workspace/audit?format=json").expect(200)).body;
    expect(json.events.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["workspace.created", "invite.created", "member.joined", "workspace.updated"]));
    const future = (await owner.agent.get(`/api/workspace/audit?format=json&from=${new Date(Date.now() + 60_000).toISOString()}`).expect(200)).body;
    expect(future.events).toHaveLength(0);
    await viewer.agent.get("/api/workspace/audit").expect(403);
    expect(await db.auditEvent.count({ where: { action: "audit.exported" } })).toBe(3);
  });
});

describe("retention", () => {
  it("deletes old conversation data and keeps issues and the audit log", async () => {
    const app = makeApp();
    const owner = await signup(app, "owner");
    await owner.agent.patch("/api/workspace").send({ retentionDays: 3 }).expect(400);
    const ws = (await owner.agent.patch("/api/workspace").send({ retentionDays: 30 }).expect(200)).body.workspace;
    expect(ws.retentionDays).toBe(30);

    const integration = await db.telegramIntegration.create({
      data: { workspaceId: owner.workspaceId, botId: "1", botTokenEnc: "x", webhookSecretHash: "y", botUsername: "b" },
    });
    const conversation = await db.conversation.create({ data: { workspaceId: owner.workspaceId, integrationId: integration.id, externalChatId: "1" } });
    const issue = await db.issue.create({ data: { workspaceId: owner.workspaceId, conversationId: conversation.id } });
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    const msg = (key: string, sentAt: Date) => ({ workspaceId: owner.workspaceId, conversationId: conversation.id, issueId: issue.id, direction: "inbound" as const, text: key, sentAt, idempotencyKey: key });
    await db.message.createMany({ data: [msg("old", old), msg("new", new Date())] });
    await db.draftReply.create({ data: { workspaceId: owner.workspaceId, issueId: issue.id, body: "old", status: "sent", updatedAt: old } });
    await db.draftReply.create({ data: { workspaceId: owner.workspaceId, issueId: issue.id, body: "pending", status: "draft", updatedAt: old } });

    expect(await applyRetention(db, { force: true })).toBe(1);
    expect((await db.message.findMany()).map((m) => m.text)).toEqual(["new"]);
    expect((await db.draftReply.findMany()).map((d) => d.body)).toEqual(["pending"]);
    expect(await db.issue.count()).toBe(1);
    const event = await db.auditEvent.findFirstOrThrow({ where: { action: "retention.applied" } });
    expect(event.metadata).toMatchObject({ days: 30, messages: 1, drafts: 1 });
  });
});

describe("PII masking", () => {
  it("masks card numbers that pass Luhn, and contacts when turned on", () => {
    expect(luhnOk("4242424242424242")).toBe(true);
    expect(luhnOk("4242424242424241")).toBe(false);
    const both = { cards: true, contacts: true };
    expect(maskPii("card 4242 4242 4242 4242 charged twice", both)).toBe("card [card ending 4242] charged twice");
    expect(maskPii("order 1234567890123 is late", both)).toBe("order 1234567890123 is late"); // fails Luhn
    expect(maskPii("mail ada@example.test or call +44 20 7946 0958", both)).toBe("mail [email] or call [phone]");
    expect(maskPii("mail ada@example.test", { cards: true, contacts: false })).toBe("mail ada@example.test");
    expect(maskPii("card 4242424242424242", { cards: false, contacts: false })).toBe("card 4242424242424242");
    expect(maskPii("order #1234 on 2026-12-29", both)).toBe("order #1234 on 2026-12-29");
    expect(maskPii("account 9876543210 or 0803-555-0199", both)).toBe("account 9876543210 or [phone]");
  });

  it("stores incoming messages masked", async () => {
    const telegram = new FakeTelegram();
    const app = makeApp({ telegram });
    const owner = await signup(app, "owner");
    await owner.agent.patch("/api/workspace").send({ piiRedactContacts: true }).expect(200);
    const tg = await owner.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
    const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
    await request(app)
      .post(`/api/webhooks/telegram/${tg.body.telegram.id}`)
      .set("x-telegram-bot-api-secret-token", secret)
      .send(tgUpdate({ text: "My card 4111 1111 1111 1111 was charged, email ada@example.test" }))
      .expect(200);
    const stored = await db.message.findFirstOrThrow({ where: { direction: "inbound" } });
    expect(stored.text).toBe("My card [card ending 1111] was charged, email [email]");
  });
});
