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
  // Quick answers from Knowledge (needs ANTHROPIC_API_KEY): the suggested reply a customer may read.
  QUICK_ANSWER_MODEL: z.string().min(1).default("claude-opus-5-5"),
  // Trial Claude (phase 26): our own Anthropic key for trial jobs, through the model proxy. Empty = no trial offer.
  // Use a separate key with a spend limit, and ask Anthropic for zero data retention on it.
  TRIAL_ANTHROPIC_API_KEY: z.string().default("").transform((s) => s.trim()),
  TRIAL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  /** Weighted tokens per workspace trial (input + output + cache writes + cache reads / 10). */
  TRIAL_TOKEN_LIMIT: z.coerce.number().int().positive().default(30_000_000),
  /** Weighted tokens per job, so one runaway job can't use the whole trial. */
  TRIAL_JOB_TOKEN_LIMIT: z.coerce.number().int().positive().default(4_000_000),
  ANTHROPIC_UPSTREAM_URL: z.string().url().default("https://api.anthropic.com"),
  // Setup helper chat (phase 27). Uses ANTHROPIC_API_KEY.
  HELPER_MODEL: z.string().min(1).default("claude-opus-5-5"),
  // Staff who may open the internal setup funnel page (comma-separated emails).
  STAFF_EMAILS: z.string().default("").transform((s) => s.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)),
  // Setup nudge emails (phase 27), sent through Resend. Both or none; without them no nudges go out.
  RESEND_API_KEY: z.string().default("").transform((s) => s.trim()),
  EMAIL_FROM: z.string().default("").transform((s) => s.trim()),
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
  // Optional: Chattaloop's own Slack app for one-click "Add to Slack". All three, or none.
  SLACK_CLIENT_ID: z.string().default("").transform((s) => s.trim()),
  SLACK_CLIENT_SECRET: z.string().default("").transform((s) => s.trim()),
  SLACK_SIGNING_SECRET: z.string().default("").transform((s) => s.trim()),
  // "Connect Supabase" (database without SQL): an OAuth app on Supabase. Both or none.
  SUPABASE_OAUTH_CLIENT_ID: z.string().default("").transform((s) => s.trim()),
  SUPABASE_OAUTH_CLIENT_SECRET: z.string().default("").transform((s) => s.trim()),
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
  const sl = [cfg.SLACK_CLIENT_ID, cfg.SLACK_CLIENT_SECRET, cfg.SLACK_SIGNING_SECRET].filter(Boolean).length;
  if (sl !== 0 && sl !== 3) {
    throw new Error("Invalid configuration:\n  - SLACK_*: set all three (CLIENT_ID, CLIENT_SECRET, SIGNING_SECRET) or none");
  }
  if (!cfg.RESEND_API_KEY !== !cfg.EMAIL_FROM) {
    throw new Error("Invalid configuration:\n  - RESEND_API_KEY and EMAIL_FROM: set both or none");
  }
  if (!cfg.SUPABASE_OAUTH_CLIENT_ID !== !cfg.SUPABASE_OAUTH_CLIENT_SECRET) {
    throw new Error("Invalid configuration:\n  - SUPABASE_OAUTH_*: set both (CLIENT_ID, CLIENT_SECRET) or none");
  }
  return cfg;
}

/** Trial Claude is offered on this server. */
export const trialEnabled = (c: Pick<Config, "TRIAL_ANTHROPIC_API_KEY">) => c.TRIAL_ANTHROPIC_API_KEY !== "";

/** "Connect Supabase" is set up on this server. */
export const supabaseEnabled = (c: Pick<Config, "SUPABASE_OAUTH_CLIENT_ID">) => c.SUPABASE_OAUTH_CLIENT_ID !== "";

/** Chattaloop's own Slack app is set up on this server ("Add to Slack"). */
export const slackOneClickEnabled = (c: Pick<Config, "SLACK_CLIENT_ID">) => c.SLACK_CLIENT_ID !== "";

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
