import { z } from "zod";

// The contract between fixloop-api and the Fixloop Action (Plan §8).
// The Action keeps a copy of these shapes; change both together and bump CONTRACT_VERSION.
export const CONTRACT_VERSION = 1;

export const LIMITS = {
  resultBytes: 64 * 1024,
  eventChars: 2000,
  eventsPerAttempt: 300,
  draftReplyChars: 4000,
  conversationMessages: 30,
  jobTokenTtlMs: 45 * 60 * 1000,
  unclaimedTimeoutMs: 10 * 60 * 1000,
  // Wall-clock limits per mode, plus a 5 minute grace before the sweeper expires a task.
  modeTimeoutMs: { investigate: 20 * 60 * 1000, fix: 30 * 60 * 1000 },
  graceMs: 5 * 60 * 1000,
  maxTurns: { investigate: 30, fix: 60, connection_test: 8, db_setup: 1 },
  /** A follow-up in an issue that was already investigated starts from the known facts. */
  followUpMaxTurns: 12,
} as const;

// ---------- What the model must return (sent to the Action as a JSON schema) ----------

/** Investigation output produced by the agent. Kept bound-free so it maps cleanly to a JSON schema. */
export const investigationModelOutput = z.object({
  status: z.enum(["answered", "needs_more_info", "insufficient_evidence", "needs_code_change"]),
  diagnosis: z.string(),
  facts: z.array(
    z.object({
      statement: z.string(),
      evidence: z.array(z.object({ type: z.enum(["sql", "code", "log"]), ref: z.string() })),
    }),
  ),
  hypotheses: z.array(z.string()),
  draft_reply: z.string(),
  confidence: z.number(),
  suggested_next_step: z.string(),
  suggested_fix_repo: z.string().nullable(),
  identity_verified: z.boolean(),
  // Who the reporter probably is, and the reply to send once a support agent confirms it. Null when not needed.
  identity: z
    .object({
      candidates: z.array(z.object({ customer_ref: z.string(), name: z.string().nullable(), reason: z.string() })),
      draft_if_verified: z.string().nullable(),
    })
    .nullable(),
  // Systems without hub access: the repo of the system to continue in, and what to pass on. Null otherwise.
  continue_in_repo: z.string().nullable(),
  handoff_notes: z.string().nullable(),
});

/** Fix output produced by the agent (the Action adds diff, tests and PR facts itself). */
export const fixModelOutput = z.object({
  summary: z.string(),
  changed_because: z.string(),
  risks: z.array(z.string()),
  confident: z.boolean(),
  // Cross-repo fixes (hub mode): repo full names in the order their PRs must be merged and deployed. Null for one repo.
  merge_order: z.array(z.string()).nullable(),
});

// ---------- What the Action posts back (validated strictly) ----------

const str = (max: number) => z.string().max(max);

/** Queries come from the Action's own SQL tool log, never from model claims. */
const queryRecord = z.object({
  id: str(20),
  sql: str(4000),
  row_count: z.number().int().min(0),
  duration_ms: z.number().int().min(0),
  error: str(500).nullable().optional(),
  rows: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
  // Which of a system's named databases (absent with one database).
  database: str(40).nullable().optional(),
});

export const logQueryRecord = z.object({
  id: str(20),
  source: z.enum(["sentry", "datadog", "cloudwatch", "loki"]),
  query: str(2000),
  count: z.number().int().min(0),
  duration_ms: z.number().int().min(0),
  error: str(500).nullable(),
});

