import { beforeEach, describe, expect, it } from "vitest";
import { joinIfDuplicate } from "../src/issues/duplicates.js";
import { createAnthropicQuickAnswerClient, writeQuickAnswer, type QuickAnswerClient, type QuickAnswerInput, type QuickToolResult } from "../src/replies/quick.js";
import { shopLookups, wroteEmail, wroteNumber, wrotePhone } from "../src/shops/tools.js";
import type { TriageOutcome } from "../src/triage/service.js";
import { FakeShop } from "./fakes.js";
import { connectShop, db, makeApp, makeDeps, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

const ORDER = {
  number: "1042",
  status: "Processing",
  ordered_on: "2026-12-30",
  paid_on: "2026-12-30",
  completed_on: "",
  items: [{ name: "Blue mug", quantity: 2 }],
  shipping_method: "Flat rate",
  tracking: [{ number: "TRK1", carrier: "DHL", link: "https://dhl.test/TRK1" }],
  total: "£20.00",
};
const OK: TriageOutcome = {
  status: "ok",
  result: { category: "question", severity: "low", summary: "Order question", needs_investigation: false, needs_code_change: false, suggested_repo_id: null, confidence: 0.9, reasoning_summary: "r", suggested_next_step: "n", affected_area: "", reproducibility: "not_applicable" },
};

/** Claude, asking for the lookups a test lists, then answering. */
class ScriptedClaude implements QuickAnswerClient {
  inputs: QuickAnswerInput[] = [];
  results: QuickToolResult[] = [];
  during: () => Promise<unknown> = async () => undefined;
  answerNext = { reply: "Your order is being packed.", answered_from_knowledge: true, needs_account_data: false, team_note: "" };
  constructor(public asks: Array<[string, unknown]> = []) {}
  async answer(input: QuickAnswerInput) {
    this.inputs.push(input);
    for (const [name, args] of this.asks) {
      const tool = input.tools?.find((t) => t.name === name);
      this.results.push(tool ? await tool.run(args) : { content: "not offered", isError: true });
    }
    await this.during();
    return { ok: true as const, output: this.answerNext };
  }
}

async function shopWorkspace(claude: QuickAnswerClient) {
  const shop = new FakeShop();
  shop.handlers["find-order"] = (b) => ({ body: b.order_number === "1042" && (b.email === "ada@example.test" || b.phone === "+2348031234567") ? { found: true, order: { ...ORDER, billing_address: "1 Secret Street", customer: "Secretname" } } : { found: false } });
  shop.handlers["product-availability"] = () => ({ body: { products: [{ name: "Blue mug", price: "£8.00", stock: "In stock", options: [], link: "https://shop.example.com/mug" }] } });
  const deps = makeDeps({ quickAnswers: claude, shopTransport: shop });
  const app = makeApp(deps);
  const user = await signup(app, "lookups");
  await connectShop(app, user, shop);
  await db.shopConnection.updateMany({ data: { verifiedAt: new Date() } });
  return { shop, deps, app, user };
}

let n = 700;
async function customer(workspaceId: string, text: string, opts: { whatsapp?: string; group?: boolean } = {}) {
  n += 1;
  const ref = opts.whatsapp ?? String(n);
  const link = opts.whatsapp
    ? { source: "whatsapp", whatsappIntegrationId: (await db.whatsAppIntegration.create({ data: { workspaceId, startCode: `start-${n}` } })).id }
    : { integrationId: (await db.telegramIntegration.create({ data: { workspaceId, botId: String(n), botUsername: "b", botTokenEnc: "x", webhookSecretHash: `l${n}` } })).id };
  const conv = await db.conversation.create({ data: { workspaceId, ...link, externalChatId: ref, endUserName: "Ada", endUserRef: opts.group ? null : ref, chatType: opts.group ? "group" : "private" } });
  const issue = await db.issue.create({ data: { workspaceId, conversationId: conv.id, summary: "Order question", category: "question" } });
  const say = (t: string, direction: "inbound" | "outbound" = "inbound") => {
    n += 1;
    return db.message.create({ data: { workspaceId, conversationId: conv.id, issueId: issue.id, senderRef: ref, direction, text: t, sentAt: new Date(), idempotencyKey: `l-${n}`, externalMessageId: String(n) } });
  };
  await say(text);
  return { issue, say };
}

describe("order lookups in suggested answers", () => {
  it("looks up the customer's own order, drops anything private, and still waits for approval", async () => {
    const claude = new ScriptedClaude([["find_order", { order_number: "#1042", email: "ada@example.test" }]]);
    const { shop, deps, user } = await shopWorkspace(claude);
    const { issue } = await customer(user.workspaceId, "Where is my order #1042? I used ada@example.test.");
    const id = await writeQuickAnswer(deps, issue.id, OK);

    expect(shop.calls.filter((c) => c.endpoint === "find-order").map((c) => c.body)).toEqual([{ order_number: "1042", email: "ada@example.test" }]);
    expect(JSON.parse(claude.results[0]!.content)).toEqual({ found: true, order: ORDER });
    const draft = await db.draftReply.findUniqueOrThrow({ where: { id: id! } });
    expect(draft).toMatchObject({ status: "draft", origin: "quick", teamNote: "Looked up order #1042: the customer's contact matches it." });
    expect(await db.message.count({ where: { direction: "outbound" } })).toBe(0);
    const log = await db.auditEvent.findFirstOrThrow({ where: { action: "draft.created" } });
    expect(log.metadata).toMatchObject({ lookups: ["order:found"] });
    expect(JSON.stringify(log.metadata)).not.toMatch(/1042|example/);
  });

  it("never asks the shop with a number or contact the customer didn't write", async () => {
    const claude = new ScriptedClaude([
      ["find_order", { order_number: "1043", email: "ada@example.test" }],
      ["find_order", { order_number: "104", email: "ada@example.test" }],
      ["find_order", { order_number: "1042", email: "bob@example.test" }],
      ["find_order", { order_number: "1042", phone: "+2348031234567" }],
      ["find_order", { order_number: "1042" }],
      ["find_order", { order_number: ["1042"], email: "ada@example.test" }],
    ]);
    const { shop, deps, user } = await shopWorkspace(claude);
    const { issue, say } = await customer(user.workspaceId, "Where is order 1042? I'm ada@example.test");
    await say("Is it bob@example.test or +2348031234567, order 1043?", "outbound");
    await writeQuickAnswer(deps, issue.id, OK);
    expect(claude.results.every((r) => r.isError)).toBe(true);
    expect(shop.calls.filter((c) => c.endpoint === "find-order")).toEqual([]);
  });

  it("counts a WhatsApp sender's number as proof, taken from WhatsApp and not from Claude", async () => {
    const claude = new ScriptedClaude([["find_order", { order_number: "1042", phone: "+4479460958000" }]]);
    const { shop, deps, user } = await shopWorkspace(claude);
    await db.workspace.update({ where: { id: user.workspaceId }, data: { piiRedactContacts: true } });
    const { issue } = await customer(user.workspaceId, "order 1042 please", { whatsapp: "2348031234567" });
    await writeQuickAnswer(deps, issue.id, OK);
    expect(shop.calls.at(-1)!.body).toEqual({ order_number: "1042", phone: "+2348031234567" });
    expect(claude.results[0]!.isError).toBeUndefined();
  });

  it("offers no order lookup in groups, with hidden contacts, or without a proven shop", async () => {
    const claude = new ScriptedClaude();
    claude.answerNext.needs_account_data = true;
    const { deps, user } = await shopWorkspace(claude);
    const names = () => claude.inputs.at(-1)!.tools?.map((t) => t.name);
    await writeQuickAnswer(deps, (await customer(user.workspaceId, "order 1042 ada@example.test", { group: true })).issue.id, OK);
    expect(names()).toEqual(["product_availability"]);
    await db.workspace.update({ where: { id: user.workspaceId }, data: { piiRedactContacts: true } });
    const id = await writeQuickAnswer(deps, (await customer(user.workspaceId, "order 1042 [email]")).issue.id, OK);
    expect(names()).toEqual(["product_availability"]);
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: id! } })).teamNote).toMatch(/hidden from messages/);
    await db.shopConnection.updateMany({ data: { verifiedAt: null } });
    await writeQuickAnswer(deps, (await customer(user.workspaceId, "order 1042")).issue.id, OK);
    expect(names()).toBeUndefined();
  });

  it("another workspace's customer can't reach this shop", async () => {
    const claude = new ScriptedClaude([["find_order", { order_number: "1042", email: "ada@example.test" }]]);
    const { shop, deps, app } = await shopWorkspace(claude);
    const other = await signup(app, "other");
    await writeQuickAnswer(deps, (await customer(other.workspaceId, "order 1042, ada@example.test")).issue.id, OK);
    expect(claude.inputs[0]!.tools).toBeUndefined();
    expect(shop.calls.filter((c) => c.endpoint === "find-order")).toEqual([]);
  });

  it("tells the team when the shop can't be asked, and stops after four lookups", async () => {
    const claude = new ScriptedClaude(Array.from({ length: 6 }, () => ["product_availability", { query: "mug" }] as [string, unknown]));
    const { shop, deps, user } = await shopWorkspace(claude);
    await writeQuickAnswer(deps, (await customer(user.workspaceId, "Is the mug in stock?")).issue.id, OK);
    expect(shop.calls.filter((c) => c.endpoint === "product-availability")).toHaveLength(4);
    shop.down = true;
    claude.asks = [["find_order", { order_number: "1042", email: "ada@example.test" }]];
    const id = await writeQuickAnswer(deps, (await customer(user.workspaceId, "order 1042 ada@example.test")).issue.id, OK);
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: id! } })).teamNote).toMatch(/lookup failed: We couldn't reach the shop/);
    expect(claude.results.at(-1)).toMatchObject({ isError: true });
  });

  it("renews an untouched answer when the customer writes again, never one a person changed meanwhile", async () => {
    const claude = new ScriptedClaude();
    const { deps, user } = await shopWorkspace(claude);
    const { issue, say } = await customer(user.workspaceId, "Where is my order?");
    const again: TriageOutcome = { status: "skipped", reason: "status_awaiting_approval" };
    const first = await writeQuickAnswer(deps, issue.id, OK);
    expect(await writeQuickAnswer(deps, issue.id, again)).toBeNull();
    await say("It's 1042, ada@example.test");
    const second = await writeQuickAnswer(deps, issue.id, again);
    expect(second).toBeTruthy();
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: first! } })).status).toBe("discarded");

    await say("Hello?");
    claude.during = () => db.draftReply.update({ where: { id: second! }, data: { body: "Edited by a person" } });
    expect(await writeQuickAnswer(deps, issue.id, again)).toBeNull();
    expect(await db.draftReply.findMany({ where: { issueId: issue.id, status: "draft" } })).toMatchObject([{ id: second, body: "Edited by a person" }]);
  });

  it("doesn't join two customers asking the same about their orders", async () => {
    const { deps, user } = await shopWorkspace(new ScriptedClaude());
    const text = "Where is my parcel? Delivery tracking shows nothing, order late";
    await customer(user.workspaceId, text);
    const { issue } = await customer(user.workspaceId, text);
    expect(await joinIfDuplicate(deps, issue.id)).toBe(false);
    await db.issue.updateMany({ data: { category: "bug" } });
    expect(await joinIfDuplicate(deps, issue.id)).toBe(true);
  });
});

