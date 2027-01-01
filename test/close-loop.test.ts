import request from "supertest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../src/lib/crypto.js";
import { findDuplicate, joinIfDuplicate, severityFor } from "../src/issues/duplicates.js";
import { buildTaskPayload } from "../src/tasks/runner.js";
import { autoInvestigate } from "../src/tasks/investigate.js";
import { alertLateReplies, sendWeeklySummaries } from "../src/workspace/metrics.js";
import { FakeGitHub, FakeTelegram, VALID_BOT_TOKEN } from "./fakes.js";
import { connectGitHub, db, makeApp, makeDeps, resetDb, signup } from "./helpers.js";
import { TestOidcIssuer } from "./oidc.js";

let issuer: TestOidcIssuer;
beforeAll(async () => {
  issuer = await TestOidcIssuer.create();
});
beforeEach(resetDb);

const TEAM = -100900;
let updateId = 300_000;
let seq = 0;

/** An own bot with a linked team group, GitHub connected, and helpers to make issues. */
async function setup() {
  const telegram = new FakeTelegram();
  const github = new FakeGitHub();
  const app = makeApp({ telegram, github, oidc: issuer.verifier() });
  const deps = makeDeps({ telegram, github });
  const user = await signup(app, "loop");
  const tg = await user.agent.post("/api/integrations/telegram").send({ botToken: VALID_BOT_TOKEN }).expect(201);
  const integrationId = tg.body.telegram.id as string;
  const secret = telegram.webhooks.get(VALID_BOT_TOKEN)!.secretToken;
  const link = await user.agent.post(`/api/integrations/telegram/${integrationId}/group-links`).send({ audience: "internal" }).expect(201);
  updateId += 1;
  await request(app)
    .post(`/api/webhooks/telegram/${integrationId}`)
    .set("x-telegram-bot-api-secret-token", secret)
    .send({
      update_id: updateId,
      message: { message_id: updateId, date: Math.floor(Date.now() / 1000), chat: { id: TEAM, type: "supergroup", title: "Team" }, from: { id: 7001, is_bot: false, first_name: "Sam" }, text: link.body.command },
    })
    .expect(200);
  await connectGitHub(app, github, user, 111, [{ id: 501, fullName: "acme/api" }]);
  github.workflows.add("acme/api");
  const repo = await db.repository.findFirstOrThrow({ where: { workspaceId: user.workspaceId } });
  await user.agent.patch(`/api/github/repositories/${repo.id}`).send({ isInvestigationHome: true }).expect(200);
  telegram.sent.length = 0;

  async function issue(opts: { text: string; summary?: string; category?: string; severity?: string; client?: string | null; createdAt?: Date; chat?: string }) {
    seq += 1;
    let clientId: string | null = null;
    if (opts.client) {
      const c = (await db.client.findFirst({ where: { workspaceId: user.workspaceId, name: opts.client } })) ?? (await db.client.create({ data: { workspaceId: user.workspaceId, name: opts.client } }));
      clientId = c.id;
    }
    const conv = await db.conversation.create({
      data: { workspaceId: user.workspaceId, integrationId, externalChatId: opts.chat ?? `-200${seq}`, chatType: "group", title: opts.client ?? `Chat ${seq}`, clientId },
    });
    const created = await db.issue.create({
      data: {
        workspaceId: user.workspaceId,
        conversationId: conv.id,
        summary: opts.summary ?? opts.text,
        category: opts.category ?? "bug",
        severity: opts.severity ?? "low",
        createdAt: opts.createdAt,
      },
    });
    await db.message.create({
      data: { workspaceId: user.workspaceId, conversationId: conv.id, issueId: created.id, direction: "inbound", text: opts.text, sentAt: opts.createdAt ?? new Date(), externalMessageId: String(seq), idempotencyKey: `loop-${seq}` },
    });
    return created;
  }

  async function fixTask(issueId: string, prs: Array<{ repository: string; number: number }>) {
    seq += 1;
    const task = await db.task.create({
      data: { workspaceId: user.workspaceId, issueId, repositoryId: repo.id, type: "fix", mode: "fix", state: "completed", instructions: {}, baseBranch: "main", idempotencyKey: `fix-${seq}`, prNumber: prs[0]!.number, prStatus: "open" },
    });
    for (const [i, p] of prs.entries()) {
      await db.taskPullRequest.create({ data: { taskId: task.id, repository: p.repository, number: p.number, url: `https://github.com/${p.repository}/pull/${p.number}`, branch: `fixloop/${seq}`, mergeOrder: i + 1 } });
    }
    await db.issue.update({ where: { id: issueId }, data: { status: "pr_opened" } });
    return task;
  }

  let delivery = 0;
  function webhook(event: string, body: object) {
    delivery += 1;
    const raw = JSON.stringify({ installation: { id: 111 }, ...body });
    return request(app)
      .post("/api/webhooks/github")
      .set("content-type", "application/json")
      .set("x-github-event", event)
      .set("x-github-delivery", `loop-${seq}-${delivery}`)
      .set("x-hub-signature-256", `sha256=${hmacSha256Hex("test-webhook-secret", raw)}`)
      .send(raw)
      .expect(200);
  }
  const merged = (repository: string, number: number, sha: string) =>
    webhook("pull_request", { action: "closed", number, pull_request: { number, merged: true, merge_commit_sha: sha, merged_at: new Date().toISOString() }, repository: { id: 501, full_name: repository } });

  return { app, deps, telegram, github, user, repo, issue, fixTask, webhook, merged };
}

