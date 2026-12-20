import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGoogle, relinkGoogle, type GoogleBundle, type GoogleDeps } from "../src/server/services";
import { SCOPE_CAL, SCOPE_DRIVE_FILE, SCOPE_DRIVE_READ, SCOPE_GMAIL_READ, SCOPE_GMAIL_SEND } from "../src/core/google";

// PLAN_IMPROVE §13.5 (F20) — relink rebuilds EVERY Google transport (calendar, Gmail, Drive read / export) and swaps them
// in at once; a failed build keeps the old bundle. Before: relink rebuilt calendar + Gmail only, Drive kept the old grant.
const ALL = [SCOPE_CAL, SCOPE_GMAIL_READ, SCOPE_GMAIL_SEND, SCOPE_DRIVE_READ, SCOPE_DRIVE_FILE].join(" ");
function world() {
  const w = { grant: { refresh_token: "r", email: "me@x", scope: ALL, linkedAt: "t0" } as any, generation: 1, failBuild: false };
  const deps: GoogleDeps = {
    readGrant: async () => { if (w.failBuild) throw new Error("keychain locked"); return w.grant; },
    makeAuth: () => { const gen = w.generation; return { accessToken: async () => `token-${gen}` } as any; },
    makeApi: (auth) => ({ auth } as any),
    makeDrive: (token) => ({ token } as any),
  };
  return { w, deps };
}
const token = async (t: any) => t.token();

test("relink: every transport — including Drive read AND export — uses the NEW grant afterwards", async () => {
  const { w, deps } = world();
  let cur: GoogleBundle = await buildGoogle(deps);
  assert.equal(await token(cur.driveR), "token-1");
  await relinkGoogle({ link: async () => { w.generation = 2; }, build: () => buildGoogle(deps), swap: (b) => { cur = b; } });
  assert.equal(await (cur.gcal as any).auth.accessToken(), "token-2");
  assert.equal(await (cur.gmail as any).auth.accessToken(), "token-2");
  assert.equal(await token(cur.driveR), "token-2", "Drive read follows the relink (F20)");
  assert.equal(await token(cur.driveW), "token-2", "Drive export follows the relink (F20)");
});

test("a removed box drops its capability; a failed build keeps the old bundle (never a half-swapped state)", async () => {
  const { w, deps } = world();
  let cur: GoogleBundle = await buildGoogle(deps);
  w.grant = { ...w.grant, scope: [SCOPE_CAL, SCOPE_GMAIL_READ].join(" ") };
  await relinkGoogle({ link: async () => { w.generation = 2; }, build: () => buildGoogle(deps), swap: (b) => { cur = b; } });
  assert.ok(cur.gcal && cur.gmail);
  assert.equal(cur.driveR, null);
  assert.equal(cur.driveW, null);
  const before = cur;
  w.failBuild = true;
  await assert.rejects(relinkGoogle({ link: async () => { w.generation = 3; }, build: () => buildGoogle(deps), swap: (b) => { cur = b; } }));
  assert.equal(cur, before, "the old bundle stays");
});

test("not linked → an empty bundle (no grant, nothing usable)", async () => {
  const { w, deps } = world();
  w.grant = null;
  const b = await buildGoogle(deps);
  assert.deepEqual([b.grant, b.gcal, b.gmail, b.driveR, b.driveW], [null, null, null, null, null]);
});
