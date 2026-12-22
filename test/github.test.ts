import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { beforeEach, describe, expect, it } from "vitest";
import { createGitHubClient } from "../src/integrations/github/client.js";
import { hmacSha256Hex, signState } from "../src/lib/crypto.js";
import { FakeGitHub } from "./fakes.js";
import { connectGitHub, db, makeApp, resetDb, signup } from "./helpers.js";

function signed(body: object, secret = "test-webhook-secret") {
  const raw = JSON.stringify(body);
  return { raw, sig: `sha256=${hmacSha256Hex(secret, raw)}` };
}

async function setup() {
  const github = new FakeGitHub();
  const app = makeApp({ github });
  const user = await signup(app, "gh");
  return { github, app, user };
}

describe("github app: install flow", () => {
  beforeEach(resetDb);

  it("install-url carries a signed state", async () => {
    const { user } = await setup();
    const res = await user.agent.get("/api/github/install-url");
    expect(res.body.url).toMatch(/^https:\/\/github\.com\/apps\/fixloop-test\/installations\/new\?state=/);
  });

  it("callback verifies ownership, links the installation and syncs repos", async () => {
    const { app, github, user } = await setup();
    const res = await connectGitHub(app, github, user);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("https://app.test.local/setup?github=connected");
    const inst = await db.gitHubInstallation.findFirstOrThrow();
    expect(inst.workspaceId).toBe(user.workspaceId);
    expect(inst.accountLogin).toBe("acme");
    const repos = await user.agent.get("/api/github/repositories");
    expect(repos.body.repositories.map((r: { fullName: string }) => r.fullName)).toEqual(["acme/api", "acme/web"]);
  });

  it("rejects a forged installation id the user cannot access", async () => {
    const { app, github, user } = await setup();
    github.addInstallation(222, "victim", [{ id: 900, fullName: "victim/secret" }]);
    github.oauthCodes.set("attacker-code", [333]); // attacker's own installs only
    const state = signState({ w: user.workspaceId, u: user.userId }, 600);
    const res = await request(app)
      .get("/api/github/callback")
      .query({ code: "attacker-code", installation_id: "222", setup_action: "install", state });
    expect(res.headers.location).toContain("reason=installation_not_yours");
    expect(await db.gitHubInstallation.count()).toBe(0);
  });

  it("rejects a tampered or missing state", async () => {
    const { app } = await setup();
    const res = await request(app).get("/api/github/callback").query({ code: "c", installation_id: "1", state: "x.y" });
    expect(res.headers.location).toContain("reason=state_invalid");
  });

  it("will not move an installation already linked to another workspace", async () => {
    const { app, github, user } = await setup();
    await connectGitHub(app, github, user, 111);
    const other = await signup(app, "other");
    github.oauthCodes.set("other-code", [111]);
    const state = signState({ w: other.workspaceId, u: other.userId }, 600);
    const res = await request(app)
      .get("/api/github/callback")
      .query({ code: "other-code", installation_id: "111", setup_action: "install", state });
    expect(res.headers.location).toContain("reason=linked_elsewhere");
  });

  it("handles setup_action=request (org admin approval pending)", async () => {
    const { app, user } = await setup();
    const state = signState({ w: user.workspaceId, u: user.userId }, 600);
    const res = await request(app).get("/api/github/callback").query({ setup_action: "request", state });
    expect(res.headers.location).toContain("github=requested");
  });
});

describe("github app: repositories", () => {
  beforeEach(resetDb);

  it("sets description and a single investigation home", async () => {
    const { app, github, user } = await setup();
    await connectGitHub(app, github, user);
    const list = (await user.agent.get("/api/github/repositories")).body.repositories;
    const [api, web] = list;
    await user.agent.patch(`/api/github/repositories/${api.id}`).send({ description: "payments API", isInvestigationHome: true }).expect(200);
    await user.agent.patch(`/api/github/repositories/${web.id}`).send({ isInvestigationHome: true }).expect(200);
    const after = (await user.agent.get("/api/github/repositories")).body.repositories;
    expect(after.find((r: { id: string }) => r.id === api.id).isInvestigationHome).toBe(false);
    expect(after.find((r: { id: string }) => r.id === web.id).isInvestigationHome).toBe(true);
    expect(after.find((r: { id: string }) => r.id === api.id).description).toBe("payments API");
  });

  it("checks the workflow file", async () => {
    const { app, github, user } = await setup();
    await connectGitHub(app, github, user);
    const [api] = (await user.agent.get("/api/github/repositories")).body.repositories;
    expect((await user.agent.post(`/api/github/repositories/${api.id}/check`)).body.repository.workflowStatus).toBe("missing");
    github.workflows.add("acme/api");
    expect((await user.agent.post(`/api/github/repositories/${api.id}/check`)).body.repository.workflowStatus).toBe("present");
  });

  it("another workspace cannot read or change repos", async () => {
    const { app, github, user } = await setup();
    await connectGitHub(app, github, user);
    const [api] = (await user.agent.get("/api/github/repositories")).body.repositories;
    const other = await signup(app, "other");
    expect((await other.agent.get("/api/github/repositories")).body.repositories).toEqual([]);
    expect((await other.agent.patch(`/api/github/repositories/${api.id}`).send({ enabled: false })).status).toBe(404);
    expect((await other.agent.post(`/api/github/repositories/${api.id}/check`)).status).toBe(404);
  });

  it("disconnect deletes the installation on GitHub, disables repos and cancels active tasks", async () => {
    const { app, github, user } = await setup();
    await connectGitHub(app, github, user);
    const inst = await db.gitHubInstallation.findFirstOrThrow();
    const repo = await db.repository.findFirstOrThrow();
    const task = await db.task.create({
      data: { workspaceId: user.workspaceId, repositoryId: repo.id, type: "investigate", mode: "investigate", state: "dispatched", instructions: {}, baseBranch: "main", idempotencyKey: "k1" },
    });
    await user.agent.delete(`/api/github/installations/${inst.id}`).expect(200);
    expect(github.deleted).toEqual([111]);
    expect((await db.gitHubInstallation.findFirstOrThrow()).status).toBe("removed");
    expect((await db.repository.findFirstOrThrow({ where: { id: repo.id } })).enabled).toBe(false);
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).state).toBe("cancelled");
    expect((await user.agent.get("/api/github/repositories")).body.repositories).toEqual([]);
  });
});

