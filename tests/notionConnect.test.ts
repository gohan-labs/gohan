import { test } from "node:test";
import assert from "node:assert/strict";
import { connectNotion } from "../src/core/notionConnect";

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
