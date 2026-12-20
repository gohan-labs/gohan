import { promises as fs } from "node:fs";
import path from "node:path";

// "Exactly what was sent" audit log (M0 safety requirement). Every model request
// is appended here as JSONL BEFORE it leaves the process, so the full prompt
// (already redacted) can be eyeballed on the first real run. Privacy depends on
// the fact that prompts are assembled only from redacted excerpts.

export interface AuditEntry {
  ts: string;
  kind: "model_request" | "skip" | "note";
  role?: string;
  model?: string;
  topic?: string | null;
  system?: string;
  user?: string;
  redactions?: { reason: string; count: number }[];
  approxChars?: number;
  detail?: string;
}

export class AuditLog {
  private readonly file: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(dir: string, label: string) {
    const stamp = label.replace(/[^a-zA-Z0-9_-]/g, "-");
    this.file = path.join(dir, `audit-${stamp}.jsonl`);
  }

  filePath(): string {
    return this.file;
  }

  private append(entry: AuditEntry): void {
    const line = JSON.stringify(entry) + "\n";
    this.queue = this.queue.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.appendFile(this.file, line, "utf8");
    });
  }

  request(e: Omit<AuditEntry, "ts" | "kind">): void {
    this.append({
      ts: new Date().toISOString(),
      kind: "model_request",
      ...e,
      approxChars: (e.system?.length ?? 0) + (e.user?.length ?? 0),
    });
  }

  note(detail: string): void {
    this.append({ ts: new Date().toISOString(), kind: "note", detail });
  }

  /** Wait for all queued writes to flush. */
  async flush(): Promise<void> {
    await this.queue;
  }

  async read(): Promise<AuditEntry[]> {
    try {
      const text = await fs.readFile(this.file, "utf8");
      return text
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as AuditEntry);
    } catch {
      return [];
    }
  }
}
