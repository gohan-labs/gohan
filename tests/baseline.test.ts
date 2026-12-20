import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BaselineStore, classify, jarvisSessionJobs, weekReport } from "../src/core/baseline";

// The baseline week (PLAN_DOCS §7 #2b): a fixed job taxonomy, the author's tally, a weekly share.

test("fixed taxonomy: 查/记/约/写/回, practice and permission answers are 其他", () => {
  assert.equal(classify("帮我找一下上传那个问题"), "查");
  assert.equal(classify("我今天在 trip-plan-toolkit 做了什么"), "查");
  assert.equal(classify("记住我喜欢早上练口语"), "记");
  assert.equal(classify("明天下午三点和 Grace 开个会"), "约");
  assert.equal(classify("帮我起草一封感谢信"), "写");
  assert.equal(classify("帮我回复一下 Imani"), "回");
  assert.equal(classify("（练习结束：…）"), "其他");
  assert.equal(classify("我们练一下口语"), "其他");
});

test("tally + log → weekly share per job and overall; never below zero", async () => {
  process.env.TZ = "Europe/London";
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "base-"));
  const store = new BaselineStore(path.join(dir, "baseline"));
  const today = new Date().toLocaleDateString("sv-SE");
  await store.bump(today, "查", 1); await store.bump(today, "查", 1); await store.bump(today, "约", 1);
  await store.bump(today, "回", -1);
  assert.equal((await store.get(today)).counts.回, 0);
  await assert.rejects(store.bump(today, "x", 1));
  await fs.mkdir(path.join(dir, "assistant"), { recursive: true });
  const at = new Date().toISOString();
  await fs.writeFile(path.join(dir, "assistant", `${at.slice(0, 10)}.jsonl`), [
    { at, role: "user", text: "帮我找一下上传的问题" }, { at, role: "assistant", text: "找到了" }, { at, role: "user", text: "记住我喜欢中文" },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  const r = await weekReport(dir, today);
  assert.deepEqual(r.share.查, { jarvis: 1, elsewhere: 2, pct: 33 });
  assert.deepEqual(r.share.记, { jarvis: 1, elsewhere: 0, pct: 100 });
  assert.deepEqual(r.share.all, { jarvis: 2, elsewhere: 3, pct: 40 });
  assert.equal(r.days.length, 7);
});

test("Jarvis jobs per SESSION (RFC-007 R1): turns ≤ 5 min apart are one job, its first non-其他 turn decides", async () => {
  process.env.TZ = "Europe/London";
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "base-"));
  const t = (hm: string) => `2026-11-02T${hm}:00.000Z`;
  await fs.writeFile(path.join(dir, "2026-11-02.jsonl"), [
    { at: t("09:00"), role: "user", text: "帮我找一下上传的问题" }, // 查 …
    { at: t("09:03"), role: "user", text: "记住这个" }, //          … same session
    { at: t("09:30"), role: "user", text: "我们练一下口语" }, //    其他 first …
    { at: t("09:31"), role: "user", text: "帮我回复一下 Imani" }, // … then 回 decides
    { at: t("11:00"), role: "user", text: "你好" }, //               其他 only
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  assert.deepEqual(await jarvisSessionJobs(dir, "2026-11-02"), { 查: 1, 记: 0, 约: 0, 写: 0, 回: 1, 其他: 1 });
});
