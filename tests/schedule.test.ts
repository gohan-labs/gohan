import { projectRoot } from "../src/core/env";
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { buildPlist, defaultPlistOpts, install, uninstall, status, rotateLog, pruneAudits } from "../src/core/schedule";
import { purgeProject } from "../src/core/purge";
import { JsonWikiStore } from "../src/core/wikiStore";

// M4.2 phase D (PLAN_M4_2 §3.7, §8): the LaunchAgent, log rotation, audit retention, revocation purge.
// Nothing here touches the real ~/Library/LaunchAgents or launchctl (a recording stub runs instead).

const tmp = () => fs.mkdtemp(path.join(os.tmpdir(), "sched-"));
const REPO = projectRoot();

test("plist: absolute paths, 23:00, --review --scheduled, logs to data/nightly/logs; passes plutil -lint", async () => {
  const dir = await tmp();
  const o = defaultPlistOpts(REPO, path.join(REPO, "data"));
  const xml = buildPlist(o);
  assert.match(xml, /<key>Hour<\/key><integer>23<\/integer><key>Minute<\/key><integer>0<\/integer>/);
  assert.match(xml, /<string>--review<\/string>\s*<string>--scheduled<\/string>/);
  assert.match(xml, /data\/nightly\/logs\/nightly\.log/);
  assert.doesNotMatch(xml, /SP_DATA_DIR/, "the real data dir needs no override");
  const f = path.join(dir, "x.plist");
  await fs.writeFile(f, xml);
  assert.match(execFileSync("/usr/bin/plutil", ["-lint", f]).toString(), /OK/);
  assert.throws(() => buildPlist({ ...o, node: "node" }), /absolute/);
  // XML-special characters in a path can't break the document
  await fs.writeFile(f, buildPlist({ ...o, cwd: "/tmp/a&b<c>" }));
  assert.match(execFileSync("/usr/bin/plutil", ["-lint", f]).toString(), /OK/);
});

test("install/uninstall/status: write + lint in a temp LaunchAgents dir; launchctl only through the stub", async () => {
  const dir = await tmp();
  const calls: string[][] = [];
  const run = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    if (cmd.endsWith("plutil")) return { code: 0, out: execFileSync(cmd, args).toString() };
    if (args[0] === "print") return { code: 0, out: "state = not running\n\truns = 3\n\tlast exit code = 0\n" };
    return { code: 0, out: "" };
  };
  const o = { ...defaultPlistOpts(REPO, path.join(dir, "data")), label: "com.speakingpractice.test" };
  const r = await install(o, { agentsDir: dir, run });
  assert.ok(r.loaded);
  assert.ok(calls.some((c) => c[0] === "/bin/launchctl" && c[1] === "bootstrap"));
  assert.match(await fs.readFile(r.plist, "utf8"), /SP_DATA_DIR/, "a non-default data dir is passed explicitly");
  const st = await status(o.label, { agentsDir: dir, run, now: new Date("2026-10-30T23:30:00") });
  assert.equal(st.installed, true);
  assert.equal(st.nodeExists, true);
  assert.equal(st.runs, "3");
  assert.equal(st.next, "2026-10-31 23:00", "after 23:00 the next run is tomorrow");
  assert.equal(await uninstall(o.label, { agentsDir: dir, run }), true);
  assert.equal((await status(o.label, { agentsDir: dir, run })).installed, false);
});

test("log rotation at 1 MB keeps 5; small logs untouched", async () => {
  const dir = await tmp();
  const f = path.join(dir, "nightly.log");
  await fs.writeFile(f, "small");
  assert.equal(await rotateLog(dir, 100), false);
  for (let i = 0; i < 7; i++) {
    await fs.writeFile(f, `run ${i} `.repeat(50));
    assert.equal(await rotateLog(dir, 100, 5), true);
  }
  const names = (await fs.readdir(dir)).sort();
  assert.deepEqual(names, ["nightly.log", "nightly.log.1", "nightly.log.2", "nightly.log.3", "nightly.log.4", "nightly.log.5"]);
  assert.equal((await fs.stat(f)).size, 0);
  assert.match(await fs.readFile(f + ".1", "utf8"), /run 6/);
});

test("audit copies older than 30 days are pruned; newer ones and other files stay", async () => {
  const dir = await tmp();
  await fs.mkdir(path.join(dir, "proj_x"), { recursive: true });
  const old = path.join(dir, "proj_x", "audit-2026-08-01.jsonl"), fresh = path.join(dir, "proj_x", "audit-2026-10-29.jsonl"), other = path.join(dir, "proj_x", "units.json");
  for (const f of [old, fresh, other]) await fs.writeFile(f, "x");
  const t = new Date("2026-08-01").getTime() / 1000;
  await fs.utimes(old, t, t);
  await fs.utimes(other, t, t);
  const gone = await pruneAudits(dir, new Date("2026-10-30"));
  assert.deepEqual(gone, [old]);
  for (const f of [fresh, other]) await fs.access(f);
});

test("revoking a project purges its traces + entries derived ONLY from it; the author's words stay", async () => {
  const dir = await tmp();
  const wikiDir = path.join(dir, "wiki");
  await fs.mkdir(path.join(wikiDir, "traces"), { recursive: true });
  await fs.writeFile(path.join(wikiDir, "traces", "2026-10-29.json"), JSON.stringify({ date: "2026-10-29", traces: [
    { id: "cc:a1", projectId: "proj:/x", source: "claude-code", text: "secret plan", at: "2026-10-29T10:00:00Z" },
    { id: "git:x:abc", projectId: "proj:/x", source: "git", text: "commit", at: "2026-10-29T11:00:00Z" },
    { id: "cc:b1", projectId: "proj:/y", source: "claude-code", text: "other", at: "2026-10-29T12:00:00Z" },
  ] }));
  const wiki = new JsonWikiStore(wikiDir);
  await wiki.upsertPage({ title: "X 项目", type: "project", summary: "s", origin: "nightly:2026-10-29", timeline: [
    { date: "2026-10-29", text: "only from x", sources: ["cc:a1"], provenance: "inferred" },
    { date: "2026-10-29", text: "mixed", sources: ["cc:a1", "cc:b1"], provenance: "inferred" },
    { date: "2026-10-28", text: "old git only", sources: ["git:x:old123"], provenance: "inferred" },
  ] }, "test");
  const pg0 = (await wiki.listPages())[0]!;
  const keepMine = pg0.timeline.find((e) => e.text === "old git only")!;
  await wiki.editPage(pg0.slug, { entryId: keepMine.id, entryText: "我自己写的" });
  const r = await purgeProject(dir, { id: "proj:/x", label: "x" });
  assert.equal(r.traces, 2);
  const left = JSON.parse(await fs.readFile(path.join(wikiDir, "traces", "2026-10-29.json"), "utf8")).traces.map((t: any) => t.id);
  assert.deepEqual(left, ["cc:b1"]);
  const pg = (await wiki.getPage(pg0.slug))!;
  const texts = pg.timeline.map((e) => e.text);
  assert.ok(!texts.includes("only from x"));
  assert.ok(texts.includes("mixed"));
  assert.deepEqual(pg.timeline.find((e) => e.text === "mixed")!.sources, ["cc:b1"]);
  assert.ok(texts.includes("我自己写的"), "an author-edited entry is never purged");
});
