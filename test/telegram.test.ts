import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { decrypt } from "../src/lib/crypto.js";
import { FakeTelegram, tgUpdate, VALID_BOT_TOKEN } from "./fakes.js";
import { db, makeApp, resetDb, signup } from "./helpers.js";

async function connected() {
  const telegram = new FakeTelegram();
  const inbound: string[] = [];
  const app = makeApp({ telegram, onInboundMessage: (id) => inbound.push(id) });
  const user = await signup(app, "tg");
  const res = await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN });
  expect(res.status).toBe(201);
  const integrationId = res.body.telegram.id as string;
  const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
  const post = (body: unknown, s: string = secret) =>
    request(app).post(`/api/webhooks/telegram/${integrationId}`).set("x-telegram-bot-api-secret-token", s).send(body as object);
  return { app, telegram, user, integrationId, secret, post, inbound };
}

describe("telegram integration", () => {
  beforeEach(resetDb);

  it("connects a bot: validates, stores the token encrypted, registers the webhook", async () => {
    const { telegram, integrationId, user } = await connected();
    const row = await db.telegramIntegration.findUniqueOrThrow({ where: { id: integrationId } });
    expect(row.botTokenEnc).not.toContain(VALID_BOT_TOKEN);
    expect(decrypt(row.botTokenEnc)).toBe(VALID_BOT_TOKEN);
    const hook = telegram.webhooks.get(VALID_BOT_TOKEN)!;
    expect(hook.url).toBe(`https://api.test.local/api/webhooks/telegram/${integrationId}`);
    expect(row.webhookSecretHash).not.toBe(hook.secretToken);
    const list = await user.agent.get("/api/integrations");
    expect(list.body.telegram[0].botUsername).toBe("fixloop_test_bot");
    expect(JSON.stringify(list.body)).not.toContain(VALID_BOT_TOKEN);
  });

  it("rejects a malformed token and a token Telegram refuses", async () => {
    const app = makeApp();
    const { agent } = await signup(app, "tg");
    const bad = await agent.post("/api/integrations/telegram").send({ botToken: "nope" });
    expect(bad.body.error.code).toBe("invalid_bot_token");
    const refused = await agent.post("/api/integrations/telegram").send({ botToken: "999999999:AAH_refused_abcdefghijklmnopqrstuvwx" });
    expect(refused.body.error.code).toBe("telegram_rejected");
  });

  it("does not keep the integration if the webhook cannot be registered", async () => {
    const telegram = new FakeTelegram();
    telegram.failSetWebhook = true;
    const app = makeApp({ telegram });
    const { agent } = await signup(app, "tg");
    const res = await agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN });
    expect(res.status).toBe(502);
    expect(await db.telegramIntegration.count()).toBe(0);
  });

  it("rejects a wrong secret header with 401", async () => {
    const { post } = await connected();
    const res = await post(tgUpdate({}), "wrong-secret");
    expect(res.status).toBe(401);
    expect(await db.message.count()).toBe(0);
  });

  it("stores a new chat as a new issue and notifies triage", async () => {
    const { post, inbound } = await connected();
    const res = await post(tgUpdate({ chatId: 1, text: "Checkout is broken" }));
    expect(res.body.status).toBe("stored");
    const issue = await db.issue.findFirstOrThrow({ include: { conversation: true } });
    expect(issue.conversation.externalChatId).toBe("1");
    expect(issue.conversation.endUserName).toBe("Ada User");
    expect(inbound).toEqual([issue.id]);
  });

  it("stores a duplicate update once", async () => {
    const { post } = await connected();
    const update = tgUpdate({ chatId: 2 });
    await post(update).expect(200);
    const again = await post(update);
    expect(again.body.status).toBe("duplicate");
    expect(await db.message.count({ where: { direction: "inbound" } })).toBe(1);
  });

  it("attaches follow-up messages to the open issue and reopens a replied issue", async () => {
    const { post } = await connected();
    await post(tgUpdate({ chatId: 3, text: "first" }));
    await post(tgUpdate({ chatId: 3, text: "second" }));
    expect(await db.issue.count()).toBe(1);
    expect(await db.message.count({ where: { direction: "inbound" } })).toBe(2);

    await db.issue.updateMany({ data: { status: "replied" } });
    await post(tgUpdate({ chatId: 3, text: "still broken" }));
    const issue = await db.issue.findFirstOrThrow();
    expect(issue.status).toBe("open");
    expect(await db.issue.count()).toBe(1);

    await db.issue.updateMany({ data: { status: "resolved" } });
    await post(tgUpdate({ chatId: 3, text: "new problem" }));
    expect(await db.issue.count()).toBe(2);
  });

  it("ignores bot messages, empty messages and unknown update shapes", async () => {
    const { post } = await connected();
    expect((await post(tgUpdate({ isBot: true }))).body.status).toBe("ignored");
    expect((await post(tgUpdate({ text: "   " }))).body.status).toBe("ignored");
    expect((await post({ hello: "world" })).body.ignored).toBe("unrecognized_update");
    expect(await db.message.count()).toBe(0);
  });

  it("disconnect removes the webhook, wipes the token and stops accepting updates", async () => {
    const { user, integrationId, telegram, post } = await connected();
    await user.agent.delete(`/api/integrations/telegram/${integrationId}`).expect(200);
    expect(telegram.webhooks.size).toBe(0);
    const row = await db.telegramIntegration.findUniqueOrThrow({ where: { id: integrationId } });
    expect(row.status).toBe("removed");
    expect(row.botTokenEnc).toBe("");
    expect((await post(tgUpdate({}))).status).toBe(404);
  });

  it("another workspace cannot disconnect or see the integration", async () => {
    const { app, integrationId } = await connected();
    const other = await signup(app, "other");
    const del = await other.agent.delete(`/api/integrations/telegram/${integrationId}`);
    expect(del.status).toBe(404);
    const list = await other.agent.get("/api/integrations");
    expect(list.body.telegram).toEqual([]);
  });
});
