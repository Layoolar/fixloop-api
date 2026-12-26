import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { decrypt, encrypt, signState, verifyState } from "../src/lib/crypto.js";
import { redact, redactAndBound } from "../src/lib/redact.js";

describe("config", () => {
  it("loads the test environment", () => {
    expect(loadConfig().TRIAGE_MODEL).toBe("claude-haiku-5-5");
  });

  it("reports missing and malformed variables by name, without values", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, ENCRYPTION_KEY: "c2hvcnQ=", PUBLIC_API_URL: "not a url" };
    delete env.GITHUB_WEBHOOK_SECRET;
    let message = "";
    try {
      loadConfig(env);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("ENCRYPTION_KEY");
    expect(message).toContain("PUBLIC_API_URL");
    expect(message).toContain("GITHUB_WEBHOOK_SECRET");
    expect(message).not.toContain("c2hvcnQ=");
  });

  it("requires a GitHub private key in production", () => {
    expect(() => loadConfig({ ...process.env, NODE_ENV: "production", GITHUB_APP_PRIVATE_KEY: "" })).toThrow(
      /GITHUB_APP_PRIVATE_KEY/,
    );
  });
});

describe("crypto", () => {
  it("round-trips encryption with a random IV", () => {
    const a = encrypt("123456:secret-bot-token");
    const b = encrypt("123456:secret-bot-token");
    expect(a).not.toBe(b);
    expect(a).not.toContain("secret");
    expect(decrypt(a)).toBe("123456:secret-bot-token");
  });

  it("detects tampering", () => {
    const parts = encrypt("hello").split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decrypt(parts.join("."))).toThrow();
  });

  it("signs and verifies state, rejecting tampered or expired values", () => {
    const s = signState({ workspaceId: "w1" }, 60);
    expect(verifyState<{ workspaceId: string }>(s)?.workspaceId).toBe("w1");
    const [body] = s.split(".");
    expect(verifyState(`${body}.AAAA`)).toBeNull();
    expect(verifyState(signState({ x: 1 }, -10))).toBeNull();
  });
});

describe("redact", () => {
  it("removes common secrets", () => {
    const text = [
      "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
      "gh ghp_abcdefghijklmnopqrstuvwxyz0123",
      "bot 1234567890:AAHabcdefghijklmnopqrstuvwxyz012345",
      "db postgres://reader:hunter2@db.example.com:5432/app",
      "password=hunter2",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
    ].join("\n");
    const out = redact(text);
    for (const leaked of ["abcdefghijklmnopqrstuvwxyz", "hunter2", "AAHabcdefghijklmnop"]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain("reader:[REDACTED]@db.example.com");
  });

  it("bounds length", () => {
    expect(redactAndBound("a".repeat(50), 10)).toBe(`${"a".repeat(10)}…[truncated]`);
  });
});

describe("workflow template", () => {
  it("offers both Claude credentials (subscription token or API key) to both jobs, and the DB URL to investigate only", async () => {
    const { renderWorkflow } = await import("../src/setup/workflow-template.js");
    const yml = renderWorkflow("https://api.example.test", "org/action@abc123");
    expect(yml.match(/claude-code-oauth-token: \$\{\{ secrets\.CLAUDE_CODE_OAUTH_TOKEN \}\}/g)).toHaveLength(2);
    expect(yml.match(/anthropic-api-key: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/g)).toHaveLength(2);
    expect(yml.match(/database-url:/g)).toHaveLength(1);
    expect(yml).toContain("claude setup-token");
  });
});

describe("basic triage (no Fixloop model key)", () => {
  it("sorts by keywords, sends tickets on to an investigation, and passes strict validation", async () => {
    const { basicTriage } = await import("../src/triage/basic.js");
    const { triageResultSchema } = await import("../src/triage/schema.js");
    const run = (text: string) => {
      const r = basicTriage({ conversation: [{ direction: "inbound", text, sentAt: new Date() }], repositories: [] });
      if (!r.ok) throw new Error("expected ok");
      return triageResultSchema.parse(r.output);
    };
    expect(run("Hi, where is my order 1042? It's been 3 days.")).toMatchObject({ category: "question", needs_investigation: true, severity: "low" });
    expect(run("I used WELCOME10 on order 1045 and was charged $49.00, but my cart said $48.60.")).toMatchObject({
      needs_investigation: true,
      severity: "high",
      suggested_repo_id: null,
    });
    expect(run("The app is broken, I get an error on checkout")).toMatchObject({ category: "bug", needs_investigation: true });
    expect(run("Feature request: dark mode would be nice")).toMatchObject({ category: "feature_request", needs_investigation: false });
    const withStart = basicTriage({ conversation: [{ direction: "inbound", text: "/start", sentAt: new Date() }, { direction: "inbound", text: "Where is order 1042?", sentAt: new Date() }], repositories: [] });
    expect(withStart.ok && (withStart.output as { summary: string }).summary).toBe("Where is order 1042?");
  });

  it("the server starts without ANTHROPIC_API_KEY", () => {
    const env: NodeJS.ProcessEnv = { ...process.env, ANTHROPIC_API_KEY: "" };
    expect(loadConfig(env).ANTHROPIC_API_KEY).toBe("");
  });
});

describe("agent output schema", () => {
  it("has no $schema tag and no draft 2020-12 keywords, so Claude Code's checker accepts it", async () => {
    const { modelOutputSchema } = await import("../src/tasks/runner.js");
    const { investigationModelOutput, fixModelOutput } = await import("../src/tasks/contract.js");
    for (const s of [investigationModelOutput, fixModelOutput]) {
      const json = JSON.stringify(modelOutputSchema(s));
      expect(json).not.toContain("$schema");
      expect(json).not.toMatch(/"prefixItems"|"\$defs"|"unevaluatedProperties"/);
      expect(modelOutputSchema(s)).toMatchObject({ type: "object" });
    }
  });
});