describe("close the loop", () => {
  it("merge signal: the fix is live at merge; every reporter gets an 'it's fixed' draft; sending it resolves the issue", async () => {
    const s = await setup();
    const primary = await s.issue({ text: "Checkout button does nothing on Safari", client: "Acme" });
    const dup = await s.issue({ text: "Safari checkout button not working", client: "Globex" });
    await db.issue.update({ where: { id: dup.id }, data: { duplicateOfId: primary.id } });
    const task = await s.fixTask(primary.id, [{ repository: "acme/api", number: 7 }]);

    await s.merged("acme/api", 7, "abc123");
    const pr = await db.taskPullRequest.findFirstOrThrow({ where: { taskId: task.id } });
    expect(pr).toMatchObject({ status: "merged", mergeSha: "abc123" });
    expect(pr.deployedAt).not.toBeNull();
    const drafts = await db.draftReply.findMany({ where: { kind: "fixed_notice" }, orderBy: { createdAt: "asc" } });
    expect(drafts.map((d) => d.issueId).sort()).toEqual([primary.id, dup.id].sort());
    expect(drafts[0]!.body).toContain("has been fixed");
    expect((await db.issue.findUniqueOrThrow({ where: { id: primary.id } })).fixedAt).not.toBeNull();
    // Team group: one notice, then an Approve card per reporter.
    const team = s.telegram.sent.filter((m) => m.chatId === String(TEAM));
    expect(team[0]!.text).toContain("Fix is live");
    expect(team[0]!.text).toContain("all 2 reporters");
    expect(team.filter((m) => m.text.startsWith(`"It's fixed" message`))).toHaveLength(2);

    // A repeated merge event changes nothing.
    await s.merged("acme/api", 7, "abc123");
    expect(await db.draftReply.count({ where: { kind: "fixed_notice" } })).toBe(2);

    await s.user.agent.post(`/api/drafts/${drafts.find((d) => d.issueId === primary.id)!.id}/approve`).send({}).expect(200);
    const done = await db.issue.findUniqueOrThrow({ where: { id: primary.id } });
    expect(done.status).toBe("resolved");
    expect(done.resolvedAt).not.toBeNull();
    expect(done.firstReplyAt).not.toBeNull();
  });

  it("deployment signal: only a successful deployment to the chosen environment that includes the merge", async () => {
    const s = await setup();
    await s.user.agent.patch("/api/workspace").send({ deploySignal: "deployment", deployEnvironment: "production" }).expect(200);
    const i = await s.issue({ text: "Totals are wrong on invoices" });
    const task = await s.fixTask(i.id, [{ repository: "acme/api", number: 8 }]);
    await s.merged("acme/api", 8, "m1");
    expect(await db.draftReply.count({ where: { kind: "fixed_notice" } })).toBe(0);

    s.github.compares.set("acme/api m1...d1", "behind");
    s.github.compares.set("acme/api m1...d2", "ahead");
    const deploy = (sha: string, environment: string, state = "success") =>
      s.webhook("deployment_status", { action: "created", deployment_status: { state, environment }, deployment: { sha, environment }, repository: { id: 501, full_name: "acme/api" } });
    await deploy("d2", "staging");
    await deploy("d2", "production", "failure");
    await deploy("d1", "production"); // doesn't include the merge yet
    expect(await db.draftReply.count({ where: { kind: "fixed_notice" } })).toBe(0);
    await deploy("d2", "Production");
    expect((await db.taskPullRequest.findFirstOrThrow({ where: { taskId: task.id } })).deployedAt).not.toBeNull();
    expect(await db.draftReply.count({ where: { kind: "fixed_notice", issueId: i.id } })).toBe(1);
  });

  it("without the Contents permission: a deploy of the default branch that started after the merge counts", async () => {
    const s = await setup();
    await s.user.agent.patch("/api/workspace").send({ deploySignal: "deployment" }).expect(200);
    s.github.noCompare.add("acme/api");
    const i = await s.issue({ text: "Search is slow" });
    await s.fixTask(i.id, [{ repository: "acme/api", number: 12 }]);
    await s.merged("acme/api", 12, "m12");
    const deploy = (ref: string, at: Date) =>
      s.webhook("deployment_status", {
        deployment_status: { state: "success", environment: "production" },
        deployment: { sha: "zzz", ref, environment: "production", created_at: at.toISOString() },
        repository: { id: 501, full_name: "acme/api", default_branch: "main" },
      });
    await deploy("main", new Date(Date.now() - 3_600_000)); // started before the merge
    await deploy("hotfix", new Date(Date.now() + 1000)); // another branch
    expect(await db.draftReply.count({ where: { kind: "fixed_notice" } })).toBe(0);
    await deploy("main", new Date(Date.now() + 1000));
    expect(await db.draftReply.count({ where: { kind: "fixed_notice", issueId: i.id } })).toBe(1);
  });

  it("release signal, and a change set is live only when every PR is", async () => {
    const s = await setup();
    await s.user.agent.patch("/api/workspace").send({ deploySignal: "release", fixedNoticeText: "Fixed in v2. Thanks!" }).expect(200);
    const i = await s.issue({ text: "Widget shows the wrong price" });
    await s.fixTask(i.id, [
      { repository: "acme/api", number: 9 },
      { repository: "acme/widget", number: 3 },
    ]);
    await s.merged("acme/api", 9, "a9");
    await s.merged("acme/widget", 3, "w3");
    s.github.compares.set("acme/api a9...v2.0.0", "ahead");
    s.github.compares.set("acme/widget w3...v2.0.0", "identical");
    await s.webhook("release", { action: "published", release: { tag_name: "v2.0.0", prerelease: true }, repository: { full_name: "acme/api" } });
    await s.webhook("release", { action: "published", release: { tag_name: "v2.0.0" }, repository: { full_name: "acme/api" } });
    expect(await db.draftReply.count({ where: { kind: "fixed_notice" } })).toBe(0);
    await s.webhook("release", { action: "published", release: { tag_name: "v2.0.0" }, repository: { full_name: "acme/widget" } });
    const notice = await db.draftReply.findFirstOrThrow({ where: { kind: "fixed_notice" } });
    expect(notice.body).toBe("Fixed in v2. Thanks!");
  });
});

