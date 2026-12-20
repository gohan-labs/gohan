import { randomBytes } from "node:crypto";

// PLAN_RELIABILITY §2.2 — what the server tells the model with the author's NEXT message (a finished Claude Code
// task, a mail that went / didn't go, a search the author confirmed). One helper, one policy:
// - a finished task's notice is never pushed out by other notices (cap 10);
// - a task's progress update replaces that task's previous update; other notices keep the last 5;
// - a turn only READS a snapshot; the notices are removed when the turn COMMITS (failed / stopped turns keep them);
// - a notice that rode 2 failed turns in a row is dropped (a "poison" notice must not break every later turn).

export type InboxKind = "task_done" | "task_update" | "other" | "outcome";
export interface InboxNote {
  id: string;
  kind: InboxKind;
  text: string;
  /** task ids this notice is about — they feed the STATE line / claim guard (`changeIds`) */
  tasks?: string[];
  /** 0.3 outcome notices: the card id — a newer outcome of the same card replaces the older one */
  key?: string;
  tries: number;
}
interface HasInbox { inbox?: InboxNote[] }

export const INBOX_CAP = { task_done: 10, task_update: 10, other: 5, outcome: 12 } as const;
/** Above the largest notice today (agent results are cut at 6000 chars upstream) — a backstop, not a summary. */
export const NOTE_MAX = 8000;
export const POISON_TRIES = 2;

/** Returns how many notices were pushed out (never yet seen by a committed turn). */
export function pushInbox(s: HasInbox, kind: InboxKind, text: string, tasks: string[] = [], key?: string): number {
  const task = tasks[0];
  const list = (s.inbox ??= []);
  if (kind === "task_update" && task) {
    const i = list.findIndex((n) => n.kind === "task_update" && n.tasks?.[0] === task);
    if (i >= 0) list.splice(i, 1);
  }
  if (kind === "outcome" && key) { // coalesced per card: the latest state wins (held → sent is one line)
    const i = list.findIndex((n) => n.kind === "outcome" && n.key === key);
    if (i >= 0) list.splice(i, 1);
  }
  list.push({ id: "n_" + randomBytes(6).toString("hex"), kind, text: text.length > NOTE_MAX ? text.slice(0, NOTE_MAX) + "…（截断）" : text, ...(tasks.length ? { tasks: [...tasks] } : {}), ...(key ? { key } : {}), tries: 0 });
  let dropped = 0;
  for (const k of ["task_done", "task_update", "other", "outcome"] as const) {
    let over = list.filter((n) => n.kind === k).length - INBOX_CAP[k];
    while (over-- > 0) { list.splice(list.findIndex((n) => n.kind === k), 1); dropped++; }
  }
  return dropped;
}

/** What a turn hands the model — a copy; nothing is removed yet. */
export function snapshotInbox(s: HasInbox): InboxNote[] {
  return [...(s.inbox ?? [])];
}

/** The turn committed: remove exactly what it consumed (notices that arrived meanwhile stay). */
export function commitInbox(s: HasInbox, snap: InboxNote[]) {
  if (!snap.length || !s.inbox) return;
  const used = new Set(snap.map((n) => n.id));
  s.inbox = s.inbox.filter((n) => !used.has(n.id));
}

/** The turn failed or was stopped: the notices stay; one that has now failed POISON_TRIES times is dropped. */
export function failInbox(s: HasInbox, snap: InboxNote[]): InboxNote[] {
  if (!snap.length || !s.inbox) return [];
  const ids = new Set(snap.map((n) => n.id));
  const poisoned: InboxNote[] = [];
  s.inbox = s.inbox.filter((n) => {
    if (!ids.has(n.id)) return true;
    n.tries++;
    if (n.tries >= POISON_TRIES) { poisoned.push(n); return false; }
    return true;
  });
  return poisoned;
}
