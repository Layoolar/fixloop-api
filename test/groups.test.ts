import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { decideTrust } from "../src/issues/trust.js";
import { isBotCommand, looksLikeIssue } from "../src/triage/detect.js";
import { FakeTelegram, VALID_BOT_TOKEN } from "./fakes.js";
import { db, makeApp, resetDb, signup } from "./helpers.js";

let updateId = 90_000;
const GROUP = -100555;

/** A group message. `from` is the Telegram user id; names are made up. */
function groupMsg(opts: { text: string; from?: number; name?: string; replyTo?: number; replyToBot?: boolean; chatId?: number; messageId?: number }) {
  updateId += 1;
  return {
    update_id: updateId,
    message: {
      message_id: opts.messageId ?? updateId,
      date: Math.floor(Date.now() / 1000),
      chat: { id: opts.chatId ?? GROUP, type: "supergroup", title: "Acme x Demo Shop" },
      from: { id: opts.from ?? 7, is_bot: false, first_name: opts.name ?? "Tobi", username: `user${opts.from ?? 7}` },
      text: opts.text,
      ...(opts.replyTo
        ? { reply_to_message: { message_id: opts.replyTo, ...(opts.replyToBot ? { from: { id: 1234567890, is_bot: true, username: "fixloop_test_bot" } } : {}) } }
        : {}),
    },
  };
}

async function connected() {
  const telegram = new FakeTelegram();
  const inbound: string[] = [];
  const app = makeApp({ telegram, onInboundMessage: (id) => inbound.push(id) });
  const user = await signup(app, "grp");
  const res = await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN });
  expect(res.status).toBe(201);
  const integrationId = res.body.telegram.id as string;
  const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
  const post = (body: unknown) =>
    request(app).post(`/api/webhooks/telegram/${integrationId}`).set("x-telegram-bot-api-secret-token", secret).send(body as object);
  return { app, telegram, user, post, inbound };
}

describe("issue detection (no model)", () => {
  it("treats support requests as issues and chatter as chatter", () => {
    for (const t of ["Where is order 1042?", "Payout for merchant 12 still pending", "Checkout is broken for us", "We were charged $49 instead of $48.60", "Can't log in since this morning"]) {
      expect(looksLikeIssue(t), t).toBe(true);
    }
    for (const t of ["hi", "Thanks!", "ok noted", "good morning team", "👍👍", "lol"]) {
      expect(looksLikeIssue(t), t).toBe(false);
    }
    expect(isBotCommand("/start")).toBe(true);
    expect(isBotCommand("/help@other_bot")).toBe(true);
    expect(isBotCommand("/start where is my order 1042 please")).toBe(false);
  });
});

describe("trust levels", () => {
  const acme = { name: "Acme", externalRef: "1" };
  const group = { chatType: "group" as const, audience: "customer" as const, title: "Acme x Shop" };
  const dm = { chatType: "private" as const, audience: "customer" as const, title: null };
  const person = (o: Partial<{ role: "unknown" | "end_customer" | "client_staff" | "internal"; customerRef: string; verifiedAt: Date; client: typeof acme }>) => ({
    role: o.role ?? "unknown",
    customerRef: o.customerRef ?? null,
    verifiedAt: o.verifiedAt ?? null,
    client: o.client ?? null,
  });

  it("a group decides for everyone in it", () => {
    expect(decideTrust({ ...group, client: acme }, null)).toMatchObject({ trust: "client_staff", client: { name: "Acme", ref: "1" } });
    expect(decideTrust({ ...group, client: null }, null).trust).toBe("unverified");
    // Verified in private, but a group reply is seen by everyone: still unverified there.
    expect(decideTrust({ ...group, client: null }, person({ customerRef: "c-9", verifiedAt: new Date() })).trust).toBe("unverified");
    expect(decideTrust({ ...group, audience: "internal", client: null }, null).trust).toBe("internal");
  });

  it("in a private chat, the person decides", () => {
    expect(decideTrust({ ...dm, client: null }, null).trust).toBe("unverified");
    expect(decideTrust({ ...dm, client: null }, person({ customerRef: "c-9", verifiedAt: new Date() }))).toMatchObject({ trust: "verified_customer", customerRef: "c-9" });
    expect(decideTrust({ ...dm, client: null }, person({ role: "client_staff", client: acme }))).toMatchObject({ trust: "client_staff", client: { name: "Acme" } });
    expect(decideTrust({ ...dm, client: null }, person({ role: "internal" })).trust).toBe("internal");
    // A customer ref without a support agent's verification is not enough.
    expect(decideTrust({ ...dm, client: null }, person({ customerRef: "c-9" })).trust).toBe("unverified");
  });
});

