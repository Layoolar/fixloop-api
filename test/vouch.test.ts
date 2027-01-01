import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { reporterContext } from "../src/issues/trust.js";
import { investigationResult } from "../src/tasks/contract.js";
import { onTaskCompleted } from "../src/tasks/outcomes.js";
import { FakeGitHub, FakeTelegram, tgUpdate, VALID_BOT_TOKEN } from "./fakes.js";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

async function setup() {
  const telegram = new FakeTelegram();
  const github = new FakeGitHub();
  const app = makeApp({ telegram, github });
  const user = await signup(app, "vouch");
  const tg = await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
  const integrationId = tg.body.telegram.id as string;
  const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
  const post = (body: unknown) =>
    request(app).post(`/api/webhooks/telegram/${integrationId}`).set("x-telegram-bot-api-secret-token", secret).send(body as object).expect(200);
  return { app, telegram, github, user, integrationId, post };
}

/** Stores a finished investigation for the issue, as the runner would, and runs what follows. */
async function finishInvestigation(ctx: Awaited<ReturnType<typeof setup>>, issueId: string, extra: Record<string, unknown>) {
  await connectGitHub(ctx.app, ctx.github, ctx.user);
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: ctx.user.workspaceId } });
  const result = {
    status: "answered",
    diagnosis: "Payment 1041 was captured twice.",
    facts: [],
    hypotheses: [],
    draft_reply: "Thanks! Before I share order details, can you confirm the email on your order?",
    confidence: 0.8,
    suggested_next_step: "",
    suggested_fix_repo: null,
    identity_verified: false,
    queries: [],
    files_examined: [],
    ...extra,
  };
  expect(investigationResult.safeParse(result).success).toBe(true);
  const task = await db.task.create({
    data: {
      workspaceId: ctx.user.workspaceId,
      issueId,
      repositoryId: repo.id,
      type: "investigate",
      mode: "investigate",
      state: "completed",
      instructions: {},
      baseBranch: "main",
      idempotencyKey: `t-${issueId}-${Math.random()}`,
      result,
    },
  });
  await onTaskCompleted(db, task.id);
}

const IDENTITY = {
  candidates: [
    { customer_ref: "cus_17", name: "Ada Demo", reason: "owns order 1041 from the message" },
    { customer_ref: "cus_22", name: "Ada D.", reason: "same first name" },
  ],
  draft_if_verified: "Hi Ada, order 1041 was charged twice; we've refunded the extra $48.60.",
};