describe("github webhooks", () => {
  beforeEach(resetDb);

  it("rejects a bad signature", async () => {
    const { app } = await setup();
    const { raw } = signed({ action: "deleted" });
    const res = await request(app)
      .post("/api/webhooks/github")
      .set("content-type", "application/json")
      .set("x-github-event", "installation")
      .set("x-github-delivery", "d1")
      .set("x-hub-signature-256", "sha256=deadbeef")
      .send(raw);
    expect(res.status).toBe(401);
  });

  it("processes installation.deleted once, ignoring duplicate deliveries", async () => {
    const { app, github, user } = await setup();
    await connectGitHub(app, github, user);
    const { raw, sig } = signed({ action: "deleted", installation: { id: 111 } });
    const send = () =>
      request(app)
        .post("/api/webhooks/github")
        .set("content-type", "application/json")
        .set("x-github-event", "installation")
        .set("x-github-delivery", "delivery-1")
        .set("x-hub-signature-256", sig)
        .send(raw);
    expect((await send()).body.ok).toBe(true);
    expect((await send()).body.duplicate).toBe(true);
    expect((await db.gitHubInstallation.findFirstOrThrow()).status).toBe("removed");
    expect(await db.auditEvent.count({ where: { action: "integration.github.removed" } })).toBe(1);
  });

  it("re-syncs repos on installation_repositories and handles suspend", async () => {
    const { app, github, user } = await setup();
    await connectGitHub(app, github, user);
    github.installations.get(111)!.repos.push({ id: 503, fullName: "acme/mobile", defaultBranch: "main", private: true });
    const post = (event: string, body: object, id: string) => {
      const { raw, sig } = signed(body);
      return request(app).post("/api/webhooks/github").set("content-type", "application/json")
        .set("x-github-event", event).set("x-github-delivery", id).set("x-hub-signature-256", sig).send(raw);
    };
    await post("installation_repositories", { action: "added", installation: { id: 111 } }, "d-add");
    expect(await db.repository.count({ where: { enabled: true } })).toBe(3);
    await post("installation", { action: "suspend", installation: { id: 111 } }, "d-sus");
    expect((await db.gitHubInstallation.findFirstOrThrow()).status).toBe("suspended");
  });

  it("ignores events for installations not linked through the verified callback", async () => {
    const { app } = await setup();
    const { raw, sig } = signed({ action: "created", installation: { id: 999 } });
    const res = await request(app).post("/api/webhooks/github").set("content-type", "application/json")
      .set("x-github-event", "installation").set("x-github-delivery", "d-x").set("x-hub-signature-256", sig).send(raw);
    expect(res.status).toBe(200);
    expect(await db.gitHubInstallation.count()).toBe(0);
  });
});

describe("github client (real implementation against a local server)", () => {
  it("signs an RS256 app JWT from a PKCS#1 key, caches installation tokens and parses dispatch run details", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const seen: Array<{ method: string; url: string; auth: string }> = [];
    const server = createServer((req, res) => {
      seen.push({ method: req.method!, url: req.url!, auth: String(req.headers.authorization) });
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/access_tokens")) {
        res.end(JSON.stringify({ token: "ghs_installation_token_x", expires_at: new Date(Date.now() + 3600e3).toISOString() }));
      } else if (req.url?.includes("/dispatches")) {
        res.end(JSON.stringify({ workflow_run_id: 4242, run_url: "https://api/x", html_url: "https://github.com/acme/api/actions/runs/4242" }));
      } else if (req.url?.includes("/actions/workflows/")) {
        res.statusCode = 404;
        res.end(JSON.stringify({ message: "Not Found" }));
      } else {
        res.end("{}");
      }
    });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;
    try {
      const client = createGitHubClient({ appId: "12345", privateKeyPem: pem, clientId: "c", clientSecret: "s", apiBase: `http://127.0.0.1:${port}` });
      const result = await client.dispatchWorkflow(7, "acme/api", "fixloop.yml", "main", { task_id: "t1" });
      expect(result).toEqual({ runId: 4242, runUrl: "https://github.com/acme/api/actions/runs/4242" });
      expect(await client.getWorkflowStatus(7, "acme/api", "fixloop.yml")).toBe("missing");

      const tokenCalls = seen.filter((s) => s.url.endsWith("/access_tokens"));
      expect(tokenCalls.length).toBe(1); // cached for the second call
      const jwt = tokenCalls[0]!.auth.replace("Bearer ", "");
      expect(decodeProtectedHeader(jwt).alg).toBe("RS256");
      expect(decodeJwt(jwt).iss).toBe("12345");
      const dispatchCall = seen.find((s) => s.url.includes("/dispatches"))!;
      expect(dispatchCall.auth).toBe("Bearer ghs_installation_token_x");
    } finally {
      server.close();
    }
  });
});
