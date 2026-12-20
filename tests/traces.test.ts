import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  addDays, assistantSource, AUTHOR_LINES_FIRST, AUTHOR_LINES_LATE, GENERATED_AUTHOR_PREFIXES, claudeCodeSource, collectDay, encodeProjectDir, gate, grantedProjects, localDay, mergeStored, type DayTraces,
} from "../src/core/traces";
import { NightlyPaths, buildSources, processDay, readJsonStrict, withLock, writeJsonAtomic, datesToScan } from "../src/core/nightly";

// M4.2 phase A acceptance (PLAN_M4_2.md §9): consent before any file is opened, local-day
// boundaries incl. DST, redaction in stored traces, source errors are failures (not quiet
// days), one-time grants never become traces, stored evidence never shrinks.

process.env.TZ = "Europe/London"; // DST ends 2026-10-25 01:00 UTC

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "nightly-"));
const line = (o: object) => JSON.stringify(o) + "\n";
const ask = (uuid: string, cwd: string, at: string, text: string) => line({ type: "user", uuid, cwd, timestamp: at, message: { role: "user", content: text } });
const reply = (uuid: string, cwd: string, at: string, text: string, extra: any[] = []) =>
  line({ type: "assistant", uuid, cwd, timestamp: at, message: { role: "assistant", content: [{ type: "text", text }, ...extra] } });

async function world() {
  const root = await tmp();
  const data = path.join(root, "data");
  const cc = path.join(root, "cc");
  const proj = (n: string) => path.join(root, "code", n);
  const consent = {
    [`proj:${proj("alpha")}`]: { granted: true, at: "x", label: "alpha", path: proj("alpha") },
    [`proj:${proj("beta")}`]: { granted: false, at: "x", label: "beta", path: proj("beta") },
  };
  await fs.mkdir(data, { recursive: true });
  await fs.writeFile(path.join(data, "consent.json"), JSON.stringify(consent));
  for (const n of ["alpha", "beta", "gamma"]) await fs.mkdir(proj(n), { recursive: true });
  // alpha (granted): a real session on 2026-10-28
  const a = path.join(cc, encodeProjectDir(proj("alpha")));
  await fs.mkdir(a, { recursive: true });
  await fs.writeFile(path.join(a, "s1.jsonl"),
    line({ type: "ai-title", aiTitle: "Fix upload port" }) +
    ask("u1", proj("alpha"), "2026-10-28T09:00:00Z", "the upload port is wrong, key sk-abcdefghijklmnopqrstuvwxyz123456") +
    reply("r1", proj("alpha"), "2026-10-28T09:01:00Z", "Found it", [{ type: "tool_use", name: "Edit", input: { file_path: path.join(proj("alpha"), "src/up.ts") } }]) +
    ask("u2", proj("alpha"), "2026-10-28T09:05:00Z", "now add a test") +
    line({ type: "user", uuid: "m1", cwd: proj("alpha"), timestamp: "2026-10-28T09:06:00Z", isMeta: true, message: { content: "META-ENTRY" } }) +
    ask("u3", proj("alpha"), "2026-10-29T10:00:00Z", "next day"));
  // beta (DENIED) and gamma (UNDECIDED): unreadable — opening them at all would be an error
  for (const n of ["beta", "gamma"]) {
    const d = path.join(cc, encodeProjectDir(proj(n)));
    await fs.mkdir(d, { recursive: true });
    await fs.writeFile(path.join(d, "x.jsonl"), ask("b1", proj(n), "2026-10-28T09:00:00Z", "secret project work"));
    await fs.chmod(path.join(d, "x.jsonl"), 0o000);
  }
  return { root, data, cc, proj };
}

test("consent: only linked projects are read; denied/undecided transcripts are never opened", async () => {
  const w = await world();
  const { sources } = await buildSources(w.data, w.cc);
  assert.deepEqual(sources.map((s) => s.name).filter((n) => n.includes(":")), ["claude-code:alpha", "git:alpha"]);
  const d = await collectDay("2026-10-28", sources);
  assert.deepEqual(d.sources.flatMap((s) => s.errors), [], "an opened chmod-000 file would have raised EACCES");
  assert.ok(!JSON.stringify(d).includes("secret project work"));
  assert.ok(d.traces.some((t) => t.project === "alpha"));
});

