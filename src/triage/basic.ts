import type { TriageCallResult, TriageClient, TriageInput } from "./client.js";
import { PRODUCT } from "../product.js";

// Triage without a model, used when Fixloop has no ANTHROPIC_API_KEY. Keyword rules give a rough
// category and severity; every ticket is sent on to an investigation, which runs in the customer's
// own runner with their own Claude credential and does the real diagnosis.

export const BUG = /\b(bug|broken|error|crash(ed|es)?|not working|doesn'?t work|wrong|incorrect|overcharg\w*|charged (twice|double|more)|double[- ]charged|failed|failing|fails)\b/i;
export const INCIDENT = /\b(outage|down for everyone|everyone|all (users|customers)|site is down|can'?t log ?in)\b/i;
const FEATURE = /\b(feature request|would be (nice|great)|can you add|please add|wish)\b/i;
export const MONEY = /\b(charged?|payment|refund|card|invoice|billing|\$\d)/i;

export function basicTriage(input: TriageInput): TriageCallResult {
  const text = input.conversation
    .filter((m) => m.direction === "inbound")
    .map((m) => m.text.trim())
    // Bot commands like /start carry no meaning for triage.
    .filter((t) => t && !/^\/[a-z_]+(@\w+)?$/i.test(t))
    .join("\n")
    .trim();
  const category = INCIDENT.test(text) ? "incident" : BUG.test(text) ? "bug" : FEATURE.test(text) ? "feature_request" : "question";
  const severity = category === "incident" ? "critical" : MONEY.test(text) ? "high" : category === "bug" ? "medium" : "low";
  const firstLine = (text.split("\n")[0] ?? "").replace(/\s+/g, " ").slice(0, 280) || "Support request";
  return {
    ok: true,
    output: {
      category,
      severity,
      summary: firstLine,
      affected_area: MONEY.test(text) ? "payments" : "",
      reproducibility: "unclear",
      needs_investigation: category !== "feature_request",
      needs_code_change: false,
      suggested_repo_id: null,
      confidence: 0.3,
      reasoning_summary: `Basic triage by keyword rules (no ${PRODUCT.name} model key configured). The investigation does the real diagnosis.`,
      suggested_next_step: category === "feature_request" ? "Reply to the user and log the request." : "Run an investigation.",
    },
  };
}

export function createBasicTriageClient(): TriageClient {
  return { classify: async (input) => basicTriage(input) };
}
