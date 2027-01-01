import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import type { HelperInput, SetupHelperClient } from "../src/setup/helper.js";
import { sendNudges, type EmailSender } from "../src/setup/nudges.js";
import { FakeGitHub, FakeShop, FakeTelegram } from "./fakes.js";
import { connectGitHub, connectShop, db, makeApp, makeDeps, resetDb, signup } from "./helpers.js";

beforeEach(resetDb);

describe("demo data", () => {
  it("fills two sample conversations with suggested answers; approving sends nothing; removing deletes them", async () => {
    const telegram = new FakeTelegram();
    const app = makeApp({ telegram });
    const user = await signup(app, "demo");
    const r0 = await user.agent.post("/api/workspace/demo").send({}).expect(201);
    const { issues } = r0.body;
    expect(issues).toHaveLength(2);
    // Twice is still two.
    expect((await user.agent.post("/api/workspace/demo").send({}).expect(201)).body.issues).toEqual(issues);
    const drafts = await db.draftReply.findMany({ where: { workspaceId: user.workspaceId }, orderBy: { createdAt: "asc" } });
    expect(drafts.map((d) => d.origin).sort()).toEqual(["investigation", "quick"]);

    await user.agent.post(`/api/drafts/${drafts[0]!.id}/approve`).send({}).expect(200);
    expect((await db.draftReply.findUniqueOrThrow({ where: { id: drafts[0]!.id } })).status).toBe("sent");
    expect(telegram.sent).toHaveLength(0);

    expect((await user.agent.delete("/api/workspace/demo").expect(200)).body.removed).toBe(2);
    expect(await db.issue.count({ where: { workspaceId: user.workspaceId } })).toBe(0);
  });
});

describe("setup helper chat", () => {
  it("answers from the guide and the step states only", async () => {
    const seen: HelperInput[] = [];
    const setupHelper: SetupHelperClient = {
      answer: async (input) => {
        seen.push(input);
        return { ok: true, text: "Pick where customers message you first." };
      },
    };
    const app = makeApp({ setupHelper });
    const user = await signup(app, "helper");
    const res = await user.agent
      .post("/api/workspace/setup/helper")
      .send({ question: "What do I do first?", history: [{ role: "assistant", text: "Hi" }, { role: "user", text: "hello" }, { role: "assistant", text: "Hi there" }] })
      .expect(200);
    expect(res.body.answer).toMatch(/customers message you/);
    expect(seen[0]!.steps.map((s) => s.key)).toContain("telegram");
    expect(Object.keys(seen[0]!.steps[0]!).sort()).toEqual(["detail", "key", "level", "state", "why"]);
    // The leading assistant turn is dropped so the history starts with a question.
    expect(seen[0]!.history.map((h) => h.role)).toEqual(["user", "assistant"]);

    const off = makeApp({});
    const u2 = await signup(off, "nohelper");
    expect((await u2.agent.post("/api/workspace/setup/helper").send({ question: "hi" }).expect(409)).body.error.code).toBe("helper_unavailable");
  });
});

describe("setup funnel", () => {
  it("records first starts and finishes from the setup status; only staff see the report", async () => {
    const config = { ...loadConfig(), STAFF_EMAILS: ["nobody@example.test"] };
    const app = makeApp({ config });
    const user = await signup(app, "funnel");
    await user.agent.get("/api/workspace/setup").expect(200);
    await user.agent.get("/api/workspace/setup").expect(200);
    const events = await db.setupEvent.findMany({ where: { workspaceId: user.workspaceId } });
    expect(events.map((e) => `${e.step}:${e.kind}`)).toEqual(["telegram:started"]);

    await user.agent.get("/api/internal/funnel").expect(403);
    expect((await user.agent.get("/api/me").expect(200)).body.staff).toBe(false);
    const staff = await signup(app, "staff2");
    // Sign the staff user in on an app that lists them.
    const listed = makeApp({ config: { ...config, STAFF_EMAILS: [staff.email.toLowerCase()] } });
    const agent = (await import("supertest")).default.agent(listed);
    await agent.post("/api/auth/login").send({ email: staff.email, password: "correct horse battery" }).expect(200);
    const report = (await agent.get("/api/internal/funnel").expect(200)).body;
    expect(report.signups).toBeGreaterThanOrEqual(2);
    expect(report.steps.find((s: { step: string }) => s.step === "telegram")).toMatchObject({ started: expect.any(Number) });
    expect(report.targets).toMatchObject({ firstDraftRate: 0.7 });
    expect(JSON.stringify(report)).not.toContain("@");
  });
});

