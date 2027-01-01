import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { refreshOwnWebhooks } from "../src/integrations/telegram/shared.js";
import { FakeGitHub, FakeTelegram, VALID_BOT_TOKEN } from "./fakes.js";
import { connectGitHub, db, makeApp, makeDeps, resetDb, signup } from "./helpers.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

const TEAM = -100700;
const CLIENT_GROUP = -100800;
const CUSTOMER_DM = 555;
const ADA = 42; // a customer
const TEAMMATE = 7001; // the support agent's own Telegram account
const STRANGER = 7002; // in the team group, but not linked to Fixloop

let updateId = 120_000;
function message(opts: { chatId: number; text: string; from?: number; name?: string; replyTo?: number; messageId?: number }) {
  updateId += 1;
  const group = opts.chatId < 0;
  return {
    update_id: updateId,
    message: {
      message_id: opts.messageId ?? updateId,
      date: Math.floor(Date.now() / 1000),
      chat: group ? { id: opts.chatId, type: "supergroup", title: opts.chatId === TEAM ? "Demo Shop team" : "Acme x Demo Shop" } : { id: opts.chatId, type: "private" },
      from: { id: opts.from ?? ADA, is_bot: false, first_name: opts.name ?? "Ada", username: `u${opts.from ?? ADA}` },
      text: opts.text,
      ...(opts.replyTo ? { reply_to_message: { message_id: opts.replyTo } } : {}),
    },
  };
}
function press(opts: { chatId: number; messageId: number; data: string; from: number }) {
  updateId += 1;
  return {
    update_id: updateId,
    callback_query: {
      id: `cq${updateId}`,
      from: { id: opts.from, is_bot: false, first_name: "Sam", username: `u${opts.from}` },
      message: { message_id: opts.messageId, chat: { id: opts.chatId, type: "supergroup" } },
      data: opts.data,
    },
  };
}

const investigation = (draft: string) => ({
  status: "answered",
  diagnosis: "Order shipped.",
  facts: [{ statement: "Order 1234 shipped", evidence: [{ type: "sql", ref: "q1" }] }],
  hypotheses: [],
  draft_reply: draft,
  confidence: 0.9,
  suggested_next_step: "Send",
  suggested_fix_repo: null,
  identity_verified: true,
  queries: [{ id: "q1", sql: "select 1", row_count: 1, duration_ms: 1 }],
  files_examined: [],
});

/** An own bot, a linked team group, and a helper to post updates. */
async function setup() {
  const telegram = new FakeTelegram();
  const github = new FakeGitHub();
  const app = makeApp({ telegram, github, oidc: issuer.verifier() });
  const user = await signup(app, "team");
  await db.user.update({ where: { id: user.userId }, data: { name: "Sam" } });
  const tg = await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
  const integrationId = tg.body.telegram.id as string;
  const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
  const post = (body: unknown) =>
    request(app).post(`/api/webhooks/telegram/${integrationId}`).set("x-telegram-bot-api-secret-token", secret).send(body as object).expect(200);

  const link = await user.agent.post(`/api/integrations/telegram/${integrationId}/group-links`).send({ audience: "internal" }).expect(201);
  await post(message({ chatId: TEAM, from: TEAMMATE, name: "Sam", text: link.body.command }));
  telegram.sent.length = 0;
  return { app, telegram, github, user, integrationId, post };
}

/** Customer message -> investigation -> draft, through the runner endpoints. */
async function draftFor(s: Awaited<ReturnType<typeof setup>>, text = "Hi Ada, your order shipped yesterday.") {
  await connectGitHub(s.app, s.github, s.user);
  s.github.workflows.add("acme/api");
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: s.user.workspaceId, fullName: "acme/api" } });
  await s.user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
  const issue = await db.issue.findFirstOrThrow({ where: { workspaceId: s.user.workspaceId }, orderBy: { createdAt: "desc" } });
  const task = (await s.user.agent.post(`/api/issues/${issue.id}/investigate`).send({}).expect(201)).body.task;
  const jwt = await issuer.token({});
  const token = (await request(s.app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId: task.id, attempt: 1, mode: "investigate" }).expect(200)).body.token;
  await request(s.app).post(`/api/agent/tasks/${task.id}/result`).set("authorization", `Bearer ${token}`).send({ attempt: 1, outcome: "succeeded", result: investigation(text) }).expect(200);
  const draft = await db.draftReply.findFirstOrThrow({ where: { issueId: issue.id, status: "draft" } });
  const card = s.telegram.to(TEAM).find((m) => m.text.startsWith("Draft reply"))!;
  return { issue, draft, card };
}

