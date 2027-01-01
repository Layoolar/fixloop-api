import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { randomToken } from "../src/lib/crypto.js";
import { FakeShop } from "./fakes.js";
import { connectShop, db, makeApp, makeDeps, pluginCall, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

const SITE = "https://shop.example.com";

async function setup(site = SITE, label = "chat", config = loadConfig()) {
  const shop = new FakeShop();
  const deps = makeDeps({ shopTransport: shop, config });
  const triaged: string[] = [];
  deps.onInboundMessage = (id) => void triaged.push(id);
  const app = makeApp(deps);
  const user = await signup(app, label);
  const conn = await connectShop(app, user, shop, site);
  const { chatKey } = await db.shopConnection.findUniqueOrThrow({ where: { id: conn.shopId } });
  const visitor = () => {
    const token = randomToken(32);
    const headers = { origin: site, "x-chattaloop-visitor": token };
    return {
      token,
      say: (text: unknown, id = randomToken(16), h: Record<string, string> = {}) => request(app).post(`/api/chat/${chatKey}/messages`).set({ ...headers, ...h }).send({ id, text }),
      read: (last?: string, h: Record<string, string> = {}) => request(app).get(`/api/chat/${chatKey}/messages`).query(last ? { last } : {}).set({ ...headers, ...h }),
    };
  };
  return { shop, deps, app, user, conn, chatKey, visitor, triaged };
}

describe("website chat", () => {
  it("brings a visitor's message to the inbox, and an approved reply back to the box", async () => {
    const { deps, user, visitor, triaged } = await setup();
    const ada = visitor();
    expect((await ada.read().expect(200)).body).toEqual({ messages: [] });
    const sent = await ada.say("  Where is my order? 🧦\u0000 ").expect(201);
    // The acknowledgement may already be there.
    expect(sent.body.messages[0]).toMatchObject({ from: "you", text: "Where is my order? 🧦" });
    await deps.queue.idle();

    const issue = await db.issue.findFirstOrThrow({ include: { conversation: true } });
    expect(issue.conversation).toMatchObject({ source: "web", chatType: "private", endUserName: "Website visitor" });
    expect(JSON.stringify(issue.conversation)).not.toContain(ada.token);
    expect(triaged).toEqual([issue.id]);
    const view = (await user.agent.get(`/api/issues/${issue.id}`).expect(200)).body;
    expect(view.issue.conversation ?? view.issue).toBeTruthy();
    expect(JSON.stringify(view)).toContain('"botActive":true');

    const draft = (await user.agent.post(`/api/issues/${issue.id}/drafts`).send({ body: "It ships today." }).expect(201)).body.draft;
    // Not before someone approves it.
    expect(JSON.stringify((await ada.read()).body)).not.toContain("ships today");
    await user.agent.post(`/api/drafts/${draft.id}/approve`).expect(200);
    const box = (await ada.read().expect(200)).body.messages as Array<{ id: string; from: string; text: string }>;
    // The acknowledgement comes first, then the reply.
    expect(box.map((m) => m.from)).toEqual(["you", "shop", "shop"]);
    expect(box[2]!.text).toBe("It ships today.");
    expect(Object.keys(box[2]!).sort()).toEqual(["at", "from", "id", "text"]);
    expect((await ada.read(box[2]!.id).expect(200)).body).toEqual({ messages: null });
  });

  it("shows a visitor only their own chat", async () => {
    const { visitor } = await setup();
    const [ada, bob] = [visitor(), visitor()];
    await ada.say("Secret question from Ada").expect(201);
    await bob.say("Hello from Bob").expect(201);
    // Bob's own message, then the acknowledgement he got.
    const seen = (await bob.read()).body.messages as Array<{ from: string; text: string }>;
    expect(seen.filter((m) => m.from === "you").map((m) => m.text)).toEqual(["Hello from Bob"]);
    expect(JSON.stringify(seen)).not.toContain("Ada");
    expect((await visitor().read()).body.messages).toEqual([]);
    await ada.read(undefined, { "x-chattaloop-visitor": "short" }).expect(401);
    const convs = await db.conversation.findMany();
    // Our own id for the chat doesn't open it.
    await ada.read(undefined, { "x-chattaloop-visitor": convs[0]!.externalChatId }).expect(401);
  });

  it("another shop's key with the same visitor is another chat", async () => {
    const a = await setup();
    const b = await setup("https://other.example.org", "chat-b");
    const ada = a.visitor();
    await ada.say("For shop A").expect(201);
    const res = await request(b.app).get(`/api/chat/${b.chatKey}/messages`).set({ origin: "https://other.example.org", "x-chattaloop-visitor": ada.token }).expect(200);
    expect(res.body.messages).toEqual([]);
    expect(await db.conversation.count({ where: { workspaceId: b.user.workspaceId } })).toBe(0);
  });

  it("stores a message once, also when two first messages arrive together", async () => {
    const { visitor } = await setup();
    const ada = visitor();
    const id = randomToken(16);
    await ada.say("Once", id).expect(201);
    await ada.say("Once", id).expect(201);
    expect(await db.message.count({ where: { direction: "inbound" } })).toBe(1);
    const bob = visitor();
    const both = await Promise.all([bob.say("One"), bob.say("Two"), bob.say("Three")]);
    expect(both.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(await db.message.count({ where: { direction: "inbound" } })).toBe(4);
  });

  it("works only from the shop's own pages", async () => {
    const { app, chatKey, visitor } = await setup();
    const ada = visitor();
    await ada.say("hi", undefined, { origin: "https://www.shop.example.com" }).expect(201);
    for (const origin of ["https://evil.test", "http://shop.example.com", "https://shop.example.com.evil.test", "https://shop.example.com:8443", "null"]) await ada.say("hi", undefined, { origin }).expect(403);
    await request(app).get(`/api/chat/${chatKey}/config`).expect(403);
    await request(app).get("/api/chat/00000000-0000-4000-8000-000000000000/config").set("origin", SITE).expect(404);
    const pre = await request(app).options(`/api/chat/${chatKey}/messages`).set("origin", SITE).expect(204);
    expect(pre.headers).toMatchObject({ "access-control-allow-origin": SITE, vary: "Origin" });
    expect(pre.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("refuses empty, long and odd messages", async () => {
    const { visitor } = await setup();
    const ada = visitor();
    for (const text of ["", "   ", "\u0000", "x".repeat(2001), { a: 1 }, null]) await ada.say(text).expect(400);
    await ada.say("hi", "short").expect(400);
    await ada.say("half an emoji \ud83d").expect(201);
  });

  it("limits how fast one visitor can write", async () => {
    const { visitor } = await setup(SITE, "chat-limit", { ...loadConfig(), RATE_LIMIT_ENABLED: true });
    const ada = visitor();
    for (let i = 0; i < 10; i++) await ada.say(`m${i}`).expect(201);
    const no = await ada.say("one more").expect(429);
    expect(no.headers["access-control-allow-origin"]).toBe(SITE);
    await visitor().say("someone else").expect(201);
  });

  it("looks the way the shop chose, and disappears when turned off", async () => {
    const { app, user, chatKey, visitor, conn, deps } = await setup();
    const config = async () => (await request(app).get(`/api/chat/${chatKey}/config`).set("origin", SITE).expect(200)).body;
    expect(await config()).toMatchObject({ on: true, color: "#14532d", links: [] });
    await db.telegramIntegration.create({ data: { workspaceId: user.workspaceId, botId: "1", botUsername: "help_bot", botTokenEnc: "x", webhookSecretHash: "h", kind: "shared", startCode: "abc" } });
    await user.agent.patch("/api/shops/chat").send({ color: "#AA0000", greeting: "  Hello!  " }).expect(200);
    expect(await config()).toMatchObject({ color: "#AA0000", greeting: "Hello!", links: [{ channel: "Telegram", url: "https://t.me/help_bot?start=abc" }] });
    await user.agent.patch("/api/shops/chat").send({ links: false, greeting: "" }).expect(200);
    expect(await config()).toMatchObject({ links: [], greeting: expect.stringMatching(/^Hi!/) });
    await user.agent.patch("/api/shops/chat").send({ color: "red;}" }).expect(400);

    const ada = visitor();
    await ada.say("Hi").expect(201);
    await deps.queue.idle();
    const issue = await db.issue.findFirstOrThrow();
    const draft = (await user.agent.post(`/api/issues/${issue.id}/drafts`).send({ body: "Hello" }).expect(201)).body.draft;
    await user.agent.patch("/api/shops/chat").send({ enabled: false }).expect(200);
    expect(await config()).toEqual({ on: false });
    await ada.say("Still there?").expect(409);
    await user.agent.post(`/api/drafts/${draft.id}/approve`).expect(409);
    expect((await pluginCall(app, conn, "/api/plugin/status").expect(200)).body).toMatchObject({ chat_key: chatKey, chat_on: false });
    await user.agent.delete("/api/shops").expect(200);
    await request(app).get(`/api/chat/${chatKey}/config`).set("origin", SITE).expect(404);
  });

  it("only people who manage integrations change it, in their own workspace", async () => {
    const { app } = await setup();
    const other = await signup(app, "stranger");
    await other.agent.patch("/api/shops/chat").send({ enabled: false }).expect(404);
    await request(app).patch("/api/shops/chat").send({ enabled: false }).expect(401);
  });

  it("serves the script, and counts as the place customers write to", async () => {
    const { app, user } = await setup();
    const js = await request(app).get("/chat/v1.js?k=x").expect(200);
    expect(js.headers["content-type"]).toMatch(/javascript/);
    expect(js.text).not.toMatch(/eval\(|document\.write/);
    const status = (await user.agent.get("/api/workspace/setup").expect(200)).body;
    expect(JSON.stringify(status)).toContain("The chat box is on at shop.example.com");
  });
});