describe("duplicates", () => {
  it("a new report of the same problem joins the open issue; severity rises with reporters", async () => {
    const s = await setup();
    const first = await s.issue({ text: "Payouts to GTBank are failing since this morning", severity: "medium" });
    const second = await s.issue({ text: "GTBank payouts failing for us since morning too" });
    const other = await s.issue({ text: "How do I change my logo?", category: "question" });
    expect((await findDuplicate(db, second.id))?.id).toBe(first.id);
    expect(await findDuplicate(db, other.id)).toBeNull();

    expect(await joinIfDuplicate(s.deps, second.id)).toBe(true);
    expect((await db.issue.findUniqueOrThrow({ where: { id: second.id } })).duplicateOfId).toBe(first.id);
    const third = await s.issue({ text: "Order TRK-1042 payout failing" });
    const fourth = await s.issue({ text: "trk1042 still not paid" });
    expect((await findDuplicate(db, fourth.id))?.id).toBe(third.id); // same reference number
    await joinIfDuplicate(s.deps, third.id); // different words: no match with the first issue
    expect((await db.issue.findUniqueOrThrow({ where: { id: third.id } })).duplicateOfId).toBeNull();

    await s.user.agent.post(`/api/issues/${third.id}/join`).send({ issueId: first.id }).expect(200);
    expect((await db.issue.findUniqueOrThrow({ where: { id: first.id } })).severity).toBe("high"); // 3 reporters
    expect(s.telegram.sent.some((m) => m.chatId === String(TEAM) && m.text.includes("2 reporters affected"))).toBe(true);

    const list = await s.user.agent.get("/api/issues").expect(200);
    expect(list.body.issues.find((x: { id: string }) => x.id === first.id).reporters).toBe(3);
    const detail = await s.user.agent.get(`/api/issues/${first.id}`).expect(200);
    expect(detail.body.issue.duplicates).toHaveLength(2);

    await s.user.agent.post(`/api/issues/${third.id}/join`).send({ issueId: null }).expect(200);
    expect((await s.user.agent.get(`/api/issues/${first.id}`).expect(200)).body.issue.reporters).toBe(2);
    expect(severityFor("low", 5)).toBe("critical");
    expect(severityFor("critical", 2)).toBe("critical");
  });
});

