// Test environment defaults. Real secrets are never needed: external services are faked.
import "dotenv/config";

const defaults: Record<string, string> = {
  NODE_ENV: "test",
  LOG_LEVEL: "fatal",
  PORT: "0",
  PUBLIC_API_URL: "https://api.test.local",
  PUBLIC_APP_URL: "https://app.test.local",
  ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
  SESSION_SECRET: Buffer.alloc(32, 9).toString("base64"),
  ANTHROPIC_API_KEY: "test-anthropic-key",
  TRIAGE_MODEL: "claude-haiku-5-5",
  GITHUB_APP_ID: "12345",
  // Tests that need the shared bot set their own fake token.
  TELEGRAM_SHARED_BOT_TOKEN: "",
  // Tests that need WhatsApp set their own values.
  WHATSAPP_ACCESS_TOKEN: "",
  WHATSAPP_APP_SECRET: "",
  WHATSAPP_PHONE_NUMBER_ID: "",
  WHATSAPP_VERIFY_TOKEN: "",
  WHATSAPP_LISTEN_ONLY_ACK: "true",
  GITHUB_APP_SLUG: "fixloop-test",
  GITHUB_APP_CLIENT_ID: "Iv1.test",
  GITHUB_APP_CLIENT_SECRET: "test-client-secret",
  GITHUB_WEBHOOK_SECRET: "test-webhook-secret",
  OIDC_AUDIENCE: "https://api.test.local",
  // Every test request comes from one IP; the rate-limit tests turn this back on for their app.
  RATE_LIMIT_ENABLED: "false",
};

// Always override, so a developer's real .env secrets are never used by tests.
for (const [k, v] of Object.entries(defaults)) {
  process.env[k] = v;
}

// Tests always use the test database, never the dev database.
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}