describe("setup nudges", () => {
  it("sends at most two, each linking to the open step, and none once live or finished", async () => {
    const app = makeApp({});
    const user = await signup(app, "nudge");
    const sent: Array<{ to: string; subject: string; text: string }> = [];
    const email: EmailSender = { send: async (m) => void sent.push(m) };
    const deps = makeDeps({ email });
    const created = new Date();
    const at = (days: number) => new Date(created.getTime() + days * 24 * 3600_000 + 60_000);

    expect(await sendNudges(deps, at(0.5))).toBe(0);
    expect(await sendNudges(deps, at(1))).toBe(1);
    expect(sent[0]).toMatchObject({ to: user.email });
    expect(sent[0]!.text).toContain("/setup?step=telegram");
    expect(sent[0]!.text).toContain("reminder 1 of 2");
    expect(await sendNudges(deps, at(2))).toBe(0);
    expect(await sendNudges(deps, at(4.1))).toBe(1);
    expect(await sendNudges(deps, at(9))).toBe(0);
    expect(sent).toHaveLength(2);
    expect(await sendNudges(makeDeps({}), at(9))).toBe(0);
  });

  it("a shop that is live is finished: no reminder about GitHub, until GitHub is connected", async () => {
    const shop = new FakeShop();
    const github = new FakeGitHub();
    const app = makeApp({ shopTransport: shop, github });
    const user = await signup(app, "shopdone");
    const setup = async () => (await user.agent.get("/api/workspace/setup").expect(200)).body;
    expect(await setup()).toMatchObject({ shop: false, live: false, complete: false });
    await connectShop(app, user, shop);
    // Connected, but nothing in Knowledge and no message yet.
    expect(await setup()).toMatchObject({ shop: true, live: false, complete: false });
    await db.knowledgeArticle.create({ data: { workspaceId: user.workspaceId, title: "Returns", body: "30 days" } });
    const { chatKey } = await db.shopConnection.findFirstOrThrow({ where: { workspaceId: user.workspaceId } });
    await request(app)
      .post(`/api/chat/${chatKey}/messages`)
      .set("origin", "https://shop.example.com")
      .set("x-chattaloop-visitor", "v".repeat(43))
      .send({ id: "11111111-1111-4111-8111-111111111111", text: "Do you ship to Kenya?" })
      .expect((r) => expect(r.status).toBeLessThan(300));
    expect(await setup()).toMatchObject({ shop: true, live: true, complete: true });
    const link = (await user.agent.post("/api/workspace/progress-link").send({})).body.url as string;
    const shared = (await request(app).get(`/api/progress/${link.split("/").pop()}`).expect(200)).body;
    expect(shared.steps.map((s: { key: string }) => s.key)).toEqual(["telegram", "knowledge", "try_it"]);
    const sent: unknown[] = [];
    const deps = makeDeps({ email: { send: async (m) => void sent.push(m) } });
    await db.workspace.update({ where: { id: user.workspaceId }, data: { nudgesSent: 1, lastNudgeAt: new Date() } });
    expect(await sendNudges(deps, new Date(Date.now() + 5 * 24 * 3600_000))).toBe(0);
    expect(sent).toHaveLength(0);
    // They also have an app: setup continues until its steps are done.
    await connectGitHub(app, github, user);
    expect(await setup()).toMatchObject({ shop: true, live: true, complete: false });
  });
});

describe("connection test", () => {
  it("asking again while one runs returns the same test (the CLI and the page can both ask)", async () => {
    const github = new FakeGitHub();
    const app = makeApp({ github });
    const user = await signup(app, "reuse");
    await connectGitHub(app, github, user);
    github.workflows.add("acme/api");
    const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId, fullName: "acme/api" } });
    const first = (await user.agent.post(`/api/github/repositories/${repo.id}/test`).send({}).expect(201)).body.task;
    const again = (await user.agent.post(`/api/github/repositories/${repo.id}/test`).send({}).expect(200)).body.task;
    expect(again.id).toBe(first.id);
  });
});
