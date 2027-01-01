import { createHmac } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { alertDraft } from "../src/integrations/telegram/team.js";
import { commentOnTicket } from "../src/integrations/trackers/service.js";
import { FakeGitHub, FakeHelpdesk, FakeSlack, FakeTrackers, SLACK_SIGNING_SECRET, VALID_SLACK_TOKEN } from "./fakes.js";
import { connectGitHub, db, makeApp, makeDeps, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

function signed(body: string, secret = SLACK_SIGNING_SECRET) {
  const ts = String(Math.floor(Date.now() / 1000));
  return { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hmacSha256Hex(secret, `v0:${ts}:${body}`)}` };
}

let tsSeq = 0;
const nextTs = () => `1735000000.${String(++tsSeq).padStart(6, "0")}`;

async function slackSetup() {
  const slack = new FakeSlack();
  const helpdesk = new FakeHelpdesk();
  const app = makeApp({ slack, helpdesk });
  const deps = makeDeps({ slack, helpdesk });
  const owner = await signup(app, "slack");
  await db.user.update({ where: { id: owner.userId }, data: { name: "Sam" } });
  slack.users.set("U_SAM", { name: "Sam", email: owner.email.toUpperCase(), isBot: false });
  slack.users.set("U_TOBI", { name: "Tobi (Acme)", email: "tobi@acme.test", isBot: false });
  const conn = await owner.agent.post("/api/connections/slack").send({ botToken: VALID_SLACK_TOKEN, signingSecret: SLACK_SIGNING_SECRET }).expect(201);
  const slackId = conn.body.slack.id as string;
  const event = (e: Record<string, unknown>) => {
    const body = JSON.stringify({ type: "event_callback", team_id: "T_DEMO", event_id: `Ev${++tsSeq}`, event: { type: "message", ...e } });
    return request(app).post("/api/webhooks/slack").set(signed(body)).set("content-type", "application/json").send(body);
  };
  const interact = (payload: Record<string, unknown>) => {
    const body = `payload=${encodeURIComponent(JSON.stringify({ team: { id: "T_DEMO" }, ...payload }))}`;
    return request(app).post("/api/webhooks/slack").set(signed(body)).set("content-type", "application/x-www-form-urlencoded").send(body);
  };
  return { app, deps, slack, owner, slackId, event, interact };
}

describe("Slack", () => {
  it("connects with the bot token and signing secret, and refuses a bad token", async () => {
    const s = await slackSetup();
    await s.owner.agent.post("/api/connections/slack").send({ botToken: "xoxb-wrong-token-here", signingSecret: SLACK_SIGNING_SECRET }).expect(400);
    await s.owner.agent.post("/api/connections/slack").send({ botToken: "xoxp-user-token-123", signingSecret: SLACK_SIGNING_SECRET }).expect(400);
    const list = (await s.owner.agent.get("/api/connections").expect(200)).body;
    expect(list.slack).toEqual([expect.objectContaining({ teamId: "T_DEMO", teamName: "Demo Shop" })]);
    expect(list.slackManifest.settings.event_subscriptions.request_url).toBe("https://api.test.local/api/webhooks/slack");
    expect(JSON.stringify(list)).not.toContain(VALID_SLACK_TOKEN);
    const row = await db.slackIntegration.findFirstOrThrow();
    expect(row.botTokenEnc).not.toContain(VALID_SLACK_TOKEN);
  });

  it("answers Slack's URL check and refuses unsigned events", async () => {
    const s = await slackSetup();
    const check = await request(s.app).post("/api/webhooks/slack").send({ type: "url_verification", challenge: "abc123" }).expect(200);
    expect(check.body).toEqual({ challenge: "abc123" });
    const body = JSON.stringify({ type: "event_callback", team_id: "T_DEMO", event_id: "Ev1", event: { type: "message", channel: "C0ACME", user: "U_TOBI", text: "hi", ts: nextTs() } });
    await request(s.app).post("/api/webhooks/slack").set(signed(body, "wrong-secret-0123456789")).set("content-type", "application/json").send(body).expect(401);
    expect(await db.message.count()).toBe(0);
  });

  it("client channel to issue, team channel card, Approve from Slack replies in the thread", async () => {
    const s = await slackSetup();
    const client = (await s.owner.agent.post("/api/directory/clients").send({ name: "Acme" }).expect(201)).body.client;
    const channels = (await s.owner.agent.get(`/api/connections/slack/${s.slackId}/channels`).expect(200)).body.channels;
    expect(channels.map((c: { id: string }) => c.id)).toEqual(["C0TEAM", "C0ACME"]);
    await s.owner.agent.put(`/api/connections/slack/${s.slackId}/channels/C0TEAM`).send({ audience: "internal" }).expect(200);
    await s.owner.agent.put(`/api/connections/slack/${s.slackId}/channels/C0ACME`).send({ audience: "customer", clientId: client.id }).expect(200);

    // Chatter is ignored; a real problem opens an issue, acknowledged in its thread.
    await s.event({ channel: "C0ACME", user: "U_TOBI", text: "morning all", ts: nextTs() }).expect(200);
    const ts = nextTs();
    await s.event({ channel: "C0ACME", user: "U_TOBI", text: "<@U_BOT> payout for merchant 12 still pending", ts }).expect(200);
    const issue = await db.issue.findFirstOrThrow({ include: { conversation: true } });
    expect(issue.conversation).toMatchObject({ source: "slack", clientId: client.id, title: "#acme-shared" });
    const msgs = await db.message.findMany({ where: { direction: "inbound" }, orderBy: { sentAt: "asc" } });
    expect(msgs.map((m) => m.text)).toEqual(["morning all", "payout for merchant 12 still pending"]);
    expect(s.slack.to("C0ACME")[0]).toMatchObject({ threadTs: ts, text: expect.stringContaining("we got your message") });
    expect(s.slack.to("C0TEAM")[0]!.text).toContain("New issue from Acme · Tobi (Acme)");
    const contact = await db.contact.findFirstOrThrow({ where: { externalRef: "U_TOBI" } });
    expect(contact.source).toBe("slack");

    // A thread reply joins the issue.
    await s.event({ channel: "C0ACME", user: "U_TOBI", text: "it's for 2 payouts actually", ts: nextTs(), thread_ts: ts }).expect(200);
    expect(await db.message.count({ where: { issueId: issue.id, direction: "inbound" } })).toBe(2);

    // A draft card in the team channel; a stranger can't approve; Sam (same email) can.
    const draft = (await s.owner.agent.post(`/api/issues/${issue.id}/drafts`).send({ body: "Hi Tobi, both payouts are queued for today." }).expect(201)).body.draft;
    await alertDraft(s.deps, draft.id);
    const card = s.slack.to("C0TEAM").at(-1)!;
    expect(card.text).toContain("Draft reply for Acme");
    expect(card.buttons!.flat().map((b) => ("callbackData" in b ? b.callbackData : b.url))).toEqual([`fx:a:${draft.id}`, `fx:e:${draft.id}`, `fx:d:${draft.id}`, `https://app.test.local/issues/${issue.id}`]);

    const press = (user: string, value: string) => s.interact({ type: "block_actions", trigger_id: "trig1", user: { id: user }, channel: { id: "C0TEAM" }, actions: [{ value }] }).expect(200);
    await press("U_TOBI", `fx:a:${draft.id}`);
    expect(s.slack.ephemeral.at(-1)!.text).toContain("Only Chattaloop members");

    // Edit from Slack: a dialog opens; saving changes the draft.
    await press("U_SAM", `fx:e:${draft.id}`);
    expect(s.slack.views.at(-1)!.view).toMatchObject({ callback_id: "fx_edit", private_metadata: draft.id });
    await s.interact({ type: "view_submission", user: { id: "U_SAM" }, view: { callback_id: "fx_edit", private_metadata: draft.id, state: { values: { body: { text: { value: "Hi Tobi, both payouts land today." } } } } } });
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).body).toBe("Hi Tobi, both payouts land today.");

    await press("U_SAM", `fx:a:${draft.id}`);
    expect(s.slack.to("C0ACME").at(-1)).toMatchObject({ text: "Hi Tobi, both payouts land today.", threadTs: ts });
    expect(await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).toMatchObject({ status: "sent", approvedByUserId: s.owner.userId });
    expect(s.slack.updates.at(-1)).toMatchObject({ channel: "C0TEAM", ts: card.ts, text: expect.stringContaining("Sent by Sam.") });
  });

  it("a member whose role can't reply is refused in Slack", async () => {
    const s = await slackSetup();
    await s.owner.agent.put(`/api/connections/slack/${s.slackId}/channels/C0TEAM`).send({ audience: "internal" }).expect(200);
    await s.event({ channel: "D_TOBI", channel_type: "im", user: "U_TOBI", text: "my order 1234 is late", ts: nextTs() }).expect(200);
    const issue = await db.issue.findFirstOrThrow();
    const draft = (await s.owner.agent.post(`/api/issues/${issue.id}/drafts`).send({ body: "On its way." }).expect(201)).body.draft;
    await db.membership.updateMany({ data: { role: "viewer" } });
    await s.interact({ type: "block_actions", user: { id: "U_SAM" }, channel: { id: "C0TEAM" }, actions: [{ value: `fx:a:${draft.id}` }] }).expect(200);
    expect(s.slack.ephemeral.at(-1)!.text).toContain("A viewer can't send");
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe("draft");
  });
});

