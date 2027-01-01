import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, resetConfigCache } from "../src/config.js";
import { parseLinkCommand, sharedWebhookSecret } from "../src/integrations/telegram/shared.js";
import { FakeTelegram, VALID_BOT_TOKEN } from "./fakes.js";
import { db, makeApp, resetDb, signup } from "./helpers.js";

const SHARED = "999000111:SHARED_test_token_abcdefghijklmnopqrstu";
const SHARED_BOT = { id: 999000111, username: "fixloop_shared_bot" };
let updateId = 200_000;

function msg(opts: { chatId: number; text?: string; from?: number; group?: boolean; migrateTo?: number }) {
  updateId += 1;
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: opts.chatId, type: opts.group ? "supergroup" : "private", ...(opts.group ? { title: "Acme x Shop" } : {}) },
      from: { id: opts.from ?? 42, is_bot: false, first_name: "Ada" },
      ...(opts.text !== undefined ? { text: opts.text } : {}),
      ...(opts.migrateTo ? { migrate_to_chat_id: opts.migrateTo } : {}),
    },
  };
}
const removed = (chatId: number) => {
  updateId += 1;
  return { update_id: updateId, my_chat_member: { chat: { id: chatId, type: "supergroup" }, new_chat_member: { status: "left" } } };
};

beforeAll(() => {
  process.env.TELEGRAM_SHARED_BOT_TOKEN = SHARED;
  resetConfigCache();
});
afterAll(() => {
  process.env.TELEGRAM_SHARED_BOT_TOKEN = "";
  resetConfigCache();
});
beforeEach(resetDb);

function setup() {
  const telegram = new FakeTelegram();
  telegram.bots.set(SHARED, SHARED_BOT);
  const inbound: string[] = [];
  const app = makeApp({ telegram, onInboundMessage: (id) => inbound.push(id) });
  const post = (body: unknown, secret = sharedWebhookSecret(loadConfig())) =>
    request(app).post("/api/webhooks/telegram/shared").set("x-telegram-bot-api-secret-token", secret).send(body as object);
  const lastText = () => telegram.sent.at(-1)?.text ?? "";
  return { app, telegram, inbound, post, lastText };
}

async function useShared(app: ReturnType<typeof makeApp>, label: string) {
  const user = await signup(app, label);
  const res = await user.agent.post("/api/integrations/telegram/shared").send({}).expect(201);
  const code = new URL(res.body.telegram.startLink as string).searchParams.get("start")!;
  return { user, integrationId: res.body.telegram.id as string, code, startLink: res.body.telegram.startLink as string };
}