describe("group chats", () => {
  beforeEach(resetDb);

  it("opens issues only for support requests; follow-ups join by sender or reply; chatter stays out", async () => {
    const { post, inbound } = await connected();
    expect((await post(groupMsg({ text: "good morning all", from: 7 }))).body.status).toBe("stored");
    expect(await db.issue.count()).toBe(0);

    await post(groupMsg({ text: "Where is order 1042? It's been 3 days", from: 7, messageId: 500 }));
    const issue = await db.issue.findFirstOrThrow({ include: { conversation: true } });
    expect(issue.conversation).toMatchObject({ chatType: "group", title: "Acme x Demo Shop", endUserRef: null });
    expect(inbound).toEqual([issue.id]);

    // Same sender soon after: joins their issue, even without issue words.
    await post(groupMsg({ text: "the customer is asking again", from: 7 }));
    // Someone else replying to the issue's message: joins it too.
    await post(groupMsg({ text: "same here", from: 8, name: "Kemi", replyTo: 500 }));
    // Someone else chatting: no issue.
    await post(groupMsg({ text: "thanks", from: 9, name: "Ife" }));
    // Commands for other bots are dropped.
    expect((await post(groupMsg({ text: "/stats@other_bot", from: 9 }))).body).toMatchObject({ status: "ignored" });

    expect(await db.issue.count()).toBe(1);
    const msgs = await db.message.findMany({ where: { issueId: issue.id, direction: "inbound" }, orderBy: { sentAt: "asc" } });
    expect(msgs.map((m) => m.senderName)).toEqual(["Tobi", "Tobi", "Kemi"]);
    expect(await db.message.count({ where: { issueId: null } })).toBe(2);
    // Everyone who wrote is in the people directory.
    expect((await db.contact.findMany()).map((c) => c.displayName).sort()).toEqual(["Ife", "Kemi", "Tobi"]);

    // A second, separate problem from another person is its own issue.
    await post(groupMsg({ text: "Payout for merchant 12 is still pending", from: 9, name: "Ife" }));
    expect(await db.issue.count()).toBe(2);
  });

  it("a message addressed to the bot always opens an issue", async () => {
    const { post } = await connected();
    await post(groupMsg({ text: "@fixloop_test_bot can you check this", from: 7 }));
    expect(await db.issue.count()).toBe(1);
  });

  it("the customer's own staff in a client group add context but never open or reopen issues", async () => {
    const { post, inbound, user } = await connected();
    await post(groupMsg({ text: "Where is order 1042?", from: 7, messageId: 600 }));
    const issue = await db.issue.findFirstOrThrow();
    const staff = await db.contact.create({ data: { workspaceId: user.workspaceId, externalRef: "99", role: "internal", displayName: "Support Sam" } });
    inbound.length = 0;

    await post(groupMsg({ text: "Our payment provider is down, payout 77 failed", from: 99, name: staff.displayName! }));
    expect(await db.issue.count()).toBe(1);
    await db.issue.update({ where: { id: issue.id }, data: { status: "replied" } });
    await post(groupMsg({ text: "checking now", from: 99, replyTo: 600 }));
    const after = await db.issue.findUniqueOrThrow({ where: { id: issue.id } });
    expect(after.status).toBe("replied");
    expect(inbound).toEqual([]);
    expect(await db.message.count({ where: { issueId: issue.id, direction: "inbound" } })).toBe(2);
  });

  it("linking a group to a client makes its members client staff, scoped to that client", async () => {
    const { post, user } = await connected();
    await post(groupMsg({ text: "Where is order 1042?", from: 7 }));
    const issue = await db.issue.findFirstOrThrow();
    let detail = await user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(detail.body.trust.level).toBe("unverified");
    expect(detail.body.conversation).toMatchObject({ chatType: "group", title: "Acme x Demo Shop", client: null });
    expect(detail.body.people.map((p: { name: string }) => p.name)).toEqual(["Tobi"]);

    const client = (await user.agent.post("/api/directory/clients").send({ name: "Acme Gadgets", externalRef: "1" }).expect(201)).body.client;
    await user.agent.post("/api/directory/clients").send({ name: "Acme Gadgets" }).expect(409);
    await user.agent.patch(`/api/directory/conversations/${detail.body.conversation.id}`).send({ clientId: client.id }).expect(200);
    await user.agent.patch("/api/workspace").send({ clientScopeHint: "orders.merchant_id and customers.merchant_id" }).expect(200);

    detail = await user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(detail.body.trust).toMatchObject({ level: "client_staff", client: { name: "Acme Gadgets", ref: "1" } });
    expect(detail.body.trust.sharing).toContain("orders.merchant_id");
    const chats = await user.agent.get("/api/directory/conversations?type=group").expect(200);
    expect(chats.body.conversations[0]).toMatchObject({ title: "Acme x Demo Shop", client: { name: "Acme Gadgets" }, openIssues: 1 });
  });

  it("a verified person in a private chat; another workspace can't touch the directory", async () => {
    const { app, post, user } = await connected();
    await post({ update_id: ++updateId, message: { message_id: 1, date: Math.floor(Date.now() / 1000), chat: { id: 4242, type: "private" }, from: { id: 4242, first_name: "Ada" }, text: "Where is my order 1042?" } });
    const issue = await db.issue.findFirstOrThrow();
    const contact = await db.contact.findFirstOrThrow({ where: { externalRef: "4242" } });

    const other = await signup(app, "other");
    await other.agent.patch(`/api/directory/contacts/${contact.id}`).send({ verified: true }).expect(404);
    const foreign = (await other.agent.post("/api/directory/clients").send({ name: "Other Co" }).expect(201)).body.client;
    await user.agent.patch(`/api/directory/contacts/${contact.id}`).send({ clientId: foreign.id }).expect(400);
    expect((await other.agent.get("/api/directory/contacts").expect(200)).body.contacts).toEqual([]);

    const vouched = await user.agent.patch(`/api/directory/contacts/${contact.id}`).send({ role: "end_customer", customerRef: "1", verified: true }).expect(200);
    expect(vouched.body.contact).toMatchObject({ verified: true, customerRef: "1", role: "end_customer" });
    const detail = await user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(detail.body.trust).toMatchObject({ level: "verified_customer", customerRef: "1" });
    const audit = await db.auditEvent.findFirst({ where: { action: "contact.verified", targetId: contact.id } });
    expect(audit?.actorId).toBe(user.userId);
  });

  it("replies to the issue's own latest message when issues interleave in a group", async () => {
    const { post, user, telegram } = await connected();
    await post(groupMsg({ text: "Where is order 1042?", from: 7, messageId: 700 }));
    await post(groupMsg({ text: "Payout 12 is pending", from: 9, name: "Ife", messageId: 701 }));
    await post(groupMsg({ text: "any update on 1042?", from: 7, messageId: 702 }));
    await post(groupMsg({ text: "payout still stuck", from: 9, name: "Ife", messageId: 703 }));
    const first = await db.issue.findFirstOrThrow({ orderBy: { createdAt: "asc" } });

    const draft = (await user.agent.post(`/api/issues/${first.id}/drafts`).send({ body: "It shipped yesterday." }).expect(201)).body.draft;
    await user.agent.post(`/api/drafts/${draft.id}/approve`).expect(200);
    expect(telegram.sent.at(-1)).toMatchObject({ chatId: String(GROUP), replyToMessageId: 702 });
    const out = await db.message.findFirstOrThrow({ where: { direction: "outbound" } });
    expect(out.issueId).toBe(first.id);
  });
});