describe("helpdesks", () => {
  async function zendesk() {
    const helpdesk = new FakeHelpdesk();
    const app = makeApp({ helpdesk });
    const deps = makeDeps({ helpdesk });
    const owner = await signup(app, "hd");
    await owner.agent.post("/api/connections/helpdesks").send({ kind: "zendesk", domain: "acme", email: "agent@acme.test" }).expect(400);
    const conn = (await owner.agent.post("/api/connections/helpdesks").send({ kind: "zendesk", domain: "https://acme.zendesk.com", email: "agent@acme.test", apiToken: "zd-token-123456" }).expect(201)).body;
    expect(conn.webhookUrl).toBe(`https://api.test.local/api/webhooks/helpdesk/${conn.helpdesk.id}`);
    expect(conn.webhookSecret).toMatch(/^flhd_/);
    expect(conn.setup.payload).toContain("{{ticket.id}}");
    const hook = (body: unknown, secret = conn.webhookSecret as string) => request(app).post(`/api/webhooks/helpdesk/${conn.helpdesk.id}`).set("authorization", `Bearer ${secret}`).send(body as object);
    return { app, deps, helpdesk, owner, conn, hook };
  }

  it("a Zendesk ticket becomes an issue; the team's replies there count as replies", async () => {
    const z = await zendesk();
    const base = Date.now();
    const at = (min: number) => new Date(base - (60 - min) * 60_000);
    z.helpdesk.tickets.set("zendesk:501", {
      id: "501",
      subject: "Payout stuck",
      requester: { id: "9001", name: "Ada", email: "ada@example.test" },
      messages: [{ id: "c1", text: "Payout 12 has been pending since Monday", fromCustomer: true, createdAt: at(0) }],
      url: null,
    });
    await z.hook({ ticket_id: "501" }, "wrong-secret").expect(401);
    expect((await z.hook({ ticket_id: "501" }).expect(200)).body.stored).toBe(1);
    await z.hook({ ticket_id: "501" }).expect(200); // same again: nothing new
    const issue = await db.issue.findFirstOrThrow({ include: { conversation: true } });
    expect(issue.conversation).toMatchObject({ source: "zendesk", externalChatId: "501", title: "Zendesk #501: Payout stuck" });
    const first = await db.message.findFirstOrThrow({ where: { issueId: issue.id } });
    expect(first.text).toBe("Payout stuck\n\nPayout 12 has been pending since Monday");
    expect(z.helpdesk.notes).toHaveLength(0); // no acknowledgement in a helpdesk

    z.helpdesk.tickets.get("zendesk:501")!.messages.push({ id: "c2", text: "Looking into it", fromCustomer: false, createdAt: at(5) });
    await z.hook({ ticket_id: "501" }).expect(200);
    const after = await db.issue.findUniqueOrThrow({ where: { id: issue.id } });
    expect(after.firstReplyAt?.getTime()).toBe(at(5).getTime());
    expect(await db.message.count({ where: { issueId: issue.id, direction: "outbound" } })).toBe(1);
  });

  it("findings and the suggested reply go to the ticket as a private note", async () => {
    const z = await zendesk();
    z.helpdesk.tickets.set("zendesk:77", { id: "77", subject: null, requester: { id: "1", name: "Ada", email: null }, messages: [{ id: "c1", text: "Card charged twice", fromCustomer: true, createdAt: new Date() }], url: null });
    await z.hook({ ticket_id: "77" }).expect(200);
    const issue = await db.issue.findFirstOrThrow();
    const draft = (await z.owner.agent.post(`/api/issues/${issue.id}/drafts`).send({ body: "Hi Ada, the second charge is refunded." }).expect(201)).body.draft;
    await alertDraft(z.deps, draft.id);
    expect(z.helpdesk.notes).toHaveLength(1);
    expect(z.helpdesk.notes[0]).toMatchObject({ kind: "zendesk", ticketId: "77" });
    expect(z.helpdesk.notes[0]!.body).toContain("Suggested reply");
    expect(z.helpdesk.notes[0]!.body).toContain("Hi Ada, the second charge is refunded.");
    expect(z.helpdesk.notes[0]!.body).toContain(`https://app.test.local/issues/${issue.id}`);
    const row = await db.draftReply.findUniqueOrThrow({ where: { id: draft.id } });
    expect(row).toMatchObject({ status: "sent", approvedByUserId: null });
    expect((await db.issue.findUniqueOrThrow({ where: { id: issue.id } })).firstReplyAt).toBeNull();

    // Auto notes off: the draft waits for a person, and the issue page says it's note-only.
    await z.owner.agent.patch(`/api/connections/helpdesks/${z.conn.helpdesk.id}`).send({ autoNote: false }).expect(200);
    const second = (await z.owner.agent.post(`/api/issues/${issue.id}/drafts`).send({ body: "Another reply" }).expect(201)).body.draft;
    await alertDraft(z.deps, second.id);
    expect(z.helpdesk.notes).toHaveLength(1);
    expect((await z.owner.agent.get(`/api/issues/${issue.id}`).expect(200)).body.conversation.noteOnly).toBe(true);
  });

  it("checks Intercom deliveries with the app's client secret", async () => {
    const helpdesk = new FakeHelpdesk();
    const app = makeApp({ helpdesk });
    const owner = await signup(app, "ic");
    const conn = (await owner.agent.post("/api/connections/helpdesks").send({ kind: "intercom", apiToken: "ic-token-123456", clientSecret: "ic-client-secret" }).expect(201)).body;
    expect(conn.webhookSecret).toBeNull();
    helpdesk.tickets.set("intercom:c55", { id: "c55", subject: null, requester: { id: "u1", name: "Kemi", email: null }, messages: [{ id: "s1", text: "Login fails with error 500", fromCustomer: true, createdAt: new Date() }], url: null });
    const body = JSON.stringify({ topic: "conversation.user.created", data: { item: { type: "conversation", id: "c55" } } });
    const sig = (secret: string) => `sha1=${createHmac("sha1", secret).update(body).digest("hex")}`;
    const url = `/api/webhooks/helpdesk/${conn.helpdesk.id}`;
    await request(app).post(url).set("content-type", "application/json").set("x-hub-signature", sig("other")).send(body).expect(401);
    const ok = await request(app).post(url).set("content-type", "application/json").set("x-hub-signature", sig("ic-client-secret")).send(body).expect(200);
    expect(ok.body.stored).toBe(1);
    expect((await db.conversation.findFirstOrThrow()).source).toBe("intercom");
  });
});