describe("shared bot", () => {
  it("parses link commands", () => {
    expect(parseLinkCommand("/start cAbc123xyz")).toEqual({ code: "cAbc123xyz", bot: undefined });
    expect(parseLinkCommand("/start@Fixloop_Shared_Bot gAbc123xyz")).toEqual({ code: "gAbc123xyz", bot: "fixloop_shared_bot" });
    expect(parseLinkCommand("/link gAbc123xyz")?.code).toBe("gAbc123xyz");
    expect(parseLinkCommand("/start")).toBeNull();
    expect(parseLinkCommand("/start where is my order")).toBeNull();
  });

  it("a workspace switches it on with one click and gets a start link", async () => {
    const { app } = setup();
    const user = await signup(app, "sb");
    const before = await user.agent.get("/api/integrations").expect(200);
    expect(before.body.sharedBot).toEqual({ username: "fixloop_shared_bot" });

    const res = await user.agent.post("/api/integrations/telegram/shared").send({}).expect(201);
    expect(res.body.telegram).toMatchObject({ kind: "shared", botUsername: "fixloop_shared_bot", status: "active" });
    expect(res.body.telegram.startLink).toMatch(/^https:\/\/t\.me\/fixloop_shared_bot\?start=c[A-Za-z0-9_-]{16}$/);
    await user.agent.post("/api/integrations/telegram/shared").send({}).expect(409);
    const setup2 = await user.agent.get("/api/workspace/setup").expect(200);
    expect(setup2.body.steps[0]).toMatchObject({ key: "telegram", state: "done", detail: "Customers reach you through @fixloop_shared_bot on Telegram" });

    // Its token can't be connected as someone's "own" bot.
    const other = await signup(app, "sb2");
    const own = await other.agent.post("/api/integrations/telegram").send({ botToken: SHARED }).expect(400);
    expect(own.body.error.code).toBe("is_shared_bot");

    // A new start link replaces the old one.
    const rotated = await user.agent.post(`/api/integrations/telegram/${res.body.telegram.id}/start-link`).send({}).expect(200);
    expect(rotated.body.telegram.startLink).not.toBe(res.body.telegram.startLink);
  });

  it("refuses a bad secret", async () => {
    const { post } = setup();
    await post(msg({ chatId: 1, text: "hi" }), "wrong").expect(401);
  });

  it("private chats: the start link decides the workspace; replies go out through the shared bot", async () => {
    const { app, post, telegram, lastText, inbound } = setup();
    const a = await useShared(app, "shopa");
    const b = await useShared(app, "shopb");

    // Nobody routed yet: the bot explains, nothing is stored.
    await post(msg({ chatId: 42, text: "My payment failed" })).expect(200);
    expect(lastText()).toMatch(/open the support link/);
    expect(await db.issue.count()).toBe(0);

    await post(msg({ chatId: 42, text: "/start cNotARealCode1" })).expect(200);
    expect(lastText()).toMatch(/isn't valid/);

    await post(msg({ chatId: 42, text: `/start ${a.code}` })).expect(200);
    expect(lastText()).toMatch(/talking to shopa workspace\. Tell us/);
    expect(await db.issue.count()).toBe(0);

    await post(msg({ chatId: 42, text: "My payment failed" })).expect(200);
    const issueA = await db.issue.findFirstOrThrow({ where: { workspaceId: a.user.workspaceId } });
    expect(inbound).toEqual([issueA.id]);

    // Opening another company's link switches the chat to them.
    await post(msg({ chatId: 42, text: `/start ${b.code}` })).expect(200);
    await post(msg({ chatId: 42, text: "Where is order 5? It never arrived" })).expect(200);
    expect(await db.issue.count({ where: { workspaceId: b.user.workspaceId } })).toBe(1);
    expect(await db.message.count({ where: { workspaceId: a.user.workspaceId, direction: "inbound" } })).toBe(1);

    // A's team replies: it goes out with the shared bot's token.
    const draft = await a.user.agent.post(`/api/issues/${issueA.id}/drafts`).send({ body: "Refunded, sorry!" }).expect(201);
    await a.user.agent.post(`/api/drafts/${draft.body.draft?.id ?? draft.body.id}/approve`).send({}).expect(200);
    expect(telegram.sent.at(-1)).toMatchObject({ token: SHARED, chatId: "42", text: "Refunded, sorry!" });

    // Disconnecting stops routing B's chats; the bot keeps working for others.
    await b.user.agent.delete(`/api/integrations/telegram/${b.integrationId}`).expect(200);
    await post(msg({ chatId: 42, text: "Hello again, any update on my order?" })).expect(200);
    expect(lastText()).toMatch(/open the support link/);
    expect(await db.telegramChatRoute.count()).toBe(0);
    expect(telegram.webhooks.size).toBe(0);
  });

  it("groups: a one-time code ties the group to a workspace and client; nobody else can take it", async () => {
    const { app, post, lastText } = setup();
    const a = await useShared(app, "shopa");
    const b = await useShared(app, "shopb");
    const client = await a.user.agent.post("/api/directory/clients").send({ name: "Acme", externalRef: "1" }).expect(201);
    const clientId = (client.body.client?.id ?? client.body.id) as string;

    const link = await a.user.agent.post(`/api/integrations/telegram/${a.integrationId}/group-links`).send({ clientId }).expect(201);
    expect(link.body.url).toMatch(/^https:\/\/t\.me\/fixloop_shared_bot\?startgroup=g/);
    const code = (link.body.command as string).replace("/link ", "");

    // An unlinked group is ignored silently.
    await post(msg({ chatId: -100777, group: true, text: "Where is order 1042?" })).expect(200);
    expect(await db.issue.count()).toBe(0);

    await post(msg({ chatId: -100777, group: true, text: `/start@fixloop_shared_bot ${code}` })).expect(200);
    expect(lastText()).toMatch(/now reach shopa workspace\./);
    const conv = await db.conversation.findFirstOrThrow({ where: { externalChatId: "-100777" } });
    expect(conv).toMatchObject({ workspaceId: a.user.workspaceId, clientId, chatType: "group", audience: "customer", title: "Acme x Shop" });

    await post(msg({ chatId: -100777, group: true, text: "Where is order 1042?" })).expect(200);
    expect(await db.issue.count({ where: { workspaceId: a.user.workspaceId } })).toBe(1);

    // The code worked once.
    await post(msg({ chatId: -100888, group: true, text: `/link ${code}` })).expect(200);
    expect(lastText()).toMatch(/expired or was already used/);

    // Another workspace's code can't take the group over...
    const bl = await b.user.agent.post(`/api/integrations/telegram/${b.integrationId}/group-links`).send({}).expect(201);
    await post(msg({ chatId: -100777, group: true, text: bl.body.command })).expect(200);
    expect(lastText()).toMatch(/already connected to another support team/);
    // ...until the bot is removed from the group.
    await post(removed(-100777)).expect(200);
    await post(msg({ chatId: -100777, group: true, text: bl.body.command })).expect(200);
    expect(lastText()).toMatch(/shopb workspace/);
    await post(msg({ chatId: -100777, group: true, text: "Payout still pending since Monday" })).expect(200);
    expect(await db.issue.count({ where: { workspaceId: b.user.workspaceId } })).toBe(1);
  });

  it("a client invite link routes the chat and marks the person as client staff", async () => {
    const { app, post, lastText } = setup();
    const a = await useShared(app, "shopa");
    const c = await a.user.agent.post("/api/directory/clients").send({ name: "Acme" }).expect(201);
    const link = await a.user.agent.post(`/api/directory/clients/${c.body.client.id}/invite-link`).send({}).expect(201);
    expect(link.body.url).toMatch(/^https:\/\/t\.me\/fixloop_shared_bot\?start=i/);
    await post(msg({ chatId: 61, from: 61, text: `/start ${new URL(link.body.url).searchParams.get("start")}` })).expect(200);
    expect(lastText()).toMatch(/set up as Acme staff with shopa workspace/);
    expect(await db.telegramChatRoute.findUnique({ where: { chatId: "61" } })).toMatchObject({ workspaceId: a.user.workspaceId });
    expect(await db.contact.findFirst({ where: { externalRef: "61" } })).toMatchObject({ role: "client_staff", clientId: c.body.client.id });
  });

  it("follows a group when it becomes a supergroup", async () => {
    const { app, post } = setup();
    const a = await useShared(app, "shopa");
    const link = await a.user.agent.post(`/api/integrations/telegram/${a.integrationId}/group-links`).send({}).expect(201);
    await post(msg({ chatId: -5001, group: true, text: link.body.command })).expect(200);
    await post(msg({ chatId: -5001, group: true, migrateTo: -1005001 })).expect(200);
    await post(msg({ chatId: -1005001, group: true, text: "Checkout is broken for us" })).expect(200);
    const convs = await db.conversation.findMany({ where: { workspaceId: a.user.workspaceId } });
    expect(convs.map((c) => c.externalChatId)).toEqual(["-1005001"]);
    expect(await db.issue.count()).toBe(1);
  });

  it("own bots can link a team group with a code too", async () => {
    const telegram = new FakeTelegram();
    telegram.bots.set(SHARED, SHARED_BOT);
    const app = makeApp({ telegram });
    const user = await signup(app, "own");
    const res = await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
    expect(res.body.telegram).toMatchObject({ kind: "own", startLink: null });
    const id = res.body.telegram.id as string;
    const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
    const link = await user.agent.post(`/api/integrations/telegram/${id}/group-links`).send({ audience: "internal" }).expect(201);
    await request(app).post(`/api/webhooks/telegram/${id}`).set("x-telegram-bot-api-secret-token", secret).send(msg({ chatId: -900, group: true, text: link.body.command })).expect(200);
    const conv = await db.conversation.findFirstOrThrow({ where: { externalChatId: "-900" } });
    expect(conv.audience).toBe("internal");
    expect(telegram.sent.at(-1)).toMatchObject({ token: VALID_BOT_TOKEN, text: "Connected as the team group for own workspace." });
    // A shared integration's id can't be used on the own-bot webhook.
    const shared = await signup(app, "sh");
    const s = await shared.agent.post("/api/integrations/telegram/shared").send({}).expect(201);
    await request(app).post(`/api/webhooks/telegram/${s.body.telegram.id}`).set("x-telegram-bot-api-secret-token", "x").send(msg({ chatId: 1, text: "hi" })).expect(404);
  });
});