describe("dashboard, weekly summary and late replies", () => {
  it("counts first reply, resolution, drafts sent unchanged vs edited, and PRs", async () => {
    const s = await setup();
    const hourAgo = new Date(Date.now() - 3_600_000);
    const a = await s.issue({ text: "A broke", createdAt: hourAgo });
    await db.issue.update({ where: { id: a.id }, data: { firstReplyAt: new Date(hourAgo.getTime() + 10 * 60_000), resolvedAt: new Date(), status: "resolved" } });
    await db.draftReply.create({ data: { workspaceId: s.user.workspaceId, issueId: a.id, body: "Same", originalBody: "Same", status: "sent", sentAt: new Date() } });
    await db.draftReply.create({ data: { workspaceId: s.user.workspaceId, issueId: a.id, body: "Changed", originalBody: "Original", status: "sent", sentAt: new Date() } });
    const t = await s.fixTask(a.id, [{ repository: "acme/api", number: 11 }]);
    await db.taskPullRequest.updateMany({ where: { taskId: t.id }, data: { mergedAt: new Date(), status: "merged" } });

    const res = await s.user.agent.get("/api/metrics?days=7").expect(200);
    expect(res.body.metrics).toMatchObject({
      issues: 1,
      firstReplyMinutes: 10,
      resolutionHours: 1,
      drafts: { sent: 2, unchanged: 1, edited: 1, manual: 0 },
      pullRequests: { opened: 1, merged: 1 },
    });
    expect(res.body.metrics.hoursSaved).toBeCloseTo((15 + 5 + 120) / 60, 1);
  });

  it("weekly summary: waits a week, then posts once to the team group", async () => {
    const s = await setup();
    await db.workspace.update({ where: { id: s.user.workspaceId }, data: { lastWeeklySummaryAt: null } });
    expect(await sendWeeklySummaries(s.deps)).toBe(0); // first check only starts the clock
    expect(await sendWeeklySummaries(s.deps, new Date(Date.now() + 8 * 86_400_000))).toBe(1);
    expect(s.telegram.sent.at(-1)!.text).toContain("Weekly summary");
    expect(await sendWeeklySummaries(s.deps, new Date(Date.now() + 9 * 86_400_000))).toBe(0);
  });

  it("alerts the team group once when a client issue has no reply after the SLA", async () => {
    const s = await setup();
    const old = new Date(Date.now() - 45 * 60_000);
    const late = await s.issue({ text: "Payment stuck", client: "Acme", createdAt: old });
    await s.issue({ text: "Not a client", createdAt: old });
    await s.issue({ text: "Fresh one", client: "Acme" });
    expect(await alertLateReplies(s.deps)).toBe(1);
    expect(s.telegram.sent.at(-1)!.text).toContain("No reply yet after 45 min");
    expect((await db.issue.findUniqueOrThrow({ where: { id: late.id } })).slaAlertedAt).not.toBeNull();
    expect(await alertLateReplies(s.deps)).toBe(0);
    await s.user.agent.patch("/api/workspace").send({ slaMinutes: null }).expect(200);
    await s.issue({ text: "Another stuck", client: "Acme", createdAt: old });
    expect(await alertLateReplies(s.deps)).toBe(0);
  });
});

