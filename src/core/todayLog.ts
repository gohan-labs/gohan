import { promises as fs } from "node:fs";
import path from "node:path";
import { addDays, GENERATED_AUTHOR_PREFIXES, localDay } from "./traces";
import { judgeLog } from "./onceReplies";
import { isExampleLine } from "./examples";
import { redactSecretShapes } from "./redaction";

// docs/gohan/49 §1.4 「看文字」: today's conversation, read back from the assistant's own log (assistant.ts writes
// data/assistant/<UTC date>.jsonl). Read only — nothing here writes, moves or repairs a file. A local day can span two
// UTC files, so D-1..D+1 are read and filtered to the local day (the same rule as traces.ts assistantSource); earlier
// files only for the conversations that began before (onceReplies.ts judgeLog).
// Only what the page shows leaves: the time, who spoke, the words and how a reply ended. Internal fields (conversation
// id, read projects, mail searches, taint) never do.
// 49 §5 (coordinator, 11-30) and the independent review of 8018ea6: replies that may hold a project the author allowed
// only once ("只这一次") are not shown — one plain line stands in for each. The rule is shared with the nightly
// (onceReplies.ts, docs/gohan/50 §2.2). `granted` here = allowed for good (grantedProjects); the nightly's is stricter
// (memory on) — see onceReplies.ts.

export const TODAY_MAX_TURNS = 200;
export const ONCE_LINE = "这条回复用了只允许读一次的项目内容，不再显示";

export interface TodayTurn { at: string; role: "user" | "assistant"; text: string; status?: "failed" | "timeout" | "stopped" | "once" }

/** `granted` = the projects the author allowed for good (consent records); a reply that read any other project is hidden. */
export async function readToday(logDir: string, today: string, granted: Set<string>): Promise<{ date: string; turns: TodayTurn[] }> {
  const readDay = async (d: string) => {
    const raw = await fs.readFile(path.join(logDir, `${d}.jsonl`), "utf8").catch((e) => { if (e?.code === "ENOENT") return ""; throw e; });
    const out: any[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; } // a torn last line is skipped, never repaired
      if (!e || typeof e !== "object" || (e.role !== "user" && e.role !== "assistant")) continue;
      if (typeof e.at !== "string" || !Number.isFinite(Date.parse(e.at))) continue;
      out.push(e); // judged even without text (50: a reply with no words still marks its conversation)
    }
    return out;
  };
  // time order from where each conversation began (even days before), so its earlier lines are seen first (50 I1)
  const { lines: entries, hidden } = await judgeLog(today, granted, readDay);
  const turns: TodayTurn[] = [];
  entries.forEach((e: any, i) => {
    if (localDay(e.at) !== today || typeof e.text !== "string" || !e.text) return;
    if (hidden[i]) { turns.push({ at: e.at, role: "assistant", text: ONCE_LINE, status: "once" }); return; }
    const status = e.role !== "assistant" ? undefined : e.failed ? "failed" : e.timeout ? "timeout" : e.stopped ? "stopped" : undefined;
    turns.push({ at: e.at, role: e.role, text: e.text, ...(status ? { status } : {}) });
  });
  return { date: today, turns: turns.slice(-TODAY_MAX_TURNS) };
}

// docs/gohan/57 §2 (1c): a new conversation carries what the AUTHOR said earlier today in OTHER conversations — their own
// words only, never Gohan's replies (§2.1: a carried reply could launder a memory-off project into the nightly, or
// private text past readPrivate). Read only, today only, the current conversation left out (its line is already logged).
// Capped: the newest EARLIER_MAX_LINES lines and EARLIER_MAX_CHARS characters (code points); the oldest go first. A newest
// line longer than the cap alone is cut to its last part ("…" + the end, EARLIER_MAX_CHARS in all) and carried by itself.
export const EARLIER_MAX_LINES = 20;
export const EARLIER_MAX_CHARS = 1500;

export async function readAuthorEarlier(logDir: string, today: string, excludeConversationId: string): Promise<{ at: string; text: string }[]> {
  const found: { at: string; text: string }[] = [];
  // a local day spans up to three UTC-named files (the writer names files by the UTC date — assistant.ts log())
  for (const d of [addDays(today, -1), today, addDays(today, 1)]) {
    const raw = await fs.readFile(path.join(logDir, `${d}.jsonl`), "utf8").catch((e) => { if (e?.code === "ENOENT") return ""; throw e; });
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; } // a torn line is skipped
      if (!e || typeof e !== "object" || e.role !== "user") continue; // the author's words only
      if (e.conversationId === excludeConversationId) continue;
      if (isExampleLine(e)) continue; // 61 step 3: a home-page example is not the author's own words
      if (typeof e.text === "string" && GENERATED_AUTHOR_PREFIXES.some((g) => e.text.startsWith(g))) continue; // review S2-1: sentences the page/server wrote for the author
      if (typeof e.text !== "string" || !e.text.trim() || typeof e.at !== "string" || !Number.isFinite(Date.parse(e.at))) continue;
      if (localDay(e.at) !== today) continue;
      found.push({ at: e.at, text: redactSecretShapes(e.text.replace(/\s+/g, " ").trim()) });
    }
  }
  found.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const kept: { at: string; text: string }[] = [];
  let chars = 0;
  for (let i = found.length - 1; i >= 0 && kept.length < EARLIER_MAX_LINES; i--) {
    const n = [...found[i]!.text].length;
    if (chars + n > EARLIER_MAX_CHARS) {
      // coordinator 12-01: the newest line alone too long → its last part, starting with "…" (1500 in all), nothing else
      if (!kept.length) kept.push({ at: found[i]!.at, text: "…" + [...found[i]!.text].slice(-(EARLIER_MAX_CHARS - 1)).join("") });
      break; // from here back is older: dropped
    }
    chars += n;
    kept.unshift(found[i]!);
  }
  return kept;
}