async function linkTeammate(s: Awaited<ReturnType<typeof setup>>, from = TEAMMATE) {
  const code = await s.user.agent.post("/api/integrations/telegram/me-link").expect(201);
  expect(code.body.link).toMatch(/^https:\/\/t\.me\/fixloop_test_bot\?start=m/);
  await s.post(message({ chatId: from, from, name: "Sam", text: `/start ${(code.body.command as string).replace("/me ", "")}` }));
  return code.body.command as string;
}

describe("instant acknowledgement", () => {
  it("answers a new issue once, and can be turned off for the workspace or one client", async () => {
    const s = await setup();
    await s.post(message({ chatId: CUSTOMER_DM, text: "Where is my order 1234?", messageId: 10 }));
    await s.post(message({ chatId: CUSTOMER_DM, text: "It was due Monday", messageId: 11 }));
    const acks = s.telegram.to(CUSTOMER_DM);
    expect(acks).toHaveLength(1);
    expect(acks[0]!.text).toContain("we got your message");
    const stored = await db.message.findMany({ where: { direction: "outbound" } });
    expect(stored.map((m) => m.idempotencyKey)).toEqual([expect.stringMatching(/^ack:/)]);

    // Custom text.
    await s.user.agent.patch("/api/workspace").send({ ackText: "On it! The Demo Shop team." }).expect(200);
    await db.issue.updateMany({ data: { status: "resolved" } });
    await s.post(message({ chatId: CUSTOMER_DM, text: "Another problem with order 99" }));
    expect(s.telegram.to(CUSTOMER_DM).at(-1)!.text).toBe("On it! The Demo Shop team.");

    // A client group: acknowledgement is a reply to the message; then that client turns it off.
    const client = (await s.user.agent.post("/api/directory/clients").send({ name: "Acme" }).expect(201)).body.client;
    const link = await s.user.agent.post(`/api/integrations/telegram/${s.integrationId}/group-links`).send({ clientId: client.id }).expect(201);
    await s.post(message({ chatId: CLIENT_GROUP, from: 9, text: link.body.command }));
    await s.post(message({ chatId: CLIENT_GROUP, from: 9, name: "Tobi", text: "Payout for merchant 12 still pending", messageId: 300 }));
    expect(s.telegram.to(CLIENT_GROUP).at(-1)).toMatchObject({ text: "On it! The Demo Shop team.", replyToMessageId: 300 });
    const off = await s.user.agent.patch(`/api/directory/clients/${client.id}`).send({ ackEnabled: false }).expect(200);
    expect(off.body.client.ackEnabled).toBe(false);
    const before = s.telegram.to(CLIENT_GROUP).length;
    await s.post(message({ chatId: CLIENT_GROUP, from: 10, name: "Kemi", text: "Checkout is broken for us" }));
    expect(s.telegram.to(CLIENT_GROUP)).toHaveLength(before);

    // Off for the whole workspace.
    await s.user.agent.patch("/api/workspace").send({ ackEnabled: false }).expect(200);
    await db.issue.updateMany({ data: { status: "resolved" } });
    const dmBefore = s.telegram.to(CUSTOMER_DM).length;
    await s.post(message({ chatId: CUSTOMER_DM, text: "My card was charged twice" }));
    expect(s.telegram.to(CUSTOMER_DM)).toHaveLength(dmBefore);
    // Nothing is acknowledged in the team group itself.
    expect(s.telegram.to(TEAM).every((m) => !m.text.includes("On it"))).toBe(true);
  });
});

