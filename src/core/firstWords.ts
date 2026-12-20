import { promises as fs } from "node:fs";
import path from "node:path";
import { isExampleLine } from "./examples";

// docs/gohan/47 §1.1 step 3 「说第一句话」: done when the conversation records (data/assistant/YYYY-MM-DD.jsonl, written
// by Assistant.log for every turn) hold at least one user turn with words in it, today or on an earlier day. The files are
// named by the UTC date (Assistant.log: toISOString), so "today" is compared in UTC too (47 review S2-4: a UTC-5 user at
// 20:00 local writes into tomorrow's file). Files dated after that are ignored (a clock moved back must not count a turn
// "from the future"). Newest first; stops at the first
// hit, and only parses lines that mention a user role. A record that can't be read counts as nothing, never as spoken.
export async function hasSpoken(logDir: string, now: Date = new Date()): Promise<boolean> {
  const today = now.toISOString().slice(0, 10); // UTC, like the file names
  const days = (await fs.readdir(logDir).catch(() => [] as string[]))
    .filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n) && n.slice(0, 10) <= today).sort().reverse();
  for (const n of days) {
    const text = await fs.readFile(path.join(logDir, n), "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!/"role"\s*:\s*"user"/.test(line)) continue;
      try {
        const r = JSON.parse(line);
        if (r && r.role === "user" && typeof r.text === "string" && r.text.trim() && !isExampleLine(r)) return true; // 61 step 3: a clicked example is not 「说过」
      } catch { /* a torn line: skip */ }
    }
  }
  return false;
}
