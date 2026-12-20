import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOLD_USD, VOICE_LINES_CAP_USD, generateVoiceLines, parseLines, readMp3 } from "../src/core/voiceLines";
import { openBudgetGroup } from "../src/core/wp1cLedger";

// A fake speech service and a temporary folder: proves the all-or-nothing replacement, the cap and the record. It says
// nothing about how the real voice sounds.

const REAL = path.resolve("src/web/voice-lines");
const KEY = "sk-fake-key-for-tests";
/** n frames of 24 kHz mono 128 kbps MP3 (24 ms, 384 bytes each). */
const mp3 = (n: number, channelByte = 0xc4) => Buffer.concat(Array.from({ length: n }, () => Buffer.concat([Buffer.from([0xff, 0xf3, 0xc4, channelByte]), Buffer.alloc(380)])));

async function setup(usedUsd = 0) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-vl-test-"));
  const dir = path.join(root, "lines"), staging = path.join(root, "staging"), ledgerFile = path.join(root, "ledger.json");
  await fs.mkdir(dir); await fs.mkdir(staging);
  await fs.copyFile(path.join(REAL, "lines.json"), path.join(dir, "lines.json"));
  const lines = parseLines(await fs.readFile(path.join(dir, "lines.json"), "utf8"));
  for (const l of lines) await fs.writeFile(path.join(dir, l.file), `old ${l.file}`);
  await fs.writeFile(ledgerFile, JSON.stringify({ groups: { g: { capUsd: VOICE_LINES_CAP_USD, usedUsd } } }));
  const snapshot = async () => Object.fromEntries(await Promise.all((await fs.readdir(dir)).sort().map(async (f) => [f, await fs.readFile(path.join(dir, f), "latin1")])));
  const used = async () => JSON.parse(await fs.readFile(ledgerFile, "utf8")).groups.g.usedUsd as number;
  return { dir, staging, lines, snapshot, used, ledger: await openBudgetGroup("g", VOICE_LINES_CAP_USD, ledgerFile), done: () => fs.rm(root, { recursive: true, force: true }) };
}
type Reply = { status?: number; body: Buffer };
function fakeService(reply: (n: number) => Reply) {
  const calls: { url: string; init: any; body: any }[] = [];
  const fetchImpl = async (url: string, init: any) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const { status = 200, body } = reply(calls.length);
    return { ok: status === 200, status, text: async () => body.toString(), arrayBuffer: async () => new Uint8Array(body).buffer as ArrayBuffer };
  };
  return { calls, fetchImpl };
}
const now = new Date("2026-12-18T12:00:00");

test("all clips succeed: every file is replaced, the record matches the files, the spend is on the ledger", async () => {
  const s = await setup();
  try {
    const svc = fakeService((n) => ({ body: mp3(200 + n) }));
    const r = await generateVoiceLines({ ...s, apiKey: KEY, fetchImpl: svc.fetchImpl, now });
    assert.equal(r.clips.length, 7);
    assert.deepEqual(svc.calls.map((c) => c.body), s.lines.map((l) => ({ model: "gpt-4o-mini-tts", voice: "onyx", input: l.text, response_format: "mp3" })));
    assert.ok(svc.calls.every((c) => c.url === "https://api.openai.com/v1/audio/speech" && c.init.redirect === "error"));
    const doc = await fs.readFile(path.join(s.dir, "PROVENANCE.md"), "utf8");
    for (const [i, l] of s.lines.entries()) {
      const b = await fs.readFile(path.join(s.dir, l.file));
      assert.deepEqual(b, mp3(201 + i));
      const row = doc.split("\n").find((x) => x.includes(`\`${l.file}\``))!;
      assert.ok(row.includes(l.text) && row.includes(createHash("sha256").update(b).digest("hex")), l.file);
    }
    assert.match(doc, /Generated: 2026-12-18/);
    assert.ok(!doc.includes(KEY));
    assert.equal((await fs.readdir(s.dir)).length, 9, "7 clips, lines.json, PROVENANCE.md and nothing left over");
    assert.ok(r.spentUsd > 0 && Math.abs(await s.used() - r.spentUsd) < 1e-9);
  } finally { await s.done(); }
});

for (const [name, bad] of [
  ["a refused request", { status: 401, body: Buffer.from(`Incorrect API key provided: ${KEY}`) }],
  ["a reply that is not audio", { body: Buffer.from("<html>busy</html>") }],
  ["a clip cut off mid-frame", { body: mp3(200).subarray(0, -100) }],
  ["stereo audio", { body: mp3(200, 0x04) }],
  ["a clip far too short for its text", { body: mp3(20) }],
] as [string, Reply][]) {
  test(`${name} on the last clip: no file changes, no record, the hold stays, the key is not shown`, async () => {
    const s = await setup();
    try {
      const before = await s.snapshot();
      const svc = fakeService((n) => (n === 7 ? bad : { body: mp3(200) }));
      await assert.rejects(generateVoiceLines({ ...s, apiKey: KEY, fetchImpl: svc.fetchImpl, now }), (e: Error) => {
        assert.match(e.message, /^closeEmpty-2\.mp3.*No file was replaced/);
        assert.ok(!e.message.includes(KEY));
        return true;
      });
      assert.equal(svc.calls.length, 7, "no retry");
      assert.deepEqual(await s.snapshot(), before);
      assert.ok(await s.used() >= HOLD_USD);
    } finally { await s.done(); }
  });
}