describe("what counts as written by the customer", () => {
  it("matches whole values only", () => {
    const said = "Order #WEB-9001, mail Ada.B@Example.test. Call 0803 123 4567";
    expect([wroteNumber(said, "web-9001"), wroteNumber(said, "9001"), wroteNumber(said, "900"), wroteNumber(said, "#"), wroteNumber(said, ".*")]).toEqual([true, true, false, false, false]);
    expect([wroteEmail(said, "ada.b@example.test"), wroteEmail(said, "b@example.test"), wroteEmail(said, "ada.b@example.te"), wroteEmail(said, "@")]).toEqual([true, false, false, false]);
    expect([wrotePhone(said, "08031234567"), wrotePhone(said, "0803-123-4567"), wrotePhone(said, "4567"), wrotePhone(said, "08031234568")]).toEqual([true, true, false, false]);
  });
  it("has no lookups for a disconnected shop", () => {
    expect(shopLookups({ db } as never, null, { source: "telegram", chatType: "private", endUserRef: null }, "", false)).toBeNull();
  });
});

describe("the calls to Claude", () => {
  const answer = { reply: "Hi", answered_from_knowledge: true, needs_account_data: false, team_note: "" };
  type Sent = { messages: Array<{ role: string; content: unknown }>; tool_choice?: { type: string }; tools?: Array<{ name: string; strict: boolean }>; system: string };
  function client(turns: Array<{ stop_reason: string; content: unknown[] }>) {
    const sent: Sent[] = [];
    const c = createAnthropicQuickAnswerClient({
      apiKey: "test",
      model: "claude-opus-5-5",
      fetch: async (_url, init) => {
        sent.push(JSON.parse(String(init?.body)) as Sent);
        const t = turns[Math.min(sent.length, turns.length) - 1]!;
        return new Response(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-opus-5-5", usage: { input_tokens: 1, output_tokens: 1 }, ...t }), { headers: { "content-type": "application/json" } });
      },
    });
    return { c, sent };
  }
  const use = (id: string, name = "stock") => ({ type: "tool_use", id, name, input: { query: "mug" } });
  const done = { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(answer) }] };
  const ran: unknown[] = [];
  const input = { company: "Ada", styleNotes: null, conversation: [], articles: [] };
  const tools = [{ name: "stock", description: "d", input_schema: { type: "object" as const, properties: {} }, run: async (i: unknown) => (ran.push(i), { content: "In stock" }) }];
  beforeEach(() => void (ran.length = 0));

  it("runs the lookups and sends every result back in one message", async () => {
    const first = { stop_reason: "tool_use", content: [{ type: "thinking", thinking: "", signature: "s" }, use("a"), use("b", "other")] };
    const { c, sent } = client([first, done]);
    expect(await c.answer({ ...input, tools })).toEqual({ ok: true, output: answer });
    expect(ran).toEqual([{ query: "mug" }]);
    expect(sent[0]!.tools).toMatchObject([{ name: "stock", strict: true }]);
    expect(sent[1]!.messages[1]).toEqual({ role: "assistant", content: first.content });
    expect(sent[1]!.messages[2]).toEqual({ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "In stock" }, { type: "tool_result", tool_use_id: "b", content: "No such tool.", is_error: true }] });
  });

  it("must answer after three rounds, and runs nothing from a turn that was cut off", async () => {
    const more = { stop_reason: "tool_use", content: [use("a")] };
    const loop = client([more, more, more, done]);
    expect((await loop.c.answer({ ...input, tools })).ok).toBe(true);
    expect(loop.sent.map((s) => s.tool_choice!.type)).toEqual(["auto", "auto", "auto", "none"]);
    ran.length = 0;
    const cut = client([{ stop_reason: "max_tokens", content: [use("a")] }]);
    expect(await cut.c.answer({ ...input, tools })).toMatchObject({ ok: false, reason: "unparseable" });
    expect(ran).toEqual([]);
  });

  it("without a shop, nothing about shops is sent", async () => {
    const { c, sent } = client([done]);
    expect((await c.answer(input)).ok).toBe(true);
    expect(sent[0]).not.toHaveProperty("tools");
    expect(sent[0]!.system).not.toMatch(/online shop/);
  });
});
