import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "../src/core/actions";
import { ActionService, type Outcome } from "../src/core/actionService";
import { CalendarRecords, calendarConnector, reconcileCalendar } from "../src/core/gcalActions";

// PLAN_IMPROVE §12.5 (1.3, F14) — an event whose create may have happened is never created twice: the intent is written
// before the POST, an ambiguous error re-POSTs ONCE with the same id (409 + our jarvisId = it existed), otherwise unknown;
// an unresolved intent blocks a same-title card; remote success is recorded before Meet polling / local bookkeeping.
const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
type Step = "ok" | "acceptThenDrop" | "drop" | "503" | "400" | "refused";
function fake(steps: Step[]) {
  const events = new Map<string, any>();
  const posts: string[] = [];
  const api = {
    async call(method: string, p: string, o: any = {}) {
      if (method === "POST") {
        const id = o.body.id; posts.push(id);
        const step = steps.shift() ?? "ok";
        if (step === "refused") throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
        if (step === "drop") throw timeout();
        if (step === "400") return { status: 400, json: { error: { message: "bad" } } };
        if (step === "503") return { status: 503, json: null };
        if (events.has(id)) return { status: 409, json: { error: { message: "duplicate" } } };
        const ev = { ...o.body, etag: '"e1"', htmlLink: "https://calendar.google.com/x", iCalUID: id + "@google.com", status: "confirmed" };
        events.set(id, ev);
        if (step === "acceptThenDrop") throw timeout();
        return { status: 200, json: ev };
      }
      const m = /events\/([0-9a-v]+)$/.exec(p);
      if (method === "GET" && m) { const ev = events.get(m[1]!); return ev ? { status: 200, json: ev } : { status: 404, json: null }; }
      return { status: 500, json: null };
    },
  };
  return { api, events, posts };
}
async function setup(g: ReturnType<typeof fake>, o: { breakLedger?: boolean } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1c-"));
  const records = new CalendarRecords(path.join(dir, "google"));
  if (o.breakLedger) (records as any).addLedger = async () => { throw new Error("disk full"); };
  const reg = new Registry();
  reg.register(calendarConnector({ api: () => g.api as any, records, zone: () => "Europe/London", now: () => new Date("2026-10-30T12:00:00Z"), pollMs: 1 }));
  const sessions = new Sessions();
  const svc = new ActionService(reg, sessions, new ActionLog(path.join(dir, "a")), new AlwaysAllow(path.join(dir, "a", "always.json")));
  const out: Outcome[] = [];
  svc.onOutcome = (x) => out.push(x);
  const s = sessions.get(undefined);
  const card = async (title = "给房东打电话") => { const p = await svc.propose(s, "calendar_create", { title, date: "2026-10-31", start: "14:00", end: "", minutes: 0, all_day: false, attendees: [], meet: false, description: "" }, { utterance: `明天下午两点提醒我${title}` }); return (p as any).view; };
  return { dir, records, svc, s, card, out };
}

test("accept-then-drop → the same id is POSTed once more → 409 + our jarvisId → created: exactly ONE event, with its undo", async () => {
  const g = fake(["acceptThenDrop"]);
  const e = await setup(g);
  const v = await e.card();
  const r = await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.equal(g.events.size, 1);
  assert.equal(g.posts.length, 2);
  assert.equal(g.posts[0], g.posts[1], "the same id both times");
  assert.ok(r.execution, "an undo handle");
  assert.deepEqual(e.out.map((x) => x.state), ["executed"]);
});

test("5xx → same-id re-POST → created once", async () => {
  const g = fake(["503"]);
  const e = await setup(g);
  const v = await e.card();
  await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.equal(g.events.size, 1);
});

test("the re-POST fails too → UNKNOWN (not 'failed'); the intent stays open; a new card with the same title + time is refused", async () => {
  const g = fake(["drop", "drop"]);
  const e = await setup(g);
  const v = await e.card();
  await assert.rejects(e.svc.confirm(v.id, v.hash, e.s.id));
  assert.deepEqual(e.out.map((x) => x.state), ["unknown"]);
  await assert.rejects(e.card(), /可能已经建过/);
  const other = await e.card("交房租"); // a different reminder is fine
  assert.ok(other);
});

test("a definite refusal (400) or a refused connection → failed, no second POST", async () => {
  for (const st of ["400", "refused"] as Step[]) {
    const g = fake([st]);
    const e = await setup(g);
    const v = await e.card();
    await assert.rejects(e.svc.confirm(v.id, v.hash, e.s.id));
    assert.equal(g.posts.length, 1, st);
    assert.deepEqual(e.out.map((x) => x.state), ["failed"], st);
    assert.ok(await e.card(), `${st}: a new card is allowed`);
  }
});

test("a failure AFTER the remote success (local ledger write) still returns the receipt and undo; recovery finishes the bookkeeping", async () => {
  const g = fake(["ok"]);
  const e = await setup(g, { breakLedger: true });
  const v = await e.card();
  const r = await e.svc.confirm(v.id, v.hash, e.s.id);
  assert.ok(r.execution);
  assert.deepEqual(e.out.map((x) => x.state), ["executed"]);
  const fresh = new CalendarRecords(path.join(e.dir, "google"));
  await reconcileCalendar(fresh, g.api as any);
  assert.equal((await fresh.ledger()).length, 1, "the nightly's ledger entry added by recovery");
});

test("restart with an open intent: found by its id → created (ledger); not found → unknown, and it blocks a same-title card until 已查看", async () => {
  const g = fake(["ok"]);
  const e = await setup(g);
  const v = await e.card();
  await e.svc.confirm(v.id, v.hash, e.s.id);
  const id = [...g.events.keys()][0]!;
  await e.records.addIntent({ op: "open", id, title: "给房东打电话", start: "2026-10-31T14:00:00+00:00", at: new Date().toISOString() }); // as if the close line was lost
  await e.records.addIntent({ op: "open", id: "x0000000000000000000000000ghost", title: "看牙", start: "2026-11-02T09:00:00+00:00", at: new Date().toISOString() });
  const r = await reconcileCalendar(e.records, g.api as any);
  assert.deepEqual(r, { created: 1, unknown: 1 });
  const open = await e.records.openIntents();
  assert.deepEqual(open.map((x) => x.title), ["看牙"]);
  await e.records.resolveIntent("x0000000000000000000000000ghost", "checked");
  assert.deepEqual(await e.records.openIntents(), []);
});
