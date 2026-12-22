import { z } from "zod";

export const CATEGORIES = ["bug", "question", "feature_request", "incident", "unknown"] as const;
export const SEVERITIES = ["low", "medium", "high", "critical"] as const;

/**
 * Shape requested from the model (kept simple so it maps cleanly to a JSON schema).
 * Bounds are enforced afterwards by `triageResultSchema`.
 */
export const triageModelOutput = z.object({
  category: z.enum(CATEGORIES),
  severity: z.enum(SEVERITIES),
  summary: z.string(),
  affected_area: z.string(),
  reproducibility: z.enum(["confirmed", "likely", "unclear", "not_applicable"]),
  needs_investigation: z.boolean(),
  needs_code_change: z.boolean(),
  suggested_repo_id: z.string().nullable(),
  confidence: z.number(),
  reasoning_summary: z.string(),
  suggested_next_step: z.string(),
});

/** Strict validation applied to whatever came back. Failure => needs_review, never a guess. */
export const triageResultSchema = triageModelOutput.extend({
  summary: z.string().min(1).max(300),
  affected_area: z.string().max(200),
  confidence: z.number().min(0).max(1),
  reasoning_summary: z.string().max(1000),
  suggested_next_step: z.string().max(500),
});

export type TriageResult = z.infer<typeof triageResultSchema>;
