/** WP1b-2: background-only health checks. snapshot() is synchronous and does no I/O. */
export interface HealthLine {
  id: string; ok: boolean; level: "ok" | "warning" | "error" | "checking";
  line: string; action?: { label: string; href: string }; checkedAt?: string;
  schedule?: { installed: boolean; loaded: boolean; next: string };
  /** the nightly check only (61 step 4): why it isn't ok — "retry" = days waiting for a retry, which the pages already list */
  cause?: string;
}
export interface HealthCheck { id: string; ttlMs: number; run: () => Promise<Omit<HealthLine, "id" | "checkedAt">> }
export class Health {
  private cache = new Map<string, HealthLine>();
  private due = new Map<string, number>();
  private running = new Map<string, Promise<void>>();
  private generation = new Map<string, number>();
  private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly checks: HealthCheck[], private readonly now = Date.now) {}
  /** A connection/repair changed while a check may be running: never publish its stale result. */
  invalidate(ids: string[]) {
    for (const id of ids) { this.generation.set(id, (this.generation.get(id) ?? 0) + 1); this.cache.delete(id); this.due.delete(id); }
  }
  snapshot(): { ok: boolean; checking: boolean; checks: HealthLine[] } {
    const checks = this.checks.map((c) => ({ ...(this.cache.get(c.id) ?? { id: c.id, ok: false, level: "checking" as const, line: "正在检查" }) }));
    return { ok: checks.every((c) => c.ok), checking: checks.some((c) => c.level === "checking"), checks };
  }
  async refresh(force = false, ids?: string[]): Promise<void> {
    await Promise.all(this.checks.filter((c) => !ids || ids.includes(c.id)).map((c) => {
      const pending = this.running.get(c.id); if (pending) return pending;
      if (!force && (this.due.get(c.id) ?? 0) > this.now()) return;
      const generation = this.generation.get(c.id) ?? 0;
      const run = (async () => {
        let line: Omit<HealthLine, "id" | "checkedAt">;
        try { line = await c.run(); }
        catch { line = { ok: false, level: "error", line: "这项检查暂时没完成，请稍后重试", action: { label: "查看设置", href: "/connections#status" } }; }
        if ((this.generation.get(c.id) ?? 0) === generation) {
          this.cache.set(c.id, { ...line, id: c.id, checkedAt: new Date(this.now()).toISOString() });
          this.due.set(c.id, this.now() + c.ttlMs);
        }
      })().finally(() => this.running.delete(c.id));
      this.running.set(c.id, run); return run;
    }));
  }
  start() {
    if (this.timer) return;
    // Timer callback, never a request handler: a cold GET remains a pure cache read.
    this.timer = setInterval(() => { void this.refresh(); }, 1000); this.timer.unref();
  }
  stop() { clearInterval(this.timer); this.timer = undefined; }
}
export const healthy = (line: string) => ({ ok: true, level: "ok" as const, line });
export const unhealthy = (line: string, href = "/connections#status", label = "查看设置") => ({ ok: false, level: "error" as const, line, action: { label, href } });
