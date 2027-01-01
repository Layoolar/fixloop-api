import { createHmac } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { verifyWhatsAppSignature, WhatsAppError } from "../src/integrations/whatsapp/client.js";
import { messageContent, newStartCode, parseStartCode, supportLink } from "../src/integrations/whatsapp/service.js";
import { FakeWhatsApp, WHATSAPP_ENV } from "./fakes.js";
import { db, makeApp, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

const ALICE = "2348012345678";
let seq = 0;
const ts = () => String(Math.floor(Date.now() / 1000));

function waText(from: string, body: string, extra: Record<string, unknown> = {}) {
  return { from, id: `wamid.IN${++seq}`, timestamp: ts(), type: "text", text: { body }, ...extra };
}

function payload(messages: unknown[], name = "Alice", phoneNumberId = WHATSAPP_ENV.WHATSAPP_PHONE_NUMBER_ID) {
  const from = (messages[0] as { from?: string } | undefined)?.from ?? ALICE;
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA1",
        changes: [
          {
            field: "messages",
            value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15556413894", phone_number_id: phoneNumberId }, contacts: [{ wa_id: from, profile: { name } }], messages },
          },
        ],
      },
    ],
  };
}

function setup(enabled = true, extra: Partial<ReturnType<typeof loadConfig>> = {}) {
  const whatsapp = new FakeWhatsApp();
  const config = enabled ? { ...loadConfig(), ...WHATSAPP_ENV, ...extra } : loadConfig();
  const app = makeApp({ whatsapp, config });
  const post = (body: unknown, secret = WHATSAPP_ENV.WHATSAPP_APP_SECRET) => {
    const raw = JSON.stringify(body);
    const sig = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    return request(app).post("/api/webhooks/whatsapp").set("x-hub-signature-256", sig).set("content-type", "application/json").send(raw);
  };
  return { app, whatsapp, post };
}

async function turnOn(s: ReturnType<typeof setup>, label = "wa") {
  const owner = await signup(s.app, label);
  const res = await owner.agent.post("/api/connections/whatsapp").send({}).expect(201);
  return { owner, code: res.body.whatsapp.connected.startCode as string, link: res.body.whatsapp.connected.link as string };
}

describe("WhatsApp helpers", () => {
  it("makes and reads support codes and links, and checks Meta's signature", () => {
    const code = newStartCode();
    expect(code).toMatch(/^FX-[A-HJ-NP-Z2-9]{8}$/);
    expect(parseStartCode(`Hi Acme, I need help. (${code.toLowerCase()})`)).toBe(code);
    expect(parseStartCode("order FX-123 failed")).toBeNull();
    const link = supportLink("+1 555-641-3894", code, "Acme & Co");
    expect(link).toBe(`https://wa.me/15556413894?text=${encodeURIComponent(`Hi Acme & Co, I need help. (${code})`)}`);
    const body = Buffer.from('{"a":1}');
    const good = `sha256=${createHmac("sha256", "s3cret").update(body).digest("hex")}`;
    expect(verifyWhatsAppSignature("s3cret", body, good)).toBe(true);
    expect(verifyWhatsAppSignature("other", body, good)).toBe(false);
    expect(verifyWhatsAppSignature("s3cret", body, undefined)).toBe(false);
  });

  it("turns WhatsApp message types into text and attachments", () => {
    const base = { from: ALICE, id: "w1", timestamp: "1" };
    expect(messageContent({ ...base, type: "image", image: { id: "M1", caption: " screenshot of error " } })).toEqual({ text: "screenshot of error", attachments: [{ type: "photo", fileId: "M1" }] });
    expect(messageContent({ ...base, type: "location", location: { latitude: 6.5, longitude: 3.4, name: "Shop" } })?.text).toBe("Shop (6.5, 3.4)");
    expect(messageContent({ ...base, type: "reaction" })).toBeNull();
  });
});