test("claude code: per-entry ids, author asks + replies + files, meta/next-day skipped, secrets redacted", async () => {
  const w = await world();
  const p = grantedProjects(JSON.parse(await fs.readFile(path.join(w.data, "consent.json"), "utf8")))[0]!;
  const r = await claudeCodeSource(p, w.cc).collect("2026-10-28");
  const ids = r.traces.map((t) => t.id);
  assert.deepEqual(ids, ["cc:session:s1", "cc:u1", "cc:u2", "cc:r1"]);
  const session = r.traces[0]!;
  assert.match(session.text, /Fix upload port/);
  assert.deepEqual(session.meta?.files, ["src/up.ts"]);
  assert.equal(session.meta?.asks, 2);
  assert.ok(r.traces.every((t) => t.untrusted));
  const blob = JSON.stringify(r.traces);
  assert.ok(!blob.includes("sk-abcdefghijklmnopqrstuvwxyz123456"), "secret must be redacted");
  assert.ok(!blob.includes("next day") && !blob.includes("META-ENTRY"));
});

test("ambiguous encoded folder: only entries whose own cwd is the linked path count", async () => {
  const w = await world();
  const twin = w.proj("al.pha"); // "al.pha" and "al-pha" encode to the same folder name
  const linked = w.proj("al-pha");
  assert.equal(encodeProjectDir(twin), encodeProjectDir(linked));
  const dir = path.join(w.cc, encodeProjectDir(linked));
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "t.jsonl"), ask("x1", twin, "2026-10-28T09:00:00Z", "twin work") + ask("x2", linked, "2026-10-28T09:00:00Z", "linked work"));
  const r = await claudeCodeSource({ id: `proj:${linked}`, label: "al-pha", path: linked }, w.cc).collect("2026-10-28");
  const blob = JSON.stringify(r.traces);
  assert.ok(blob.includes("linked work") && !blob.includes("twin work"));
});

test("local day across the DST change: 23:30Z on 10-24 is 00:30 BST on 10-25; 23:30Z on 10-25 is 23:30 GMT", () => {
  assert.equal(localDay("2026-10-24T23:30:00Z"), "2026-10-25");
  assert.equal(localDay("2026-10-25T23:30:00Z"), "2026-10-25");
  assert.equal(addDays("2026-10-25", 1), "2026-10-26");
  assert.equal(addDays("2026-03-29", -1), "2026-03-28");
  assert.deepEqual(datesToScan("2026-10-26", 2), ["2026-10-24", "2026-10-25", "2026-10-26"]);
});

test("assistant log: UTC-named files are read around the day; replies that read an unlinked project are dropped", async () => {
  const root = await tmp();
  const log = path.join(root, "assistant");
  await fs.mkdir(log);
  const e = (o: object) => JSON.stringify(o) + "\n";
  await fs.writeFile(path.join(log, "2026-10-24.jsonl"), e({ at: "2026-10-24T23:30:00Z", conversationId: "c1", role: "user", text: "早上好" })); // local 10-25
  await fs.writeFile(path.join(log, "2026-10-25.jsonl"),
    e({ at: "2026-10-25T09:00:00Z", conversationId: "c1", role: "user", text: "看看 secretproj 今天" }) +
    e({ at: "2026-10-25T09:00:05Z", conversationId: "c1", role: "assistant", text: "secretproj 今天修了登录", read: ["proj:/secret"] }) +
    e({ at: "2026-10-25T09:01:00Z", conversationId: "c1", role: "assistant", text: "旧版回复带卡片", note: { title: "x", points: [] } }) +
    // docs/gohan/50: a later reply of c1 is dropped too (follow-ups: nightlyOnceFollowup.test.ts) — this one is another conversation
    e({ at: "2026-10-25T09:02:00Z", conversationId: "c2", role: "assistant", text: "好的", read: [] }));
  const r = await assistantSource(log, new Set(["proj:/linked"])).collect("2026-10-25");
  const texts = r.traces.map((t) => t.text);
  assert.deepEqual(texts, ["author said: 早上好", "author said: 看看 secretproj 今天", "assistant replied: 好的"]);
  const r2 = await assistantSource(log, new Set(["proj:/secret"])).collect("2026-10-25");
  assert.ok(r2.traces.some((t) => t.text.includes("修了登录")), "once linked for good, the reply may be used");
});

