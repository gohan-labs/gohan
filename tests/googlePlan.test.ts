import { test } from "node:test";
import assert from "node:assert/strict";
import { planGoogle, openGoogleOp, type GoogleGate } from "../src/core/googlePlan";
import { ITEM_SCOPES, SCOPE_CAL, SCOPE_DRIVE_READ, SCOPE_DRIVE_FILE } from "../src/core/google";

const CAL = SCOPE_CAL, GMAIL = ITEM_SCOPES.gmail, DRIVE = ITEM_SCOPES.drive;

const ctx = (have: string[] | null, needs: string[] | null = null, off = false) => ({ off, have: have as any, needs: needs as any });

test("S1 (21 §18.1): relink with nothing connected and nothing pending asks for NOTHING — she chooses on the card", () => {
  const p = planGoogle("relink", {}, ctx(null));
  assert.equal(p.ok, false, "must not fall back to all three items");
  assert.equal((p as any).status, 409);
});

test("relink renews exactly what she has, or what she kept after a removal that didn't finish", () => {
  assert.deepEqual(planGoogle("relink", {}, { ...ctx(["calendar"]), scope: `openid ${CAL}` }), { ok: true, kind: "link", items: ["calendar"], includeGranted: false, ask: [CAL], allow: [CAL] });
  assert.deepEqual(planGoogle("relink", {}, ctx(null, ["gmail", "drive"])), { ok: true, kind: "link", items: ["gmail", "drive"], includeGranted: false, ask: [...GMAIL, ...DRIVE], allow: [...GMAIL, ...DRIVE] }, "needs: nothing stored any more — asked afresh");
});

test("a data copy refuses every operation, relink included", () => {
  for (const op of ["relink", "add", "remove", "set"] as const) assert.equal(planGoogle(op, { item: "gmail", items: ["gmail"] }, ctx(["calendar"], null, true)).ok, false, op);
});

test("add: one authorization for the items she ticked (Google keeps what she has) — never anything she didn't tick", () => {
  assert.deepEqual(planGoogle("add", { items: ["gmail", "drive"] }, ctx(null)), { ok: true, kind: "link", items: ["gmail", "drive"], includeGranted: false, ask: [...GMAIL, ...DRIVE], allow: [...GMAIL, ...DRIVE] });
  assert.deepEqual(planGoogle("add", { items: ["drive"] }, { ...ctx(["calendar"]), scope: `openid ${CAL}` }), { ok: true, kind: "link", items: ["drive"], includeGranted: true, ask: DRIVE, allow: [...DRIVE, CAL] });
  assert.deepEqual(planGoogle("add", { item: "gmail" }, ctx(null)), { ok: true, kind: "link", items: ["gmail"], includeGranted: false, ask: GMAIL, allow: GMAIL }, "the single item still works");
  assert.deepEqual(planGoogle("add", { items: ["gmail", "gmail"] }, ctx(null)), { ok: true, kind: "link", items: ["gmail"], includeGranted: false, ask: GMAIL, allow: GMAIL }, "duplicates dropped");
});

test("add refuses: a string, an empty list, an unknown item, both item and items, too many, all already granted", () => {
  for (const body of [{ items: "gmail,drive" }, { items: [] }, { items: ["gmail", "contacts"] }, { item: "gmail", items: ["drive"] }, { items: ["gmail", "calendar", "drive", "gmail"] }, { item: "contacts" }, {}])
    assert.equal(planGoogle("add", body, ctx(null)).ok, false, JSON.stringify(body));
  const all = planGoogle("add", { items: ["calendar"] }, ctx(["calendar", "drive"]));
  assert.equal(all.ok, false);
  assert.equal((all as any).status, 409);
});

test("set: the exact target after one revoke; only when something goes away; a swap (gmail → calendar) is one step", () => {
  assert.deepEqual(planGoogle("set", { items: ["calendar"] }, { ...ctx(["gmail", "calendar", "drive"]), scope: `openid ${CAL}` }), { ok: true, kind: "replace", target: ["calendar"], scopes: [CAL] });
  assert.deepEqual(planGoogle("set", { items: ["calendar"] }, ctx(["gmail"])), { ok: true, kind: "replace", target: ["calendar"], scopes: [CAL] }, "a new item in a swap: all of its scopes");
  assert.deepEqual(planGoogle("set", { items: [] }, ctx(["gmail"])), { ok: true, kind: "replace", target: [], scopes: [] }, "empty = disconnect");
  assert.equal(planGoogle("set", { items: ["gmail", "drive"] }, ctx(["gmail"])).ok, false, "pure addition goes through add");
  assert.equal(planGoogle("set", { items: ["calendar"] }, ctx(null)).ok, false, "nothing connected");
  assert.equal(planGoogle("set", { items: "calendar" }, ctx(["gmail"])).ok, false, "must be a list");
});

test("remove keeps the existing single-item call: the rest, after one revoke", () => {
  assert.deepEqual(planGoogle("remove", { item: "gmail" }, { ...ctx(["gmail", "drive"]), scope: `openid ${SCOPE_DRIVE_READ}` }), { ok: true, kind: "replace", target: ["drive"], scopes: [SCOPE_DRIVE_READ] });
  assert.equal(planGoogle("remove", { item: "gmail" }, ctx(null)).ok, false);
});