describe("team group", () => {
  it("a linked teammate whose role can't reply is refused", async () => {
    const s = await setup();
    await s.post(message({ chatId: CUSTOMER_DM, text: "Where is my order 1234?", messageId: 78 }));
    const { draft, card } = await draftFor(s);
    await linkTeammate(s);
    await db.membership.updateMany({ where: { userId: s.user.userId }, data: { role: "developer" } });
    await s.post(press({ chatId: TEAM, messageId: card.messageId!, data: `fx:a:${draft.id}`, from: TEAMMATE }));
    expect(s.telegram.answers.at(-1)).toMatchObject({ showAlert: true, text: "A developer can't send or change replies. Ask an owner or admin." });
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("draft");
  });

  it("gets a new-issue alert and a draft card; only a linked teammate can approve, and the card shows who sent it", async () => {
    const s = await setup();
    await s.post(message({ chatId: CUSTOMER_DM, text: "Where is my order 1234?", messageId: 77 }));
    const alert = s.telegram.to(TEAM)[0]!;
    expect(alert.text).toContain("New issue from Ada");
    expect(alert.text).toContain('"Where is my order 1234?"');

    const { draft, card } = await draftFor(s);
    expect(card.text).toContain("Hi Ada, your order shipped yesterday.");
    const data = card.buttons!.flat().map((b) => ("callbackData" in b ? b.callbackData : b.url));
    expect(data).toEqual([`fx:a:${draft.id}`, `fx:e:${draft.id}`, `fx:d:${draft.id}`, `https://app.test.local/issues/${draft.issueId}`]);

    // Not linked yet: refused with a pop-up, nothing sent.
    await s.post(press({ chatId: TEAM, messageId: card.messageId!, data: `fx:a:${draft.id}`, from: STRANGER }));
    expect(s.telegram.answers.at(-1)).toMatchObject({ showAlert: true, text: expect.stringContaining("linked their Telegram") });
    expect(s.telegram.to(CUSTOMER_DM).filter((m) => m.text.includes("shipped"))).toHaveLength(0);

    // Link Sam's Telegram account with a one-time code, then approve.
    await linkTeammate(s);
    expect(s.telegram.to(TEAMMATE).at(-1)!.text).toContain("Linked to Sam");
    expect((await s.user.agent.get("/api/integrations").expect(200)).body.me).toMatchObject({ linked: true, username: `u${TEAMMATE}` });
    await s.post(press({ chatId: TEAM, messageId: card.messageId!, data: `fx:a:${draft.id}`, from: TEAMMATE }));
    expect(s.telegram.answers.at(-1)).toMatchObject({ text: "Sent." });
    expect(s.telegram.to(CUSTOMER_DM).at(-1)).toMatchObject({ text: "Hi Ada, your order shipped yesterday.", replyToMessageId: 77 });
    const sent = await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } });
    expect(sent).toMatchObject({ status: "sent", approvedByUserId: s.user.userId });
    expect(s.telegram.edits.at(-1)).toMatchObject({ chatId: String(TEAM), messageId: card.messageId, text: expect.stringContaining("Sent by Sam.") });
    expect(s.telegram.edits.at(-1)!.buttons).toBeUndefined();

    // Pressing again does not send twice.
    await s.post(press({ chatId: TEAM, messageId: card.messageId!, data: `fx:a:${draft.id}`, from: TEAMMATE }));
    expect(s.telegram.answers.at(-1)).toMatchObject({ showAlert: true });
    expect(s.telegram.to(CUSTOMER_DM).filter((m) => m.text.includes("shipped"))).toHaveLength(1);

    // A code works once.
    const used = await linkTeammate(s, STRANGER);
    await s.post(message({ chatId: TEAM, from: 7003, text: used }));
    expect(s.telegram.to(TEAM).at(-1)!.text).toContain("expired or was already used");
  });

  it("edits a draft by replying to the bot, then discards it; a member who left can't press buttons", async () => {
    const s = await setup();
    await s.post(message({ chatId: CUSTOMER_DM, text: "Where is my order 1234?" }));
    const { draft, card } = await draftFor(s);
    await linkTeammate(s);

    await s.post(press({ chatId: TEAM, messageId: card.messageId!, data: `fx:e:${draft.id}`, from: TEAMMATE }));
    const prompt = s.telegram.to(TEAM).at(-1)!;
    expect(prompt).toMatchObject({ forceReply: true, replyToMessageId: card.messageId });
    // Someone else's reply to the prompt is ordinary chat, not an edit.
    await s.post(message({ chatId: TEAM, from: STRANGER, text: "nope", replyTo: prompt.messageId }));
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).body).toContain("shipped yesterday");

    await s.post(message({ chatId: TEAM, from: TEAMMATE, text: "Hi Ada! It shipped yesterday and arrives Friday.", replyTo: prompt.messageId }));
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).body).toBe("Hi Ada! It shipped yesterday and arrives Friday.");
    const refreshed = s.telegram.edits.at(-1)!;
    expect(refreshed.text).toContain("arrives Friday");
    expect(refreshed.buttons).toHaveLength(3);
    expect(s.telegram.to(TEAM).at(-1)!.text).toContain("Saved.");
    // The edit reply is not stored as a message or an issue.
    expect(await db.issue.count({ where: { conversation: { audience: "internal" } } })).toBe(0);

    await s.post(press({ chatId: TEAM, messageId: card.messageId!, data: `fx:d:${draft.id}`, from: TEAMMATE }));
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("discarded");
    expect(s.telegram.edits.at(-1)!.text).toContain("Discarded by Sam.");

    // Removed from the workspace: the Telegram link no longer counts.
    await db.membership.deleteMany({ where: { userId: s.user.userId } });
    await s.post(press({ chatId: TEAM, messageId: card.messageId!, data: `fx:a:${draft.id}`, from: TEAMMATE }));
    expect(s.telegram.answers.at(-1)).toMatchObject({ showAlert: true, text: expect.stringContaining("linked their Telegram") });
  });

  it("buttons only work in the team group; approving on the website updates the card", async () => {
    const s = await setup();
    await s.post(message({ chatId: CUSTOMER_DM, text: "Where is my order 1234?" }));
    const { draft, card } = await draftFor(s);
    await linkTeammate(s);

    // The same button data pressed from a customer chat does nothing.
    const client = (await s.user.agent.post("/api/directory/clients").send({ name: "Acme" }).expect(201)).body.client;
    const link = await s.user.agent.post(`/api/integrations/telegram/${s.integrationId}/group-links`).send({ clientId: client.id }).expect(201);
    await s.post(message({ chatId: CLIENT_GROUP, from: 9, text: link.body.command }));
    await s.post(press({ chatId: CLIENT_GROUP, messageId: 1, data: `fx:a:${draft.id}`, from: TEAMMATE }));
    expect(s.telegram.answers.at(-1)).toMatchObject({ showAlert: true, text: expect.stringContaining("team group") });
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("draft");

    await s.user.agent.post(`/api/drafts/${draft.id}/approve`).expect(200);
    expect(s.telegram.edits.at(-1)).toMatchObject({ messageId: card.messageId, text: expect.stringContaining("Sent by Sam in Chattaloop.") });

    // Unlink.
    await s.user.agent.delete("/api/integrations/telegram/me-link").expect(200);
    expect((await s.user.agent.get("/api/integrations").expect(200)).body.me).toEqual({ linked: false });
    const members = (await s.user.agent.get("/api/workspace").expect(200)).body.members;
    expect(members[0].telegramLinked).toBe(false);
  });
});

describe("webhooks", () => {
  it("asks Telegram for button presses, and refreshes bots connected before buttons existed", async () => {
    const s = await setup();
    expect(s.telegram.webhookUpdates.get(VALID_BOT_TOKEN)).toEqual(["message", "callback_query"]);
    await db.telegramIntegration.updateMany({ data: { webhookVersion: 1 } });
    const telegram = new FakeTelegram();
    const n = await refreshOwnWebhooks(makeDeps({ telegram }));
    expect(n).toBe(1);
    expect(telegram.webhookUpdates.get(VALID_BOT_TOKEN)).toEqual(["message", "callback_query"]);
    expect((await db.telegramIntegration.findFirstOrThrow()).webhookVersion).toBe(2);
    // The new secret is the one that works now.
    const fresh = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
    await request(s.app).post(`/api/webhooks/telegram/${s.integrationId}`).set("x-telegram-bot-api-secret-token", fresh).send(message({ chatId: 9, text: "hi there, my order is late" })).expect(200);
    expect(await refreshOwnWebhooks(makeDeps({ telegram }))).toBe(0);
  });
});