describe("WhatsApp webhook", () => {
  it("answers Meta's URL check only with the verify token", async () => {
    const s = setup();
    const ok = await request(s.app).get("/api/webhooks/whatsapp").query({ "hub.mode": "subscribe", "hub.verify_token": WHATSAPP_ENV.WHATSAPP_VERIFY_TOKEN, "hub.challenge": "1158201444" }).expect(200);
    expect(ok.text).toBe("1158201444");
    await request(s.app).get("/api/webhooks/whatsapp").query({ "hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "x" }).expect(403);
    const off = setup(false);
    await request(off.app).get("/api/webhooks/whatsapp").query({ "hub.mode": "subscribe", "hub.verify_token": "", "hub.challenge": "x" }).expect(403);
  });

  it("refuses unsigned deliveries and ignores other phone numbers", async () => {
    const s = setup();
    await turnOn(s);
    await s.post(payload([waText(ALICE, "payout failed")]), "wrong-secret").expect(401);
    await s.post(payload([waText(ALICE, "payout failed")], "Alice", "999")).expect(200);
    expect(await db.message.count()).toBe(0);
    expect(s.whatsapp.sent).toHaveLength(0);
  });
});

describe("WhatsApp on Fixloop's number", () => {
  it("is offered only when the server has a number, and gives a support link", async () => {
    const off = setup(false);
    const o = await signup(off.app, "off");
    expect((await o.agent.get("/api/connections").expect(200)).body.whatsapp).toEqual({ available: false, number: null, connected: null });
    await o.agent.post("/api/connections/whatsapp").send({}).expect(409);

    const s = setup();
    const { owner, code, link } = await turnOn(s);
    expect(link).toContain("https://wa.me/15556413894?text=");
    expect(decodeURIComponent(link)).toContain(code);
    const view = (await owner.agent.get("/api/connections").expect(200)).body.whatsapp;
    expect(view).toMatchObject({ available: true, number: "+1 555-641-3894", connected: { listenOnly: false, startCode: code } });
    expect(JSON.stringify(view)).not.toContain(WHATSAPP_ENV.WHATSAPP_ACCESS_TOKEN);
    const steps = (await owner.agent.get("/api/workspace/setup").expect(200)).body.steps;
    expect(steps[0]).toMatchObject({ state: "done", detail: "WhatsApp turned on" });
  });

  it("routes by support link, opens an issue, acknowledges, and sends the approved reply", async () => {
    const s = setup();
    const { owner, code } = await turnOn(s, "shop");

    // Before using a link, the person is told how to reach a team.
    await s.post(payload([waText(ALICE, "hello?")])).expect(200);
    expect(s.whatsapp.to(ALICE)[0]!.text).toContain("support link");
    expect(await db.issue.count()).toBe(0);

    // The link's prefilled text only starts the chat.
    await s.post(payload([waText(ALICE, `Hi shop workspace, I need help. (${code})`)])).expect(200);
    expect(s.whatsapp.to(ALICE).at(-1)!.text).toContain("You're now talking to shop workspace");
    expect(await db.issue.count()).toBe(0);

    const report = waText(ALICE, "My payout for order 1042 failed");
    await s.post(payload([report])).expect(200);
    await s.post(payload([report])).expect(200); // Meta retries: stored once
    const issue = await db.issue.findFirstOrThrow({ include: { conversation: true } });
    expect(issue.workspaceId).toBe(owner.workspaceId);
    expect(issue.conversation).toMatchObject({ source: "whatsapp", externalChatId: ALICE, endUserName: "Alice", chatType: "private" });
    expect(issue.conversation.lastInboundAt).not.toBeNull();
    expect(await db.message.count({ where: { direction: "inbound" } })).toBe(1);
    expect(await db.contact.findFirst({ where: { source: "whatsapp", externalRef: ALICE } })).toMatchObject({ displayName: "Alice" });
    expect(s.whatsapp.to(ALICE).at(-1)!.text).toContain("we got your message");

    const draft = await db.draftReply.create({ data: { workspaceId: owner.workspaceId, issueId: issue.id, body: "Your payout for 1042 is going out today." } });
    const sent = await owner.agent.post(`/api/drafts/${draft.id}/approve`).expect(200);
    expect(sent.body.draft.status).toBe("sent");
    const out = s.whatsapp.to(ALICE).at(-1)!;
    expect(out).toMatchObject({ text: "Your payout for 1042 is going out today.", replyTo: report.id });
    const after = await db.issue.findUniqueOrThrow({ where: { id: issue.id } });
    expect(after.firstReplyAt).not.toBeNull();
    expect(after.status).toBe("replied");
    const detail = (await owner.agent.get(`/api/issues/${issue.id}`).expect(200)).body.conversation;
    expect(detail).toMatchObject({ source: "whatsapp", botActive: true, noteOnly: false, listenOnly: false });
    expect(new Date(detail.replyWindowEndsAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("won't send outside the 24-hour window, and says why", async () => {
    const s = setup();
    const { owner, code } = await turnOn(s);
    await s.post(payload([waText(ALICE, `(${code}) my card was charged twice`)])).expect(200);
    const issue = await db.issue.findFirstOrThrow();
    await db.conversation.update({ where: { id: issue.conversationId }, data: { lastInboundAt: new Date(Date.now() - 25 * 3600 * 1000) } });
    const before = s.whatsapp.sent.length;
    const draft = await db.draftReply.create({ data: { workspaceId: owner.workspaceId, issueId: issue.id, body: "Refunded." } });
    await owner.agent.post(`/api/drafts/${draft.id}/approve`).expect(502);
    const row = await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } });
    expect(row.status).toBe("send_failed");
    expect(row.sendError).toContain("24 hours");
    expect(s.whatsapp.sent.length).toBe(before);

    // Meta's own refusal is explained too.
    await db.conversation.update({ where: { id: issue.conversationId }, data: { lastInboundAt: new Date() } });
    s.whatsapp.failNext = new WhatsAppError("This number isn't on the test number's allowed list (Meta app > WhatsApp > API Setup > To)", 131030);
    await owner.agent.post(`/api/drafts/${draft.id}/approve`).expect(502);
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).sendError).toContain("allowed list");
  });

  it("listen-only: acknowledges, but replies go out from another channel", async () => {
    const s = setup();
    const { owner, code } = await turnOn(s);
    await owner.agent.patch("/api/connections/whatsapp").send({ listenOnly: true }).expect(200);
    await s.post(payload([waText(ALICE, `(${code}) transfer 88 is stuck`)])).expect(200);
    const issue = await db.issue.findFirstOrThrow();
    expect(s.whatsapp.to(ALICE).at(-1)!.text).toContain("we got your message");
    const draft = await db.draftReply.create({ data: { workspaceId: owner.workspaceId, issueId: issue.id, body: "Looking into it." } });
    const res = await owner.agent.post(`/api/drafts/${draft.id}/approve`).expect(409);
    expect(res.body.error.code ?? res.body.code).toBe("listen_only");
    expect((await owner.agent.get(`/api/issues/${issue.id}`).expect(200)).body.conversation.listenOnly).toBe(true);
  });

  it("listen-only with WHATSAPP_LISTEN_ONLY_ACK=false: sends nothing at all", async () => {
    const s = setup(true, { WHATSAPP_LISTEN_ONLY_ACK: false });
    const { owner, code } = await turnOn(s);
    await owner.agent.patch("/api/connections/whatsapp").send({ listenOnly: true }).expect(200);
    await s.post(payload([waText(ALICE, `Hi Acme, I need help. (${code})`)])).expect(200);
    await s.post(payload([waText(ALICE, "transfer 88 is stuck")])).expect(200);
    expect(s.whatsapp.to(ALICE)).toHaveLength(0);
    const issue = await db.issue.findFirstOrThrow();
    expect(await db.message.count({ where: { issueId: issue.id, direction: "outbound" } })).toBe(0);
  });

  it("the latest link decides the workspace; turning off stops new messages", async () => {
    const s = setup();
    const a = await turnOn(s, "first");
    const b = await turnOn(s, "second");
    await s.post(payload([waText(ALICE, `(${a.code}) order 5 missing`)])).expect(200);
    await s.post(payload([waText(ALICE, `(${b.code}) refund 9 not received`)])).expect(200);
    const issues = await db.issue.findMany({ orderBy: { createdAt: "asc" } });
    expect(issues.map((i) => i.workspaceId)).toEqual([a.owner.workspaceId, b.owner.workspaceId]);
    await s.post(payload([waText(ALICE, "any update on the refund?")])).expect(200);
    expect(await db.message.count({ where: { workspaceId: b.owner.workspaceId } })).toBeGreaterThanOrEqual(2);

    await b.owner.agent.delete("/api/connections/whatsapp").expect(204);
    const count = await db.message.count();
    await s.post(payload([waText(ALICE, "hello again")])).expect(200);
    expect(await db.message.count()).toBe(count);
    expect(s.whatsapp.to(ALICE).at(-1)!.text).toContain("support link");
  });
});
