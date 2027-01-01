import { z } from "zod";

const url = z
  .string()
  .url()
  .transform((s) => s.replace(/\/+$/, ""));

const base64Key = (bytes: number) =>
  z
    .string()
    .min(1)
    .refine((s) => Buffer.from(s, "base64").length >= bytes, `must be at least ${bytes} bytes, base64-encoded`);

// GitHub private keys are pasted either with literal "\n" sequences or base64-encoded.
function normalizePem(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("BEGIN")) return trimmed.replace(/\\n/g, "\n");
  const decoded = Buffer.from(trimmed, "base64").toString("utf8");
  return decoded.includes("BEGIN") ? decoded.trim() : trimmed;
}

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  PUBLIC_API_URL: url,
  PUBLIC_APP_URL: url,
  DATABASE_URL: z.string().min(1),
  ENCRYPTION_KEY: base64Key(32),
  SESSION_SECRET: base64Key(32),
  // Optional: without it, triage uses keyword rules (src/triage/basic.ts).
  ANTHROPIC_API_KEY: z.string().default("").transform((s) => s.trim()),
  TRIAGE_MODEL: z.string().min(1).default("claude-haiku-5-5"),
  // Optional: Fixloop's shared Telegram bot. Customers add it instead of creating their own.
  TELEGRAM_SHARED_BOT_TOKEN: z.string().default("").transform((s) => s.trim()),
  // Optional: Fixloop's own WhatsApp number on Meta's Cloud API (Roadmap §1). All four, or none.
  WHATSAPP_ACCESS_TOKEN: z.string().default("").transform((s) => s.trim()),
  WHATSAPP_APP_SECRET: z.string().default("").transform((s) => s.trim()),
  WHATSAPP_PHONE_NUMBER_ID: z.string().default("").transform((s) => s.trim()).pipe(z.string().regex(/^\d*$/, "must be the numeric phone number ID")),
  WHATSAPP_VERIFY_TOKEN: z.string().default("").transform((s) => s.trim()),
  // Listen-only WhatsApp lines: send the one automatic message (greeting and "we got your message")?
  // false = Fixloop sends nothing on those lines; the team answers from its usual channel.
  WHATSAPP_LISTEN_ONLY_ACK: z
    .enum(["true", "false"])
    .default("true")
    .transform((s) => s === "true"),
  GITHUB_APP_ID: z.string().regex(/^\d+$/, "must be the numeric App ID"),
  GITHUB_APP_SLUG: z.string().min(1),
  GITHUB_APP_PRIVATE_KEY: z.string().default("").transform(normalizePem),
  GITHUB_APP_CLIENT_ID: z.string().min(1),
  GITHUB_APP_CLIENT_SECRET: z.string().min(1),
  GITHUB_WEBHOOK_SECRET: z.string().min(16, "use at least 16 characters"),
  OIDC_AUDIENCE: z.string().min(1),
  // Per-IP request limits (in memory, per API instance). Only tests turn this off.
  RATE_LIMIT_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((s) => s === "true"),
  // The Fixloop Action pinned to a commit SHA, shown in the workflow file on the Setup page.
  ACTION_REF: z
    .string()
    .default("")
    .transform((s) => s.trim() || "<FIXLOOP_ACTION_REF>"),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    // Report variable names and problems only, never values.
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${problems}`);
  }
  const cfg = parsed.data;
  if (cfg.NODE_ENV === "production" && !cfg.GITHUB_APP_PRIVATE_KEY.includes("BEGIN")) {
    throw new Error("Invalid configuration:\n  - GITHUB_APP_PRIVATE_KEY: required in production (PEM or base64 PEM)");
  }
  const wa = [cfg.WHATSAPP_ACCESS_TOKEN, cfg.WHATSAPP_APP_SECRET, cfg.WHATSAPP_PHONE_NUMBER_ID, cfg.WHATSAPP_VERIFY_TOKEN].filter(Boolean).length;
  if (wa !== 0 && wa !== 4) {
    throw new Error("Invalid configuration:\n  - WHATSAPP_*: set all four (ACCESS_TOKEN, APP_SECRET, PHONE_NUMBER_ID, VERIFY_TOKEN) or none");
  }
  return cfg;
}

/** Fixloop's own WhatsApp number is set up on this server. */
export const whatsappEnabled = (c: Pick<Config, "WHATSAPP_ACCESS_TOKEN">) => c.WHATSAPP_ACCESS_TOKEN !== "";

let cached: Config | undefined;
export function getConfig(): Config {
  cached ??= loadConfig();
  return cached;
}

/** Test helper: forget the cached config so the next getConfig() re-reads env. */
export function resetConfigCache(): void {
  cached = undefined;
}
