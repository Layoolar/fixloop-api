import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CrawlError, crawlSite, isPrivateAddress, normalizeSiteUrl, parseRobots, type CrawlIo } from "../src/knowledge/crawl.js";
import { onTaskCompleted } from "../src/tasks/outcomes.js";
import { writeQuickAnswer, type QuickAnswerClient, type QuickAnswerInput } from "../src/replies/quick.js";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { connectGitHub, db, makeApp, makeDeps, resetDb, signup } from "./helpers.js";
import { FakeGitHub, FakeSlack, VALID_SLACK_TOKEN } from "./fakes.js";

beforeEach(resetDb);

// ---------- A fake website ----------

type Site = Record<string, { status?: number; type?: string; body?: string; location?: string }>;
function fakeIo(site: Site, addresses: Record<string, string[]> = {}): CrawlIo & { fetched: string[] } {
  const fetched: string[] = [];
  return {
    fetched,
    resolve: async (host) => addresses[host] ?? ["93.184.216.34"],
    fetch: (async (input: URL | string) => {
      const url = String(input);
      fetched.push(url);
      const page = site[url];
      if (!page) return new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
      const headers: Record<string, string> = { "content-type": page.type ?? "text/html; charset=utf-8" };
      if (page.location) headers.location = page.location;
      return new Response(page.body ?? "", { status: page.status ?? 200, headers });
    }) as typeof fetch,
  };
}
const html = (title: string, text: string, links: string[] = []) =>
  `<html><head><title>${title}</title><script>var secret = 1</script></head><body><nav>Menu Home About</nav><main><h1>${title}</h1><p>${text}</p>${links.map((l) => `<a href="${l}">link</a>`).join("")}</main><footer>© Acme</footer></body></html>`;
const LONG = "Refunds are possible within 30 days of purchase. Contact support with your order number and we will process it within five working days.";