test("a replacement that fails part-way puts every old file back", async (ctx) => {
  const s = await setup();
  try {
    const before = await s.snapshot(), rename = fs.rename;
    let moved = 0;
    ctx.mock.method(fs, "rename", async (from: string, to: string) => {
      if (to.startsWith(s.dir) && ++moved === 4) throw new Error("disk full");
      return rename(from, to);
    });
    await assert.rejects(generateVoiceLines({ ...s, apiKey: KEY, fetchImpl: fakeService(() => ({ body: mp3(200) })).fetchImpl, now }), /disk full/);
    assert.equal(moved, 4, "three files had already been replaced");
    assert.deepEqual(await s.snapshot(), before);
  } finally { await s.done(); }
});

test("the cap stops the run before the request that could pass it, and nothing is replaced", async () => {
  const s = await setup(VOICE_LINES_CAP_USD - HOLD_USD - 0.003); // room for a couple of clips
  try {
    const before = await s.snapshot();
    const svc = fakeService(() => ({ body: mp3(200) }));
    await assert.rejects(generateVoiceLines({ ...s, apiKey: KEY, fetchImpl: svc.fetchImpl, now }), /cap\. No file was replaced/);
    assert.ok(svc.calls.length > 0 && svc.calls.length < 7, `${svc.calls.length} calls`);
    assert.deepEqual(await s.snapshot(), before);
    assert.ok(await s.used() <= VOICE_LINES_CAP_USD);
  } finally { await s.done(); }
});

test("after the model is shut down nothing is sent", async () => {
  const s = await setup();
  try {
    const svc = fakeService(() => ({ body: mp3(200) }));
    await assert.rejects(generateVoiceLines({ ...s, apiKey: KEY, fetchImpl: svc.fetchImpl, now: new Date("2027-01-06T12:00:00") }), /shut down/);
    assert.equal(svc.calls.length, 0);
  } finally { await s.done(); }
});

test("the clips in the repository are complete 24 kHz mono MP3 files", async () => {
  for (const l of parseLines(await fs.readFile(path.join(REAL, "lines.json"), "utf8"))) {
    const i = readMp3(await fs.readFile(path.join(REAL, l.file)));
    assert.deepEqual([i.sampleRate, i.channels], [24_000, 1], l.file);
    assert.ok(i.seconds > 1 && i.seconds < 15, l.file);
  }
});

// The command itself (npm run exp:voice-lines), started as a program in a throwaway HOME / SP_DATA_DIR / TMPDIR with no
// key in the environment (SP_DATA_DIR also keeps the Keychain and .env out). Proves the dry run and the refusal order;
// it does not prove anything about a real paid run.
async function runScript(args: string[], extra: Record<string, string> = {}) {
  const repo = path.resolve(import.meta.dirname, "..");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-vl-cli-"));
  const home = path.join(root, "home"), data = path.join(root, "data"), tmp = path.join(root, "tmp");
  for (const d of [home, data, tmp]) await fs.mkdir(d);
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, SP_DATA_DIR: data, TMPDIR: tmp, ...extra };
  const r = spawnSync(path.join(repo, "node_modules", ".bin", "tsx"), ["src/voiceLines.ts", ...args], { cwd: repo, env, encoding: "utf8", timeout: 60_000 });
  const left = { data: await fs.readdir(data), tmp: (await fs.readdir(tmp)).filter((f) => f.startsWith("gohan-voice-lines-")) };
  await fs.rm(root, { recursive: true, force: true });
  return { code: r.status, out: r.stdout, err: r.stderr, left };
}

test("exp:voice-lines with no arguments is a dry run: lists every clip, exits 0, reads no key and writes nothing", async () => {
  const r = await runScript([]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /空跑：不读密钥、不联网、不改文件/);
  for (const l of parseLines(await fs.readFile(path.join(REAL, "lines.json"), "utf8"))) assert.ok(r.out.includes(l.file), l.file);
  assert.deepEqual(r.left, { data: [], tmp: [] });
});

test("exp:voice-lines --run without WP1C_BUDGET_LEDGER stops before any key is read: no staging folder, no private path", async () => {
  const r = await runScript(["--run"], { WP1C_BUDGET_LEDGER: "" });
  assert.equal(r.code, 1);
  assert.match(r.err, /WP1C_BUDGET_LEDGER/);
  assert.doesNotMatch(r.err, /密钥|docs\/gohan|experiments/);
  assert.deepEqual(r.left, { data: [], tmp: [] });
  const rel = await runScript(["--run"], { WP1C_BUDGET_LEDGER: "ledger.json" });
  assert.equal(rel.code, 1);
  assert.match(rel.err, /WP1C_BUDGET_LEDGER must be an absolute path/);
});

test("every exp: command in package.json goes through the spending ledger", async () => {
  const pkg = JSON.parse(await fs.readFile(path.resolve(import.meta.dirname, "..", "package.json"), "utf8")) as { scripts: Record<string, string> };
  const paid = Object.entries(pkg.scripts).filter(([k]) => k.startsWith("exp:"));
  assert.ok(paid.some(([k]) => k === "exp:voice-lines"));
  for (const [k, cmd] of paid) {
    const file = cmd.match(/\bsrc\/\S+\.ts\b/)?.[0];
    assert.ok(file, k);
    assert.match(await fs.readFile(path.resolve(import.meta.dirname, "..", file), "utf8"), /openBudgetGroup\(/, k);
  }
});
