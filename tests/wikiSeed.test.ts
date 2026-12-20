import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseGitLog, commitTimeline, projectPage, practicePage, realSessions } from "../src/core/wikiSeed";
import { JsonWikiStore } from "../src/core/wikiStore";
import type { Session } from "../src/core/types";

const LOG = [
  "aaa111|2026-05-30|fix(uploads): only inherit internal port",
  "bbb222|2026-05-29|fix(emotion): collapse duplicate readings",
  "ccc333|2026-05-29|feat(emotion): add read-only emotion summary API",
  "ddd444|2026-05-29|fix(db): skip QueuePool sizing for sqlite",
  "eee555|2026-05-29|chore(scripts): commit repair | with a pipe",
  "garbage line",
].join("\n");

test("parseGitLog keeps pipes inside subjects and drops junk", () => {
  const cs = parseGitLog(LOG);
  assert.equal(cs.length, 5);
  assert.equal(cs[4]!.subject, "chore(scripts): commit repair | with a pipe");
});

test("commitTimeline: one entry per active day, newest first, every commit cited", () => {
  const tl = commitTimeline(parseGitLog(LOG));
  assert.equal(tl.length, 2);
  assert.equal(tl[0]!.date, "2026-05-30");
  assert.equal(tl[1]!.sources.length, 4, "all 4 commits of 05-29 cited");
  assert.match(tl[1]!.text, /^4 个提交：.*等$/, "shows 3 subjects + 等");
  assert.ok(tl.every((e) => e.provenance === "observed"));
});

test("projectPage: brief summary is marked INFERRED with its source; span is observed fact", () => {
  const pg = projectPage("tidewell-core", parseGitLog(LOG), { text: "Tidewell Core is a FastAPI backend.", source: "brief:tidewell" });
  assert.equal(pg.summaryProvenance, "inferred");
  assert.deepEqual(pg.summarySources, ["brief:tidewell"]);
  assert.match(pg.summary!, /2026-05-29 到 2026-05-30，共 5 个提交/);
  assert.equal(projectPage("x", parseGitLog(LOG)).summaryProvenance, "observed");
});

function session(id: string, at: string, userTurns: number, recap: Partial<Session["recap"]> | null = null): Session {
  return {
    id, project_id: "p", unit_id: "u1", plan_id: "pl", started_at: at, state: "done", pressure_level: 0 as any,
    turns: Array.from({ length: userTurns }, () => ({ role: "user" } as any)),
    detected_gaps: [], recap: recap as any,
  };
}

test("practicePage: dev/test runs (<3 spoken turns) are not the author's history", () => {
  const ss = [
    session("s1", "2026-06-08T10:00:00Z", 2),
    session("s2", "2026-06-24T10:00:00Z", 9, { completed: ["the full explanation", "the PM version"], not_completed: ["the tough follow-up question"] }),
  ];
  assert.equal(realSessions(ss).length, 1);
  const pg = practicePage(ss, () => "product-overview");
  assert.equal(pg.timeline!.length, 1);
  assert.equal(pg.timeline![0]!.text, "练习「product overview」；自己讲出了：完整讲解、讲给 PM；还没做到：接住追问");
  assert.deepEqual(pg.timeline![0]!.sources, ["session:s2"]);
  assert.match(pg.summary!, /共 1 次真实练习/);
});

test("seeding twice is idempotent and links pages to each other", async () => {
  const w = new JsonWikiStore(await fs.mkdtemp(path.join(os.tmpdir(), "wiki-")));
  const commits = parseGitLog(LOG);
  for (let i = 0; i < 2; i++) {
    await w.upsertPage(projectPage("tidewell-core", commits, undefined, ["英语口语练习"]), "seed");
    await w.upsertPage(practicePage([session("s2", "2026-06-24T10:00:00Z", 9)], () => "product-overview", ["tidewell-core"]), "seed");
  }
  const g = await w.getPage("tidewell-core");
  assert.equal(g!.timeline.length, 2);
  assert.deepEqual(g!.links, ["英语口语练习"]);
  assert.deepEqual((await w.getPage("英语口语练习"))!.links, ["tidewell-core"]);
});