describe("website reading", () => {
  it("reads same-site pages, skips other sites, respects robots.txt and drops scripts and menus", async () => {
    const io = fakeIo({
      "https://acme.test.example/robots.txt": { type: "text/plain", body: "User-agent: *\nDisallow: /private\n" },
      "https://acme.test.example/": { body: html("Acme help", LONG, ["/refunds", "/private/notes", "https://other.example/x", "/logo.png", "mailto:a@b.c"]) },
      "https://acme.test.example/refunds": { body: html("Refunds", LONG, ["https://www.acme.test.example/shipping"]) },
      "https://www.acme.test.example/shipping": { body: html("Shipping", LONG) },
      "https://acme.test.example/private/notes": { body: html("Secret", LONG) },
    });
    const pages = await crawlSite(io, "acme.test.example");
    expect(pages.map((p) => p.title).sort()).toEqual(["Acme help", "Refunds", "Shipping"]);
    expect(io.fetched.some((u) => u.includes("other.example") || u.includes("/private") || u.endsWith(".png"))).toBe(false);
    expect(pages[0]!.text).toContain("Refunds are possible");
    expect(pages[0]!.text).not.toMatch(/secret|Menu Home|© Acme/);
  });

  it("never reads private addresses, even through a redirect", async () => {
    expect(["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "::1", "fd00::1", "::ffff:10.0.0.1"].every(isPrivateAddress)).toBe(true);
    expect(isPrivateAddress("93.184.216.34")).toBe(false);
    expect(() => normalizeSiteUrl("http://localhost:3000")).toThrow(CrawlError);
    expect(() => normalizeSiteUrl("ftp://acme.test.example")).toThrow(CrawlError);
    expect(() => normalizeSiteUrl("https://user:pw@acme.test.example")).toThrow(CrawlError);

    const inside = fakeIo({}, { "intranet.example.com": ["10.0.0.5"] });
    await expect(crawlSite(inside, "https://intranet.example.com")).rejects.toMatchObject({ code: "private_address" });
    expect(inside.fetched).toEqual([]);

    const sneaky = fakeIo(
      {
        "https://acme.test.example/": { status: 302, location: "https://metadata.acme.test.example/latest" },
      },
      { "metadata.acme.test.example": ["169.254.169.254"] },
    );
    // A redirect to another host is never followed, so the private address is never reached.
    await expect(crawlSite(sneaky, "https://acme.test.example/")).rejects.toBeInstanceOf(CrawlError);
    expect(sneaky.fetched.some((u) => u.includes("metadata"))).toBe(false);
  });

  it("parses robots.txt groups", () => {
    expect(parseRobots("User-agent: googlebot\nDisallow: /g\n\nUser-agent: *\nDisallow: /a\nDisallow: /b # note\nAllow: /c")).toEqual(["/a", "/b"]);
  });
});

describe("Knowledge import", () => {
  it("imports a website in the background, shows progress, and a re-read replaces the old pages", async () => {
    const site: Site = {
      "https://acme.test.example/": { body: html("Acme help", LONG, ["/refunds"]) },
      "https://acme.test.example/refunds": { body: html("Refunds", LONG) },
    };
    const deps = makeDeps({ crawlIo: fakeIo(site) });
    const app = makeApp(deps);
    const owner = await signup(app, "site");
    await owner.agent.post("/api/knowledge/site").send({ url: "http://localhost" }).expect(400);
    const started = await owner.agent.post("/api/knowledge/site").send({ url: "acme.test.example" }).expect(202);
    expect(started.body.site).toMatchObject({ url: "https://acme.test.example/", status: "crawling" });
    await deps.queue.idle();
    expect((await owner.agent.get("/api/knowledge/site").expect(200)).body.site).toMatchObject({ status: "done", pages: 2, error: null });
    const arts = (await owner.agent.get("/api/knowledge/articles").expect(200)).body.articles;
    expect(arts.map((a: { source: string }) => a.source)).toEqual(["website", "website"]);

    // Someone's own article stays; the website pages are replaced.
    await owner.agent.post("/api/knowledge/faqs").send({ question: "Do you ship abroad?", answer: "Yes, to 20 countries." }).expect(201);
    delete site["https://acme.test.example/refunds"];
    await owner.agent.post("/api/knowledge/site").send({ url: "https://acme.test.example/" }).expect(202);
    await deps.queue.idle();
    const after = (await owner.agent.get("/api/knowledge/articles").expect(200)).body.articles;
    expect(after.map((a: { source: string }) => a.source).sort()).toEqual(["faq", "website"]);

    const setup = (await owner.agent.get("/api/workspace/setup").expect(200)).body;
    expect(setup.steps.find((s: { key: string }) => s.key === "knowledge")).toMatchObject({ state: "done", level: 1 });
  });

  it("a site that can't be read shows a plain problem", async () => {
    const deps = makeDeps({ crawlIo: fakeIo({}) });
    const app = makeApp(deps);
    const owner = await signup(app, "site-fail");
    await owner.agent.post("/api/knowledge/site").send({ url: "empty.test.example" }).expect(202);
    await deps.queue.idle();
    const setup = (await owner.agent.get("/api/workspace/setup").expect(200)).body;
    expect(setup.steps.find((s: { key: string }) => s.key === "knowledge")).toMatchObject({ state: "action_needed", action: "add_knowledge", why: expect.stringContaining("readable pages") });
  });

  it("imports text files, replaces a file imported again, and refuses other kinds and viewers", async () => {
    const app = makeApp();
    const owner = await signup(app, "files");
    const text = `Returns policy\n\n${LONG}`;
    await owner.agent.post("/api/knowledge/files").query({ name: "policy.txt" }).set("content-type", "text/plain").send(text).expect(201);
    await owner.agent.post("/api/knowledge/files").query({ name: "policy.txt" }).set("content-type", "text/plain").send(`${text}\nUpdated.`).expect(201);
    const arts = await db.knowledgeArticle.findMany({ where: { workspaceId: owner.workspaceId } });
    expect(arts).toHaveLength(1);
    expect(arts[0]).toMatchObject({ title: "policy", source: "file", sourceRef: "policy.txt" });
    expect(arts[0]!.body).toContain("Updated.");

    const bad = await owner.agent.post("/api/knowledge/files").query({ name: "photo.png" }).set("content-type", "image/png").send(Buffer.from([1, 2, 3])).expect(400);
    expect(bad.body.error.code).toBe("unsupported_file");
    const fakePdf = await owner.agent.post("/api/knowledge/files").query({ name: "x.pdf" }).set("content-type", "application/pdf").send(Buffer.from("not a pdf")).expect(400);
    expect(fakePdf.body.error.code).toBe("bad_file");

    const invite = await owner.agent.post("/api/workspace/invites").send({ role: "viewer" }).expect(201);
    const token = new URL(invite.body.url).searchParams.get("invite");
    const viewer = request.agent(app);
    await viewer.post("/api/auth/signup").send({ email: `viewer-${Date.now()}@example.test`, password: "correct horse battery", inviteToken: token }).expect(201);
    await viewer.post("/api/knowledge/files").query({ name: "a.txt" }).set("content-type", "text/plain").send(text).expect(403);
  });
});

// ---------- Quick answers ----------

class FakeQuick implements QuickAnswerClient {
  inputs: QuickAnswerInput[] = [];
  next: Record<string, unknown> = { reply: "You can get a refund within 30 days.", answered_from_knowledge: true, needs_account_data: false, team_note: "Used the Refunds article." };
  async answer(input: QuickAnswerInput) {
    this.inputs.push(input);
    return { ok: true as const, output: this.next };
  }
}

const triaged = (needs: boolean) =>
  ({
    status: "ok",
    result: { category: "question", severity: "low", summary: "Refund question", needs_investigation: needs, needs_code_change: false, suggested_repo_id: null, confidence: 0.9, reasoning_summary: "r", suggested_next_step: "n", affected_area: "", reproducibility: "not_applicable" },
  }) as const;

/** A repo to hang investigation tasks on. */
async function repoFor(app: ReturnType<typeof makeApp>, github: FakeGitHub, user: { workspaceId: string; userId: string }) {
  await connectGitHub(app, github, user, 900 + chat);
  return db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId } });
}
const taskData = (repositoryId: string) => ({ repositoryId, mode: "investigate" as const, baseBranch: "main" });

