import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";
import { FakeGitHub, FakeTelegram, tgUpdate, VALID_BOT_TOKEN } from "./fakes.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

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

/** Telegram message -> issue -> investigation -> runner result -> draft. The whole Milestone A path, with fakes. */
async function toDraft(draftText = "Hi Ada, your order shipped yesterday.") {
  const telegram = new FakeTelegram();
  const github = new FakeGitHub();
  const app = makeApp({ telegram, github, oidc: issuer.verifier() });
  const user = await signup(app, "replies");

  const tg = await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
  const integrationId = tg.body.telegram.id as string;
  const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
  await request(app)
    .post(`/api/webhooks/telegram/${integrationId}`)
    .set("x-telegram-bot-api-secret-token", secret)
    .send(tgUpdate({ chatId: 555, messageId: 77, text: "Where is my order 1234?" }))
    .expect(200);
  const issue = await db.issue.findFirstOrThrow({ where: { workspaceId: user.workspaceId } });

  await connectGitHub(app, github, user);
  github.workflows.add("acme/api");
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
  await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);

  const task = (await user.agent.post(`/api/issues/${issue.id}/investigate`).send({}).expect(201)).body.task;
  const jwt = await issuer.token({});
  const token = (await request(app).post("/api/agent/exchange").set("authorization", `Bearer ${jwt}`).send({ taskId: task.id, attempt: 1, mode: "investigate" }).expect(200)).body.token;
  await request(app).post(`/api/agent/tasks/${task.id}/result`).set("authorization", `Bearer ${token}`).send({ attempt: 1, outcome: "succeeded", result: investigation(draftText) }).expect(200);

  const draft = await db.draftReply.findFirstOrThrow({ where: { issueId: issue.id, status: "draft" } });
  // The instant acknowledgement went out when the issue opened; these tests look at replies only.
  telegram.sent.length = 0;
  return { app, telegram, user, issue, draft, integrationId, secret };
}

describe("draft from investigation", () => {
  it("creates a draft and moves the issue to awaiting_approval", async () => {
    const { issue, draft, user } = await toDraft();
    expect(draft.body).toContain("shipped");
    expect((await db.issue.findUniqueOrThrow({ where: { id: issue.id } })).status).toBe("awaiting_approval");
    const detail = await user.agent.get(`/api/issues/${issue.id}`).expect(200);
    expect(detail.body.drafts[0].status).toBe("draft");
    expect(detail.body.tasks[0].result.facts[0].statement).toBe("Order 1234 shipped");
    expect(detail.body.conversation.messages[0].text).toBe("Where is my order 1234?");
    expect(detail.body.timeline.map((e: { action: string }) => e.action)).toEqual(expect.arrayContaining(["issue.created", "task.created", "draft.created"]));
    const list = await user.agent.get("/api/issues?status=awaiting_approval").expect(200);
    expect(list.body.issues).toHaveLength(1);
    expect(list.body.issues[0].pendingDrafts).toBe(1);
  });
});