test("git: commits by author date on the local day; a broken repo is a FAILED run, not a quiet day", async () => {
  const w = await world();
  const repo = w.proj("alpha");
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { env: { ...process.env, GIT_AUTHOR_DATE: "2026-10-28T10:00:00Z", GIT_COMMITTER_DATE: "2026-10-30T10:00:00Z" } });
  git("init", "-q");
  git("config", "user.email", "me@example.com");
  git("config", "user.name", "me");
  git("commit", "-q", "--allow-empty", "-m", "fix(upload): inherit internal port");
  const p = new NightlyPaths(w.data);
  const src = await buildSources(w.data, w.cc);
  const o = await processDay(p, "2026-10-28", src);
  assert.equal(o.record?.status, "collected");
  assert.ok(o.traces!.traces.some((t) => t.source === "git" && t.text.includes("inherit internal port")));
  // break the repo → error recorded, run failed, stored traces NOT replaced by a partial set
  await fs.rm(path.join(repo, ".git"), { recursive: true });
  await fs.mkdir(path.join(repo, ".git"));
  const o2 = await processDay(p, "2026-10-28", src);
  assert.equal(o2.record?.status, "failed");
  assert.ok(o2.record!.errors[0]!.startsWith("git:alpha"));
  const kept = await readJsonStrict<DayTraces>(p.traces("2026-10-28"));
  assert.ok(kept!.traces.some((t) => t.source === "git"));
});

test("gate: thin day skipped, real day collected; re-run with same evidence is a no-op", async () => {
  const w = await world();
  const p = new NightlyPaths(w.data);
  const src = await buildSources(w.data, w.cc);
  assert.equal((await processDay(p, "2026-10-29", src)).record?.status, "skipped"); // one ask only
  const first = await processDay(p, "2026-10-28", src);
  assert.equal(first.record?.status, "collected");
  assert.equal((await processDay(p, "2026-10-28", src)).action, "unchanged");
  assert.equal((await processDay(p, "2026-10-20", src)).action, "empty");
  assert.equal(gate({ date: "d", collectedAt: "", traces: [], sources: [] }).worth, false);
});

// 57 §1 (1a): setup promises "随便说一句……当晚会写进日记" — one sentence of the author's own is a day worth writing.
// Proves only the gate's decision on fictional traces; what the page says for such a day is the model's (see 57 report 1a).
test("gate 1a: one sentence of the author's is worth a review; none is not; Gohan's replies alone never are", () => {
  const at = "2026-10-29T10:00:00.000Z";
  const chat = (id: string, text: string, session = "c1") => ({ id, source: "assistant" as const, at, text, untrusted: false, meta: { session } });
  const d = (traces: any[]): DayTraces => ({ date: "2026-10-29", collectedAt: "", sources: [], traces });
  const one = gate(d([chat("chat:c1:1", "author said: 今天有点累")]));
  assert.equal(one.worth, true, "one author sentence counts");
  assert.equal(one.reason, "assistant conversation");
  assert.equal(gate(d([chat("chat:c1:1", "author said: 嗯", "c1"), chat("chat:c2:1", "author said: 好", "c2")])).worth, true, "one sentence in each of two chats");
  assert.deepEqual(gate(d([])), { worth: false, reason: "no activity" }, "zero sentences");
  const replies = [chat("chat:c1:1", "assistant replied: 早上好"), chat("chat:c1:2", "assistant replied: 今天天气不错"), chat("chat:c1:3", "assistant replied: 还有别的吗")];
  assert.deepEqual(gate(d(replies)), { worth: false, reason: "only trivial activity" }, "Gohan's replies alone — even three in one chat — are not the author's words");
  // the prefix must lead: a reply that QUOTES the author is still Gohan's
  assert.equal(gate(d([chat("chat:c1:1", "assistant replied: author said: 你好")])).worth, false);
});

