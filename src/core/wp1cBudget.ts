// USD per million tokens. Conservative cache accounting: all cache creation charged at 1h rate.
export const WP1C_PRICES = {
  "claude-opus-5-5": { input: 4, output: 20, write: 8, read: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, write: 4, read: 0.1 },
} as const;
export type BenchmarkModel = keyof typeof WP1C_PRICES;
export class ExperimentBudget {
  committedUsd = 0;
  uncertainUsd = 0;
  requests = 0;
  halted = false;
  constructor(readonly capUsd: number, initialCommittedUsd = 0) {
    if (!Number.isFinite(capUsd) || capUsd <= 0 || capUsd > 3) throw new Error("cap must be >0 and <=$3");
    if (!Number.isFinite(initialCommittedUsd) || initialCommittedUsd < 0 || initialCommittedUsd > capUsd) throw new Error("invalid prior spend");
    this.committedUsd = initialCommittedUsd;
  }
  reserve(model: BenchmarkModel, countedInput: number, maxOutput: number) {
    if (this.halted) throw new Error("budget halted");
    if (!Number.isSafeInteger(countedInput) || countedInput < 0 || !Number.isSafeInteger(maxOutput) || maxOutput < 1) throw new Error("invalid token bound");
    // Token counting is an estimate. Leave 10% + 1024 input tokens of headroom; fail before sending if too large.
    const inputBound = Math.ceil(countedInput * 1.1) + 1024;
    const price = WP1C_PRICES[model];
    const reserveUsd = (inputBound * price.write + maxOutput * price.output) / 1e6;
    if (this.committedUsd + this.uncertainUsd + reserveUsd > this.capUsd) { this.halted = true; throw new Error("experiment cost cap reached before request"); }
    this.requests++;
    this.uncertainUsd += reserveUsd;
    let settled = false;
    return { reserveUsd, settle: (u: { input_tokens: number; output_tokens: number; cache_creation_input_tokens?: number | null; cache_read_input_tokens?: number | null }) => {
      if (settled) throw new Error("request already settled");
      const ns = [u.input_tokens, u.output_tokens, u.cache_creation_input_tokens ?? 0, u.cache_read_input_tokens ?? 0];
      if (ns.some((n) => !Number.isSafeInteger(n) || n < 0)) { this.halted = true; throw new Error("invalid provider usage; reservation retained"); }
      const cost = (ns[0]! * price.input + ns[1]! * price.output + ns[2]! * price.write + ns[3]! * price.read) / 1e6;
      settled = true;
      this.uncertainUsd -= reserveUsd;
      this.committedUsd += cost;
      if (cost > reserveUsd) { this.halted = true; throw new Error("provider usage exceeded conservative reservation; experiment halted"); }
      return cost;
    } };
  }
}