describe("issue trackers", () => {
  it("creates one Linear ticket per issue with the findings, and comments on it later", async () => {
    const trackers = new FakeTrackers();
    const helpdesk = new FakeHelpdesk();
    const app = makeApp({ trackers, helpdesk });
    const deps = makeDeps({ trackers, helpdesk });
    const owner = await signup(app, "lin");
    await owner.agent.post("/api/connections/trackers").send({ kind: "linear", apiKey: "bad-key-123", teamId: "team1" }).expect(400);
    await owner.agent.post("/api/connections/trackers").send({ kind: "linear", apiKey: "lin_api_123456" }).expect(400);
    const t = (await owner.agent.post("/api/connections/trackers").send({ kind: "linear", apiKey: "lin_api_123456", teamId: "team1" }).expect(201)).body.tracker;
    expect(t.settings).toMatchObject({ teamId: "team1", target: "Engineering (ENG)" });

    const conn = (await owner.agent.post("/api/connections/helpdesks").send({ kind: "freshdesk", domain: "acme.freshdesk.com", apiKey: "fd-key-123456" }).expect(201)).body;
    helpdesk.tickets.set("freshdesk:9", { id: "9", subject: "Export broken", requester: null, messages: [{ id: "t9", text: "CSV export returns an empty file", fromCustomer: true, createdAt: new Date() }], url: null });
    await request(app).post(`/api/webhooks/helpdesk/${conn.helpdesk.id}`).set("x-fixloop-secret", conn.webhookSecret).send({ ticket_id: 9 }).expect(200);
    const issue = await db.issue.findFirstOrThrow();

    const made = (await owner.agent.post(`/api/issues/${issue.id}/ticket`).send({ kind: "linear" }).expect(201)).body.ticket;
    expect(made).toMatchObject({ kind: "linear", ref: "ENG-1", url: "https://linear.app/demo/issue/ENG-1" });
    expect(trackers.tickets[0]!.body).toContain("CSV export returns an empty file");
    expect(trackers.tickets[0]!.body).toContain(`https://app.test.local/issues/${issue.id}`);
    await owner.agent.post(`/api/issues/${issue.id}/ticket`).send({ kind: "linear" }).expect(409);
    await owner.agent.post(`/api/issues/${issue.id}/ticket`).send({ kind: "jira" }).expect(404);
    expect((await owner.agent.get(`/api/issues/${issue.id}`).expect(200)).body.issue.ticket).toMatchObject({ kind: "linear", ref: "ENG-1" });

    expect(await commentOnTicket(deps, issue.id, "The fix is live.")).toBe(true);
    expect(trackers.tickets[0]!.comments).toEqual(["The fix is live."]);
  });

  it("creates GitHub issues through the installed App", async () => {
    const github = new FakeGitHub();
    const helpdesk = new FakeHelpdesk();
    const app = makeApp({ github, helpdesk });
    const owner = await signup(app, "ghi");
    await connectGitHub(app, github, owner);
    const repo = await db.repository.findFirstOrThrow({ where: { fullName: "acme/api" } });
    await owner.agent.post("/api/connections/trackers").send({ kind: "github", repositoryId: repo.id }).expect(201);
    const conn = (await owner.agent.post("/api/connections/helpdesks").send({ kind: "hubspot", apiToken: "hs-token-123456" }).expect(201)).body;
    helpdesk.tickets.set("hubspot:31", { id: "31", subject: "Refund", requester: null, messages: [{ id: "t31", text: "Refund not received", fromCustomer: true, createdAt: new Date() }], url: null });
    await request(app).post(`/api/webhooks/helpdesk/${conn.helpdesk.id}`).set("x-fixloop-secret", conn.webhookSecret).send({ hs_object_id: 31 }).expect(200);
    const issue = await db.issue.findFirstOrThrow();
    const made = (await owner.agent.post(`/api/issues/${issue.id}/ticket`).send({ kind: "github" }).expect(201)).body.ticket;
    expect(made).toMatchObject({ ref: "acme/api#1", url: "https://github.com/acme/api/issues/1" });
    expect(github.issues[0]).toMatchObject({ fullName: "acme/api", title: expect.stringContaining("Refund") });
  });
});