// 57 1a (coordinator, after review): the sentences the page or server sends AS the author's turn are not the author's words
test("gate 1a: generated sentences (web page clip, permit answers, practice end, search confirm) never count; the late rule needs 3", () => {
  const at = "2026-10-29T10:00:00.000Z";
  const chat = (id: string, text: string, session = "c1") => ({ id, source: "assistant" as const, at, text, untrusted: false, meta: { session } });
  const d = (traces: any[]): DayTraces => ({ date: "2026-10-29", collectedAt: "", sources: [], traces });
  // each as the logged text would be after collection (clean() keeps them as they are)
  const generated = [
    "（我从浏览器发来了一个网页，请读一下）",
    "（练习结束：面试自我介绍。总结：说了 5 分钟）",
    "（我确认了这次搜索）",
    "（我允许你读取 secretproj，只这一次，请继续）",
    "（我允许你读取 secretproj，请继续）",
    "（我不允许读取 secretproj）",
  ];
  assert.equal(generated.length, 6);
  for (const g of generated) assert.equal(gate(d([chat("chat:c1:1", `author said: ${g}`)])).worth, false, `generated: ${g}`);
  assert.equal(gate(d(generated.map((g, i) => chat(`chat:c1:${i}`, `author said: ${g}`)))).worth, false, "all of them together in one chat");
  assert.deepEqual([...GENERATED_AUTHOR_PREFIXES].sort(), ["（我不允许读取 ", "（我从浏览器发来了一个网页，请读一下）", "（我允许你读取 ", "（我确认了这次搜索）", "（练习结束："].sort());
  // the author's own words around them still count; a parenthesis the author typed that is not one of them counts too
  assert.equal(gate(d([chat("chat:c1:1", "author said: （我确认了这次搜索）"), chat("chat:c1:2", "author said: 搜到的那家店不错")])).worth, true);
  assert.equal(gate(d([chat("chat:c1:1", "author said: （小声）今天好累")])).worth, true);
  // the late-activity rule: one conversation needs AUTHOR_LINES_LATE of the author's own sentences
  assert.equal(AUTHOR_LINES_FIRST, 1);
  assert.equal(AUTHOR_LINES_LATE, 3);
  const two = [chat("chat:c1:1", "author said: 晚安"), chat("chat:c1:2", "author said: 明天见")];
  assert.equal(gate(d(two), { authorLines: AUTHOR_LINES_LATE }).worth, false);
  assert.equal(gate(d([...two, chat("chat:c1:3", "author said: 睡了")]), { authorLines: AUTHOR_LINES_LATE }).worth, true);
  assert.equal(gate(d([...two, chat("chat:c1:3", "author said: （我确认了这次搜索）")]), { authorLines: AUTHOR_LINES_LATE }).worth, false, "a generated line is not the third sentence");
  assert.equal(gate(d([chat("chat:c1:1", "author said: 晚安", "c1"), chat("chat:c2:1", "author said: 明天见", "c2"), chat("chat:c3:1", "author said: 睡了", "c3")]), { authorLines: AUTHOR_LINES_LATE }).worth, false, "per conversation, as before");
});

test("stored evidence never shrinks when transcripts are deleted — unless the project was unlinked", async () => {
  const w = await world();
  const p = new NightlyPaths(w.data);
  const src = await buildSources(w.data, w.cc);
  await processDay(p, "2026-10-28", src);
  await fs.rm(path.join(w.cc, encodeProjectDir(w.proj("alpha"))), { recursive: true }); // Claude Code cleanup
  const again = await processDay(p, "2026-10-28", src, { force: true });
  assert.ok(again.traces!.traces.some((t) => t.id === "cc:u1"), "kept from the stored file");
  const stored = (await readJsonStrict<DayTraces>(p.traces("2026-10-28")))!;
  assert.equal(mergeStored({ ...stored, traces: [] }, stored, new Set()).traces.filter((t) => t.projectId).length, 0, "revoked → dropped");
});

test("atomic writes, corrupt files are not 'missing', and the lock admits one run", async () => {
  const root = await tmp();
  const f = path.join(root, "x.json");
  await writeJsonAtomic(f, { a: 1 });
  assert.deepEqual(await readJsonStrict(f), { a: 1 });
  assert.deepEqual((await fs.readdir(root)).filter((n) => n.endsWith(".tmp")), []);
  await fs.writeFile(f, "{half");
  await assert.rejects(readJsonStrict(f), /corrupt/);
  assert.equal(await readJsonStrict(path.join(root, "none.json")), null);
  const p = new NightlyPaths(root);
  const inner = await withLock(p, async () => withLock(p, async () => "second"));
  assert.equal(inner, "locked");
  await fs.writeFile(p.lock(), JSON.stringify({ pid: 999999 })); // dead holder
  assert.equal(await withLock(p, async () => "took over"), "took over");
});

test("personal identifiers are masked in stored traces (address, postcode, phone, email)", async () => {
  const { redactPersonal } = await import("../src/core/traces");
  const s = redactPersonal("家庭住址 12Baker court 3 Elm street E1 6AN，电话 +44 7700 900123，邮箱 me.x@example.co.uk；commit 1c75e63, 115/115 tests, 388,797 bytes, 2026-10-28");
  assert.ok(!/Baker|Elm street|E1 6AN|7700|example\.co/.test(s), s);
  assert.match(s, /«address»/);
  assert.match(s, /«postcode»/);
  assert.match(s, /«phone»/);
  assert.match(s, /«email»/);
  assert.match(s, /1c75e63, 115\/115 tests, 388,797 bytes, 2026-10-28/, "ordinary numbers survive");
});
