import { test } from "node:test";
import assert from "node:assert/strict";
import { connectNotion, disconnectNotion, NOTION_DELETE_FAILED, NOTION_STILL_CONNECTED } from "../src/core/notionConnect";

// docs/gohan/21 §18.2 S2-3: connecting Notion from the 设置 page — the token reaches the Keychain and nothing else.
const TOKEN = "ntn_canaryCANARY0123456789abcdef";

test("connected: the token is saved, and the response carries only connected + workspace", async () => {
  const saved: string[] = [];
  const r = await connectNotion(` ${TOKEN} `, { verify: async (t) => { assert.equal(t, TOKEN); return { workspace: "测试空间" }; }, save: async (t) => { saved.push(t); } });
  assert.deepEqual(r, { status: 200, body: { connected: true, workspace: "测试空间" } });
  assert.deepEqual(saved, [TOKEN]);
  assert.ok(!JSON.stringify(r).includes(TOKEN));
});

test("refused by Notion: nothing saved, and an error that quotes the token doesn't send it back", async () => {
  const saved: string[] = [];
  const r = await connectNotion(TOKEN, { verify: async (t) => { throw new Error(`401 for ${t}`); }, save: async (t) => { saved.push(t); } });
  assert.equal(r.status, 400);
  assert.ok(!JSON.stringify(r).includes(TOKEN), JSON.stringify(r));
  assert.match((r.body as any).error, /Notion 不接受这个令牌/);
  assert.deepEqual(saved, []);
});

test("not a Notion token: refused before anything is sent to Notion or saved", async () => {
  for (const raw of [undefined, "", "sk-abc", "ntn_short", { token: TOKEN }]) {
    let called = false;
    const r = await connectNotion(raw, { verify: async () => { called = true; return {}; }, save: async () => { called = true; } });
    assert.equal(r.status, 400, String(raw));
    assert.equal(called, false, String(raw));
  }
});

test("70 A6: disconnect — a failed Keychain delete is reported and nothing is reset or reloaded; a reload that finds the token again is reported too", async () => {
  let conn = true, cleared = 0, reloaded = 0;
  const failing = await disconnectNotion({ remove: async () => { throw new Error("keychain delete failed: -25244"); }, clear: () => { cleared++; conn = false; }, reload: async () => { reloaded++; conn = true; }, connected: () => conn });
  assert.deepEqual(failing, { status: 500, body: { connected: true, error: NOTION_DELETE_FAILED } });
  assert.equal(cleared, 0, "the live connection is left as it is (it IS still connected)");
  assert.equal(reloaded, 0);
  // the delete "worked" but the reload still finds a token → the answer follows the reload
  const back = await disconnectNotion({ remove: async () => {}, clear: () => { conn = false; }, reload: async () => { conn = true; }, connected: () => conn });
  assert.deepEqual(back, { status: 500, body: { connected: true, error: NOTION_STILL_CONNECTED } });
  // the normal case
  const ok = await disconnectNotion({ remove: async () => {}, clear: () => { conn = false; }, reload: async () => {}, connected: () => conn });
  assert.deepEqual(ok, { status: 200, body: { connected: false } });
  // a data copy (no Keychain): only the in-memory connection is cleared
  conn = true;
  assert.deepEqual(await disconnectNotion({ clear: () => { conn = false; }, connected: () => conn }), { status: 200, body: { connected: false } });
});

test("70 A14: the settings page no longer calls Notion read-only — it names the export that writes pages", async () => {
  const { readFileSync } = await import("node:fs");
  const js = readFileSync(new URL("../src/web/connections.js", import.meta.url), "utf8");
  const notion = js.slice(js.indexOf("async function renderNotion"), js.indexOf("box.replaceChildren(...nodes)", js.indexOf("async function renderNotion")));
  assert.ok(notion.length > 200, "found renderNotion");
  assert.doesNotMatch(notion, /只读/, "no 只读 in the Notion card");
  assert.match(notion, /· 读取和导出/);
  assert.match(notion, /导出到 Notion 时，它会新建页面/);
  assert.match(notion, /每篇文档第一次导出都会先问你/);
});