describe("better answers", () => {
  it("investigations get articles, a playbook, similar past issues and style from the same client only", async () => {
    const s = await setup();
    await s.user.agent.post("/api/knowledge/articles").send({ title: "Payout failures runbook", body: "Check the payouts table, then the provider status page.", tags: ["payouts"] }).expect(201);
    await s.user.agent.post("/api/knowledge/articles").send({ title: "Logo upload", body: "Settings, Branding." }).expect(201);
    await s.user.agent.post("/api/knowledge/playbooks").send({ name: "Failed payout", categories: ["bug"], keywords: ["payout"], steps: "1. payouts table 2. provider status 3. webhook log" }).expect(201);
    await s.user.agent.patch("/api/workspace").send({ styleNotes: "Sign off as The Acme team." }).expect(200);

    const pastAcme = await s.issue({ text: "Payout to bank failed yesterday", client: "Acme" });
    await db.issue.update({ where: { id: pastAcme.id }, data: { status: "resolved", resolvedAt: new Date(), resolution: "Diagnosis: provider outage on payout batch." } });
    await db.draftReply.create({ data: { workspaceId: s.user.workspaceId, issueId: pastAcme.id, body: "Hi! Fixed. The Acme team", originalBody: "Fixed.", status: "sent", sentAt: new Date() } });
    const pastGlobex = await s.issue({ text: "Payout to bank failed for Globex", client: "Globex" });
    await db.issue.update({ where: { id: pastGlobex.id }, data: { status: "resolved", resolvedAt: new Date(), resolution: "Globex secret details" } });

    const now = await s.issue({ text: "Our payout to the bank failed again", client: "Acme" });
    const started = await s.user.agent.post(`/api/issues/${now.id}/investigate`).send({ requestId: "req-know-1" }).expect(201);
    const task = await db.task.findUniqueOrThrow({ where: { id: started.body.task.id } });
    const attempt = await db.taskAttempt.findFirstOrThrow({ where: { taskId: task.id } });
    const payload = await buildTaskPayload(db, "https://app.test.local", { task, attempt: { ...attempt, state: "running" } } as never);
    const k = (payload.instructions as { knowledge: unknown }).knowledge as {
      articles: Array<{ title: string }>;
      playbook: { name: string };
      similar_issues: Array<{ resolution: string }>;
      style: { notes: string; edited_drafts: unknown[] };
    };
    expect(k.articles.map((a) => a.title)).toEqual(["Payout failures runbook"]);
    expect(k.playbook.name).toBe("Failed payout");
    expect(k.similar_issues.map((x) => x.resolution)).toEqual(["Diagnosis: provider outage on payout batch."]);
    expect(JSON.stringify(payload)).not.toContain("Globex secret");
    expect(k.style).toEqual({ notes: "Sign off as The Acme team.", edited_drafts: [{ before: "Fixed.", after: "Hi! Fixed. The Acme team" }] });
    expect(payload.policy).toContain("language the reporter writes in");
    expect(payload.limits.maxTurns).toBe(30);
  });

  it("a follow-up starts from the known facts with fewer turns; 'thanks' after a reply starts nothing", async () => {
    const s = await setup();
    const i = await s.issue({ text: "Where is order 5521?" });
    const first = await s.user.agent.post(`/api/issues/${i.id}/investigate`).send({ requestId: "req-fu-1" }).expect(201);
    await db.task.update({ where: { id: first.body.task.id }, data: { state: "completed", finishedAt: new Date(), result: { diagnosis: "Order 5521 shipped Monday.", facts: [{ statement: "shipped", evidence: [] }] } } });
    await db.draftReply.create({ data: { workspaceId: s.user.workspaceId, issueId: i.id, body: "It shipped on Monday.", status: "sent", sentAt: new Date() } });
    await db.issue.update({ where: { id: i.id }, data: { status: "open", firstReplyAt: new Date() } });

    await db.message.create({ data: { workspaceId: s.user.workspaceId, conversationId: i.conversationId, issueId: i.id, direction: "inbound", text: "thanks!", sentAt: new Date(), idempotencyKey: "fu-thanks" } });
    const ok = { status: "ok" as const, result: { needs_investigation: true } as never };
    await autoInvestigate(db, s.github, i.id, ok);
    expect(await db.task.count({ where: { issueId: i.id } })).toBe(1);

    await db.message.create({ data: { workspaceId: s.user.workspaceId, conversationId: i.conversationId, issueId: i.id, direction: "inbound", text: "When will it arrive in Lagos?", sentAt: new Date(Date.now() + 1000), idempotencyKey: "fu-q" } });
    await autoInvestigate(db, s.github, i.id, ok);
    const second = await db.task.findFirstOrThrow({ where: { issueId: i.id, id: { not: first.body.task.id } } });
    const attempt = await db.taskAttempt.findFirstOrThrow({ where: { taskId: second.id } });
    const payload = await buildTaskPayload(db, "https://app.test.local", { task: second, attempt: { ...attempt, state: "running" } } as never);
    expect((payload.instructions as { followUp: { diagnosis: string; replySent: string } }).followUp).toMatchObject({ diagnosis: "Order 5521 shipped Monday.", replySent: "It shipped on Monday." });
    expect(payload.limits.maxTurns).toBe(12);
  });
});