describe("approve and send", () => {
  it("sends the edited text as a reply to the end user's message, once", async () => {
    const { telegram, user, draft, issue } = await toDraft();
    await user.agent.patch(`/api/drafts/${draft.id}`).send({ body: "Hi Ada! Your order shipped yesterday." }).expect(200);
    const res = await user.agent.post(`/api/drafts/${draft.id}/approve`).expect(200);
    expect(res.body.draft.status).toBe("sent");
    expect(telegram.sent).toEqual([{ token: VALID_BOT_TOKEN, chatId: "555", text: "Hi Ada! Your order shipped yesterday.", replyToMessageId: 77 }]);
    expect((await db.issue.findUniqueOrThrow({ where: { id: issue.id } })).status).toBe("replied");
    const outbound = await db.message.findFirstOrThrow({ where: { conversationId: issue.conversationId, direction: "outbound", idempotencyKey: { startsWith: "out:" } } });
    expect(outbound.text).toContain("Hi Ada!");

    const again = await user.agent.post(`/api/drafts/${draft.id}/approve`);
    expect(again.status).toBe(409);
    expect(telegram.sent).toHaveLength(1);
    await user.agent.patch(`/api/drafts/${draft.id}`).send({ body: "changed" }).expect(409);
  });

  it("two concurrent approvals send once", async () => {
    const { telegram, user, draft } = await toDraft();
    const [a, b] = await Promise.all([user.agent.post(`/api/drafts/${draft.id}/approve`), user.agent.post(`/api/drafts/${draft.id}/approve`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(telegram.sent).toHaveLength(1);
  });

  it("a discarded draft cannot be sent and the issue goes back to open", async () => {
    const { telegram, user, draft, issue } = await toDraft();
    await user.agent.post(`/api/drafts/${draft.id}/discard`).expect(200);
    expect((await db.issue.findUniqueOrThrow({ where: { id: issue.id } })).status).toBe("open");
    await user.agent.post(`/api/drafts/${draft.id}/approve`).expect(409);
    expect(telegram.sent).toHaveLength(0);
  });

  it("a failed send is recorded safely and can be retried", async () => {
    const { telegram, user, draft } = await toDraft();
    telegram.failSend = true;
    const failed = await user.agent.post(`/api/drafts/${draft.id}/approve`);
    expect(failed.status).toBe(502);
    expect(failed.body.draft.status).toBe("send_failed");
    expect(failed.body.draft.sendError).toMatch(/blocked by the user/);
    expect(failed.body.draft.sendError).not.toContain(VALID_BOT_TOKEN);
    telegram.failSend = false;
    const ok = await user.agent.post(`/api/drafts/${draft.id}/approve`).expect(200);
    expect(ok.body.draft.status).toBe("sent");
    expect(telegram.sent).toHaveLength(1);
  });

  it("every approval and send is audited", async () => {
    const { user, draft } = await toDraft();
    await user.agent.post(`/api/drafts/${draft.id}/approve`).expect(200);
    const actions = (await db.auditEvent.findMany({ where: { targetId: draft.id }, orderBy: { createdAt: "asc" } })).map((e) => [e.action, e.actorId]);
    expect(actions).toEqual([
      ["draft.created", null],
      ["draft.approved", user.userId],
      ["draft.sent", user.userId],
    ]);
  });

  it("only members of the workspace can see, edit, approve or discard", async () => {
    const { app, telegram, draft, issue } = await toDraft();
    const other = await signup(app, "other");
    await other.agent.get(`/api/issues/${issue.id}`).expect(404);
    await other.agent.patch(`/api/drafts/${draft.id}`).send({ body: "pwned" }).expect(404);
    await other.agent.post(`/api/drafts/${draft.id}/approve`).expect(404);
    await other.agent.post(`/api/drafts/${draft.id}/discard`).expect(404);
    await other.agent.post(`/api/issues/${issue.id}/drafts`).send({ body: "x" }).expect(404);
    expect((await other.agent.get("/api/issues").expect(200)).body.issues).toHaveLength(0);
    expect(telegram.sent).toHaveLength(0);
    await request(app).post(`/api/drafts/${draft.id}/approve`).expect(401);
  });

  it("a manual draft works when there was no investigation, and the end user writing back reopens the issue", async () => {
    const { app, telegram, user, issue, draft, integrationId, secret } = await toDraft();
    await user.agent.post(`/api/drafts/${draft.id}/discard`).expect(200);
    const manual = await user.agent.post(`/api/issues/${issue.id}/drafts`).send({ body: "  Checking on this now.  " }).expect(201);
    expect(manual.body.draft.body).toBe("Checking on this now.");
    await user.agent.post(`/api/drafts/${manual.body.draft.id}/approve`).expect(200);
    expect(telegram.sent[0]?.text).toBe("Checking on this now.");
    await request(app).post(`/api/webhooks/telegram/${integrationId}`).set("x-telegram-bot-api-secret-token", secret).send(tgUpdate({ chatId: 555, text: "thanks, still waiting" })).expect(200);
    expect((await db.issue.findUniqueOrThrow({ where: { id: issue.id } })).status).toBe("open");
  });

  it("issue status can be set to resolved by a human, not to working statuses", async () => {
    const { user, issue } = await toDraft();
    await user.agent.patch(`/api/issues/${issue.id}`).send({ status: "resolved" }).expect(200);
    await user.agent.patch(`/api/issues/${issue.id}`).send({ status: "investigating" }).expect(400);
  });

  it("refuses to send through a disconnected bot", async () => {
    const { user, draft, integrationId, telegram } = await toDraft();
    await user.agent.delete(`/api/integrations/telegram/${integrationId}`).expect(200);
    const res = await user.agent.post(`/api/drafts/${draft.id}/approve`);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("integration_inactive");
    expect(telegram.sent).toHaveLength(0);
  });
});
