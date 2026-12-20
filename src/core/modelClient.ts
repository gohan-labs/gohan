import type { ZodType } from "zod/v4";

// ModelRole is JUST AN INTERFACE for M0 (brief §15.5): a seam so a cheap model
// (bulk: scan/rank/summarize) and a strong model (coach: explanation/coaching)
// can diverge later. M0 wires BOTH roles to one configured model — NO routing,
// NO cost-accounting, NO scheduling.

export type ModelRole = "bulk" | "coach";

export interface ExtractArgs<T> {
  system: string;
  user: string;
  schema: ZodType<T>;
  /** Caller-facing label for the audit log + structured-output schema name. */
  label: string;
  topic?: string | null;
  maxTokens?: number;
}

export interface ModelClient {
  /** Structured JSON extraction validated against a Zod schema. */
  extract<T>(role: ModelRole, args: ExtractArgs<T>): Promise<T>;
  /** Which concrete model id a role resolves to (for manifests/audit). */
  modelFor(role: ModelRole): string;
}