test("S1-1 (21 §18.2): a first connection never asks Google to fold in old grants; adding to what she has does", () => {
  for (const have of [null, []] as const) {
    const p = planGoogle("add", { items: ["calendar"] }, ctx(have as any));
    assert.equal((p as any).includeGranted, false, `nothing connected (${JSON.stringify(have)}): no include_granted_scopes`);
  }
  assert.equal((planGoogle("add", { items: ["gmail"] }, ctx(["calendar"])) as any).includeGranted, true);
});

test("S2-2 (21 §18.2): the slot is taken before the body is read — a second request while the first reads its body is turned away", async () => {
  const gate: GoogleGate = { busy: false };
  let release!: (s: string) => void;
  const first = openGoogleOp(gate, "add", () => new Promise<string>((r) => { release = r; }), () => ctx(null));
  const second = await openGoogleOp(gate, "add", async () => JSON.stringify({ items: ["gmail"] }), () => ctx(null));
  assert.deepEqual(second, { status: "busy" }, "a double click must not start a second flow");
  release(JSON.stringify({ items: ["calendar"] }));
  assert.equal((await first).status, "go");
  assert.equal(gate.busy, true, "on go the caller owns the slot");
});

test("S2-1 (21 §18.2): a body that isn't a JSON object, a refusal or a throw gives the slot back", async () => {
  for (const raw of ["null", "5", '"x"', "[]", "{bad", "true"]) {
    const gate: GoogleGate = { busy: false };
    for (const op of ["relink", "add", "remove", "set"] as const) {
      const r = await openGoogleOp(gate, op, async () => raw, () => ctx(["calendar"]));
      assert.deepEqual(r, { status: "refused", code: 400, error: "bad request" }, `${op} ${raw}`);
      assert.equal(gate.busy, false, `${op} ${raw}: slot released`);
    }
  }
  const gate: GoogleGate = { busy: false };
  assert.equal((await openGoogleOp(gate, "add", async () => "{}", () => ctx(null))).status, "refused");
  assert.equal(gate.busy, false, "a refusal releases");
  assert.equal((await openGoogleOp(gate, "add", async () => { throw new Error("socket closed"); }, () => ctx(null))).status, "refused", "a body that can't be read is a bad request");
  assert.equal(gate.busy, false, "a throw while reading releases");
  await assert.rejects(openGoogleOp(gate, "add", async () => "{}", () => { throw new Error("ctx"); }));
  assert.equal(gate.busy, false, "a throw while planning releases");
});

test("review S2 (21 §18.2): adding an item keeps ONLY the scopes she already has — a box she left unticked can't come back", () => {
  // she has 云端硬盘 with 导出到 Google 文档 (drive.file) unticked; now she adds 日历
  const p = planGoogle("add", { items: ["calendar"] }, { ...ctx(["drive"]), scope: `openid email ${SCOPE_DRIVE_READ}` }) as any;
  assert.deepEqual(p.items, ["calendar"], "Google is asked only for the new item");
  assert.equal(p.includeGranted, true);
  assert.ok(p.allow.includes(SCOPE_DRIVE_READ) && p.allow.includes(SCOPE_CAL));
  assert.ok(!p.allow.includes(SCOPE_DRIVE_FILE), "drive.file was not hers before — it may not be kept now");
});

test("review of 828706a S1 (21 §18.4): renewing and removing ask for — and keep — only the scopes she already has", () => {
  // 云端硬盘 with 导出到 Google 文档 (drive.file) left unticked: Google may approve drive.file it still remembers WITHOUT a box
  const her = { ...ctx(["drive", "calendar"]), scope: `openid email ${SCOPE_DRIVE_READ} ${SCOPE_CAL}` };
  const r = planGoogle("relink", {}, her) as any;
  assert.ok(!r.ask.includes(SCOPE_DRIVE_FILE) && !r.allow.includes(SCOPE_DRIVE_FILE), "relink must not ask for drive.file");
  assert.deepEqual(r.ask.sort(), [SCOPE_CAL, SCOPE_DRIVE_READ].sort());
  const rm = planGoogle("remove", { item: "calendar" }, her) as any;
  assert.deepEqual(rm.scopes, [SCOPE_DRIVE_READ], "after the revoke, only what she kept is asked for again");
});

test("review of e8437dd S3 (21 §18.4): after a removal that didn't finish, relink asks for what that removal was asking for", () => {
  const p = planGoogle("relink", {}, { ...ctx(null, ["drive"]), needScopes: [SCOPE_DRIVE_READ] }) as any;
  assert.deepEqual(p.ask, [SCOPE_DRIVE_READ], "not drive.file she had left unticked");
  assert.deepEqual(p.allow, [SCOPE_DRIVE_READ]);
  assert.deepEqual((planGoogle("relink", {}, ctx(null, ["drive"])) as any).ask, DRIVE, "nothing on record about the scopes: the items afresh");
});