let chat = 500;
async function customerIssue(workspaceId: string, text: string) {
  chat += 1;
  const integ = await db.telegramIntegration.create({ data: { workspaceId, botId: String(chat), botUsername: "b", botTokenEnc: "x", webhookSecretHash: `y${chat}` } });
  const conv = await db.conversation.create({ data: { workspaceId, integrationId: integ.id, externalChatId: String(chat), endUserName: "Ada", endUserRef: "42" } });
  const issue = await db.issue.create({ data: { workspaceId, conversationId: conv.id, summary: "Refund question" } });
  await db.message.create({
    data: { workspaceId, conversationId: conv.id, issueId: issue.id, senderRef: "42", senderName: "Ada", direction: "inbound", text, sentAt: new Date(), idempotencyKey: `q-${chat}`, externalMessageId: "1" },
  });
  return issue;
}

describe("quick answers from Knowledge", () => {
  it("drafts from this workspace's Knowledge only, and never sends", async () => {
    const quick = new FakeQuick();
    const deps = makeDeps({ quickAnswers: quick });
    const app = makeApp(deps);
    const a = await signup(app, "qa-a");
    const b = await signup(app, "qa-b");
    await db.knowledgeArticle.create({ data: { workspaceId: a.workspaceId, title: "Refunds", body: "Refund within 30 days of purchase." } });
    await db.knowledgeArticle.create({ data: { workspaceId: b.workspaceId, title: "Refunds at B", body: "B refund secret policy: refund within 90 days." } });
    const issue = await customerIssue(a.workspaceId, "How do I get a refund?");

    const draftId = await writeQuickAnswer(deps, issue.id, triaged(false));
    expect(draftId).toBeTruthy();
    expect(quick.inputs).toHaveLength(1);
    expect(quick.inputs[0]!.articles.map((x) => x.title)).toEqual(["Refunds"]);
    expect(JSON.stringify(quick.inputs[0])).not.toContain("secret policy");
    const draft = await db.draftReply.findUniqueOrThrow({ where: { id: draftId! } });
    expect(draft).toMatchObject({ status: "draft", origin: "quick", body: "You can get a refund within 30 days.", teamNote: "Used the Refunds article." });
    expect(await db.message.count({ where: { issueId: issue.id, direction: "outbound" } })).toBe(0);
    expect((await db.issue.findUniqueOrThrow({ where: { id: issue.id } })).status).toBe("awaiting_approval");

    // The same message isn't answered twice.
    expect(await writeQuickAnswer(deps, issue.id, triaged(false))).toBeNull();
    const view = (await a.agent.get(`/api/issues/${issue.id}`).expect(200)).body;
    expect(JSON.stringify(view)).toContain('"origin":"quick"');
  });

  it("says when account data is needed, and stays out of the way of an investigation", async () => {
    const quick = new FakeQuick();
    quick.next = { reply: "Thanks, we're checking your order now.", answered_from_knowledge: false, needs_account_data: true, team_note: "" };
    const github = new FakeGitHub();
    const deps = makeDeps({ quickAnswers: quick, github });
    const app = makeApp(deps);
    const a = await signup(app, "qa-acct");
    const issue = await customerIssue(a.workspaceId, "Where is my order 1234?");
    const id = await writeQuickAnswer(deps, issue.id, triaged(true));
    const draft = await db.draftReply.findUniqueOrThrow({ where: { id: id! } });
    expect(draft.teamNote).toMatch(/Needs account data/);

    // A running investigation: no quick answer.
    const other = await customerIssue(a.workspaceId, "My payment failed");
    const repo = await repoFor(app, github, a);
    await db.task.create({ data: { workspaceId: a.workspaceId, issueId: other.id, type: "investigate", state: "running", idempotencyKey: `inv-${other.id}`, instructions: {}, ...taskData(repo.id) } });
    expect(await writeQuickAnswer(deps, other.id, triaged(true))).toBeNull();

    // Without a model key there are no quick answers.
    expect(await writeQuickAnswer(makeDeps(), issue.id, triaged(false))).toBeNull();
  });

  it("an investigation's draft replaces an untouched quick answer, not an edited one", async () => {
    const quick = new FakeQuick();
    const github = new FakeGitHub();
    const deps = makeDeps({ quickAnswers: quick, github });
    const app = makeApp(deps);
    const a = await signup(app, "qa-inv");
    const repo = await repoFor(app, github, a);
    const issue = await customerIssue(a.workspaceId, "How do I get a refund?");
    const quickId = (await writeQuickAnswer(deps, issue.id, triaged(false)))!;
    const task = await db.task.create({ data: { workspaceId: a.workspaceId, issueId: issue.id, type: "investigate", state: "completed", idempotencyKey: `inv2-${issue.id}`, instructions: {}, result: { draft_reply: "Your refund was sent on Monday." }, ...taskData(repo.id) } });
    await onTaskCompleted(db, task.id);
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: quickId } })).status).toBe("discarded");
    const inv = await db.draftReply.findFirstOrThrow({ where: { issueId: issue.id, status: "draft" } });
    expect(inv).toMatchObject({ origin: "investigation", body: "Your refund was sent on Monday." });
  });
});

