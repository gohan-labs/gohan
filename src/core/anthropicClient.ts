import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { ExtractArgs, ModelClient, ModelRole } from "./modelClient";
import type { AuditLog } from "./audit";
import { redactText } from "./redaction";

// Anthropic implementation of ModelClient. Uses messages.parse() + Zod-derived
// structured outputs (claude-api skill guidance), adaptive thinking, and prompt
// caching on the stable system prefix. Every request is redacted again as a net
// and written to the audit log BEFORE being sent.

export interface AnthropicConfig {
  /** For M0: a single model id used for BOTH roles. */
  m0Model?: string;
  coachModel?: string;
  bulkModel?: string;
  apiKey?: string;
}

export class AnthropicClient implements ModelClient {
  private client: Anthropic;
  private audit: AuditLog;
  private models: Record<ModelRole, string>;

  constructor(audit: AuditLog, cfg: AnthropicConfig = {}) {
    const apiKey = cfg.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error(
        "ANTHROPIC_API_KEY is not set. Add it to .env (see .env.example) before running grounding.",
      );
    }
    this.client = new Anthropic({ apiKey });
    this.audit = audit;
    // M0: one configured model wins for both roles.
    const m0 = cfg.m0Model ?? process.env.MODEL_M0;
    this.models = {
      coach: m0 ?? cfg.coachModel ?? process.env.MODEL_COACH ?? "claude-opus-4-8",
      bulk: m0 ?? cfg.bulkModel ?? process.env.MODEL_BULK ?? "claude-haiku-4-5",
    };
  }

  modelFor(role: ModelRole): string {
    return this.models[role];
  }

  async extract<T>(role: ModelRole, args: ExtractArgs<T>): Promise<T> {
    const model = this.models[role];

    // Defense in depth: redact again right before sending. Inputs should already
    // be redacted excerpts, but this guarantees the prompt + audit log are clean.
    const system = redactText(args.system);
    const user = redactText(args.user);
    const redactionTotals = [...system.redactions, ...user.redactions];

    this.audit.request({
      role,
      model,
      topic: args.topic ?? null,
      system: system.redacted,
      user: user.redacted,
      redactions: redactionTotals,
    });

    const response = await this.client.messages.parse({
      model,
      max_tokens: args.maxTokens ?? 16000,
      thinking: { type: "adaptive" },
      system: [
        { type: "text", text: system.redacted, cache_control: { type: "ephemeral" } },
      ],
      messages: [{ role: "user", content: user.redacted }],
      output_config: { format: zodOutputFormat(args.schema) },
    });

    const parsed = response.parsed_output as T | null;
    if (parsed == null) {
      throw new Error(
        `Model returned no parseable structured output for "${args.label}" (stop_reason=${response.stop_reason}).`,
      );
    }
    return parsed;
  }
}