export const investigationResult = z.object({
  status: z.enum(["answered", "needs_more_info", "insufficient_evidence", "needs_code_change"]),
  diagnosis: str(6000),
  facts: z
    .array(
      z.object({
        statement: str(1500),
        evidence: z.array(z.object({ type: z.enum(["sql", "code", "log"]), ref: str(500) })).max(10),
      }),
    )
    .max(25),
  hypotheses: z.array(str(1500)).max(15),
  draft_reply: str(LIMITS.draftReplyChars),
  confidence: z.number().min(0).max(1),
  suggested_next_step: str(800),
  suggested_fix_repo: str(200).nullable(),
  identity_verified: z.boolean(),
  // Optional: Actions released before this field leave it out.
  identity: z
    .object({
      candidates: z.array(z.object({ customer_ref: str(200), name: str(200).nullable(), reason: str(500) })).max(3),
      draft_if_verified: str(LIMITS.draftReplyChars).nullable(),
    })
    .nullable()
    .optional(),
  // Optional: Actions released before systems leave these out.
  continue_in_repo: str(200).nullable().optional(),
  handoff_notes: str(3000).nullable().optional(),
  queries: z.array(queryRecord).max(30),
  // Optional: log and error searches run in the customer's Action (step 8). Older Actions leave it out.
  log_queries: z.array(logQueryRecord).max(30).optional(),
  files_examined: z.array(str(400)).max(200),
});

export const testOutcome = z.object({
  status: z.enum(["passed", "failed", "not_run", "timed_out", "not_configured"]),
  command: str(500).nullable(),
  output_excerpt: str(4000).nullable(),
});

export const fixResult = z.object({
  status: z.enum(["pr_opened", "no_change", "scope_violation", "tests_failed", "failed"]),
  summary: str(4000),
  files_changed: z.array(z.object({ path: str(400), additions: z.number().int().min(0), deletions: z.number().int().min(0) })).max(200),
  tests: testOutcome,
  pr: z
    .object({ number: z.number().int().positive(), url: z.string().url().max(500), branch: str(250), draft: z.boolean() })
    .nullable(),
  violations: z.array(str(400)).max(50).optional(),
  // Cross-repo fixes: every PR of the change set, the main repo's included. Optional for older Actions.
  pull_requests: z
    .array(z.object({ repository: str(200), number: z.number().int().positive(), url: z.string().url().max(500), branch: str(250), merge_order: z.number().int().min(1).max(20) }))
    .max(10)
    .optional(),
  // Changed files that define an API shape other services rely on (flagged for extra review).
  contract_changes: z.array(str(400)).max(50).optional(),
});

export const connectionTestResult = z.object({
  checks: z.array(z.object({ name: str(50), ok: z.boolean(), detail: str(500) })).max(10),
  /** One plain sentence about what the repo does, written inside the runner (Easy setup). */
  repo_description: str(300).optional(),
});

/** db_setup: the read-only URL arrives sealed with the repo's key (only GitHub can open it). */
export const dbSetupResult = z.object({
  sealed_database_url: z.string().min(1).max(8000),
  key_id: str(100),
  role: str(100),
  schemas: z.array(str(63)).max(20),
  checks: z.array(z.object({ name: str(50), ok: z.boolean(), detail: str(500) })).max(10),
});

export const resultBody = z.object({
  attempt: z.number().int().positive(),
  outcome: z.enum(["succeeded", "failed", "needs_review"]),
  /** Present when outcome = succeeded. Shape depends on the task type. */
  result: z.unknown().optional(),
  /** Present when outcome = failed or needs_review. */
  failure: z
    .object({
      category: z.enum([
        "invalid_input",
        "auth_failed",
        "model_auth_failed",
        "model_error",
        "database_error",
        "timeout",
        "max_turns",
        "budget_exceeded",
        "invalid_output",
        "scope_violation",
        "git_error",
        "pr_failed",
        "internal",
      ]),
      summary: str(2000),
    })
    .optional(),
});

export const eventBody = z.object({
  attempt: z.number().int().positive(),
  type: z.enum(["progress", "tool", "warning", "error"]),
  // Longer messages are accepted and cut to LIMITS.eventChars after redaction; absurd ones are rejected.
  message: z.string().min(1).max(16_000),
});

export const exchangeBody = z.object({
  taskId: z.string().min(1).max(100),
  attempt: z.number().int().positive(),
  mode: z.enum(["investigate", "fix"]),
  /** Trial Claude: the pass from the FIXLOOP_PROXY_TOKEN secret, swapped for a key for this job only. */
  proxyPass: z.string().min(10).max(200).optional(),
});

export type InvestigationResult = z.infer<typeof investigationResult>;
export type FixResult = z.infer<typeof fixResult>;