describe("who is this? (vouch and re-draft)", () => {
  it("results from older Actions without identity still parse", () => {
    const old = { status: "answered", diagnosis: "d", facts: [], hypotheses: [], draft_reply: "r", confidence: 1, suggested_next_step: "", suggested_fix_repo: null, identity_verified: true, queries: [], files_examined: [] };
    expect(investigationResult.safeParse(old).success).toBe(true);
  });

  it("confirming the suggested customer swaps in the held reply and verifies the person", async () => {
    const ctx = await setup();
    await ctx.user.agent.patch("/api/workspace").send({ identityLookupHint: "customers.telegram_username matches the Telegram username" }).expect(200);
    await ctx.post(tgUpdate({ chatId: 555, fromId: 555, text: "My payment for order 1041 was taken twice" }));
    const issue = await db.issue.findFirstOrThrow({ where: { workspaceId: ctx.user.workspaceId } });

    const rc = await reporterContext(db, issue);
    expect(rc.reporter).toEqual({ name: "Ada User", telegram_id: "555", username: null });
    expect(rc.identity_lookup).toMatch(/telegram_username/);

    await finishInvestigation(ctx, issue.id, { identity: IDENTITY });
    const before = await ctx.user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(before.body.trust.level).toBe("unverified");
    const draft = before.body.drafts[0];
    expect(draft.body).toMatch(/confirm the email/);
    expect(draft.ifVerified.body).toMatch(/refunded the extra/);
    expect(draft.identityCandidates.map((c: { customer_ref: string }) => c.customer_ref)).toEqual(["cus_17", "cus_22"]);

    const v = await ctx.user.agent.post(`/api/issues/${issue.id}/vouch`).send({ customerRef: "CUS_17 " }).expect(200);
    expect(v.body.redrafted).toBe(true);
    expect(v.body.draft).toMatchObject({ body: IDENTITY.draft_if_verified, ifVerified: null, identityCandidates: [] });

    const after = await ctx.user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(after.body.trust).toMatchObject({ level: "verified_customer", customerRef: "CUS_17" });
    const contact = await db.contact.findFirstOrThrow({ where: { workspaceId: ctx.user.workspaceId, externalRef: "555" } });
    expect(contact).toMatchObject({ role: "end_customer", customerRef: "CUS_17", verifiedByUserId: ctx.user.userId });
    expect(after.body.timeline.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["contact.verified", "draft.redrafted"]));
  });

  it("confirming someone else verifies them but throws the held reply away", async () => {
    const ctx = await setup();
    await ctx.post(tgUpdate({ chatId: 556, fromId: 556, text: "Where is order 1041?" }));
    const issue = await db.issue.findFirstOrThrow({ where: { workspaceId: ctx.user.workspaceId } });
    await finishInvestigation(ctx, issue.id, { identity: IDENTITY });

    const v = await ctx.user.agent.post(`/api/issues/${issue.id}/vouch`).send({ customerRef: "cus_22" }).expect(200);
    expect(v.body.redrafted).toBe(false);
    expect(v.body.draft).toMatchObject({ body: expect.stringMatching(/confirm the email/), ifVerified: null });
    const after = await ctx.user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(after.body.trust).toMatchObject({ level: "verified_customer", customerRef: "cus_22" });
  });

  it("no identity in the result: nothing is held; vouching still verifies", async () => {
    const ctx = await setup();
    await ctx.post(tgUpdate({ chatId: 557, fromId: 557, text: "Refund for order 1045 please" }));
    const issue = await db.issue.findFirstOrThrow({ where: { workspaceId: ctx.user.workspaceId } });
    await finishInvestigation(ctx, issue.id, { identity: null });
    const d = await ctx.user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(d.body.drafts[0].ifVerified).toBeNull();
    const v = await ctx.user.agent.post(`/api/issues/${issue.id}/vouch`).send({ customerRef: "cus_9" }).expect(200);
    expect(v.body).toEqual({ redrafted: false, draft: null });
  });

  it("refuses group chats, other workspaces and the customer's own team", async () => {
    const ctx = await setup();
    const group = tgUpdate({ chatId: -100900, fromId: 7, text: "Payout for merchant 12 failed" });
    (group.message.chat as { type: string }).type = "supergroup";
    await ctx.post(group);
    const gIssue = await db.issue.findFirstOrThrow({ where: { workspaceId: ctx.user.workspaceId } });
    const r = await ctx.user.agent.post(`/api/issues/${gIssue.id}/vouch`).send({ customerRef: "x" }).expect(409);
    expect(r.body.error.code).toBe("group_chat");

    const other = await signup(ctx.app, "other");
    await other.agent.post(`/api/issues/${gIssue.id}/vouch`).send({ customerRef: "x" }).expect(404);

    await ctx.post(tgUpdate({ chatId: 558, fromId: 558, text: "My card was declined twice" }));
    const pIssue = await db.issue.findFirstOrThrow({ where: { workspaceId: ctx.user.workspaceId, conversation: { externalChatId: "558" } } });
    await db.contact.updateMany({ where: { externalRef: "558" }, data: { role: "internal" } });
    const t = await ctx.user.agent.post(`/api/issues/${pIssue.id}/vouch`).send({ customerRef: "x" }).expect(409);
    expect(t.body.error.code).toBe("internal");
  });
});

describe("client invite links", () => {
  it("a teammate who opens the link is that client's staff; turning links off stops new joins", async () => {
    const ctx = await setup();
    const c = await ctx.user.agent.post("/api/directory/clients").send({ name: "Acme" }).expect(201);
    const clientId = c.body.client.id as string;
    const link = await ctx.user.agent.post(`/api/directory/clients/${clientId}/invite-link`).send({}).expect(201);
    expect(link.body.url).toMatch(/^https:\/\/t\.me\/fixloop_test_bot\?start=i[A-Za-z0-9_-]{20}$/);
    const code = new URL(link.body.url).searchParams.get("start")!;

    await ctx.post(tgUpdate({ chatId: 701, fromId: 701, text: `/start ${code}` }));
    expect(ctx.telegram.sent.at(-1)?.text).toMatch(/set up as Acme staff/);
    const contact = await db.contact.findFirstOrThrow({ where: { externalRef: "701" } });
    expect(contact).toMatchObject({ role: "client_staff", clientId });
    expect(await db.issue.count()).toBe(0);

    await ctx.post(tgUpdate({ chatId: 701, fromId: 701, text: "Order 1043 hasn't shipped, can you check?" }));
    const issue = await db.issue.findFirstOrThrow({ where: { workspaceId: ctx.user.workspaceId } });
    const d = await ctx.user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(d.body.trust).toMatchObject({ level: "client_staff", client: { name: "Acme" } });

    await ctx.user.agent.delete(`/api/directory/clients/${clientId}/invite-links`).expect(200);
    await ctx.post(tgUpdate({ chatId: 702, fromId: 702, text: `/start ${code}` }));
    expect(ctx.telegram.sent.at(-1)?.text).toMatch(/expired or was turned off/);
    expect(await db.contact.count({ where: { externalRef: "702", role: "client_staff" } })).toBe(0);

    // Another workspace can't make links for this client.
    const other = await signup(ctx.app, "other");
    await other.agent.post(`/api/directory/clients/${clientId}/invite-link`).send({}).expect(404);
  });
});