// ---------- One-click Slack ----------

describe("Add to Slack", () => {
  const SLACK_ENV = { SLACK_CLIENT_ID: "111.222", SLACK_CLIENT_SECRET: "slack-client-secret-test", SLACK_SIGNING_SECRET: "shared-signing-secret-0123456789" };
  afterEach(() => {
    for (const k of Object.keys(SLACK_ENV)) process.env[k] = "";
  });

  it("is offered only when the server has the app", async () => {
    const app = makeApp();
    const owner = await signup(app, "slack-off");
    expect((await owner.agent.get("/api/connections").expect(200)).body.slackOneClick).toBe(false);
    await owner.agent.post("/api/connections/slack/install").send({}).expect(409);
  });

  it("installs with one click, and Slack events are checked with the server's secret", async () => {
    Object.assign(process.env, SLACK_ENV);
    const slack = new FakeSlack();
    const app = makeApp({ slack });
    const owner = await signup(app, "slack-one");
    expect((await owner.agent.get("/api/connections").expect(200)).body.slackOneClick).toBe(true);
    const { url } = (await owner.agent.post("/api/connections/slack/install").send({}).expect(200)).body;
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://slack.com/oauth/v2/authorize");
    expect(u.searchParams.get("client_id")).toBe("111.222");
    expect(u.searchParams.get("redirect_uri")).toBe("https://api.test.local/api/connections/slack/callback");
    const state = u.searchParams.get("state")!;

    const forged = await request(app).get("/api/connections/slack/callback").query({ code: "good-code", state: "forged.state" }).expect(302);
    expect(forged.headers.location).toContain("slack=error");
    const bad = await request(app).get("/api/connections/slack/callback").query({ code: "bad-code", state }).expect(302);
    expect(bad.headers.location).toContain("slack=error");
    const ok = await request(app).get("/api/connections/slack/callback").query({ code: "good-code", state }).expect(302);
    expect(ok.headers.location).toBe("https://app.test.local/setup?slack=connected");

    const row = await db.slackIntegration.findFirstOrThrow({ where: { workspaceId: owner.workspaceId } });
    expect(row).toMatchObject({ teamId: "T_ONECLICK", shared: true, status: "active" });
    expect(row.botTokenEnc).not.toContain(VALID_SLACK_TOKEN);

    const body = JSON.stringify({ type: "event_callback", team_id: "T_ONECLICK", event_id: "Ev1", event: { type: "app_mention", channel: "C1", ts: "1.1" } });
    const sign = (secret: string) => {
      const ts = String(Math.floor(Date.now() / 1000));
      return { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hmacSha256Hex(secret, `v0:${ts}:${body}`)}` };
    };
    await request(app).post("/api/webhooks/slack").set(sign("someone-elses-secret-000")).set("content-type", "application/json").send(body).expect(401);
    await request(app).post("/api/webhooks/slack").set(sign(SLACK_ENV.SLACK_SIGNING_SECRET)).set("content-type", "application/json").send(body).expect(200);
  });
});
