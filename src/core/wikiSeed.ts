import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import type { Session, SignpostMap } from "./types";
import type { Store } from "./store";
import { TombstoneError, type PageInput, type WikiPage, type WikiStore } from "./wikiStore";

// M4.1 SEED — the wiki doesn't start empty: it is grown from records that already exist
// (git history of the author's repos, real speaking sessions, the grounded project brief).
// No model calls: every entry is OBSERVED (deterministic, cited to its trace); the project
// summary comes from the M0 brief (model-written there → marked inferred here). Idempotent:
// stable entry ids mean re-seeding adds only what's new and never touches the author's edits.

const run = promisify(execFile);

export interface Commit {
  hash: string;
  date: string; // YYYY-MM-DD
  subject: string;
}

export function parseGitLog(out: string): Commit[] {
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [hash = "", date = "", ...rest] = l.split("|");
      return { hash, date, subject: rest.join("|").trim() };
    })
    .filter((c) => c.hash && /^\d{4}-\d{2}-\d{2}$/.test(c.date));
}

/** One timeline entry per active day (most recent `maxDays`), citing every commit. */
export function commitTimeline(commits: Commit[], maxDays = 30): NonNullable<PageInput["timeline"]> {
  const byDay = new Map<string, Commit[]>();
  for (const c of commits) byDay.set(c.date, [...(byDay.get(c.date) ?? []), c]);
  const days = [...byDay.keys()].sort().reverse().slice(0, maxDays);
  return days.map((date) => {
    const cs = byDay.get(date)!;
    const shown = cs.slice(0, 3).map((c) => c.subject);
    const more = cs.length > 3 ? ` 等` : "";
    return {
      date,
      text: `${cs.length} 个提交：${shown.join("；")}${more}`,
      provenance: "observed" as const,
      sources: cs.map((c) => `git:${c.hash}`),
    };
  });
}

export function projectPage(name: string, commits: Commit[], summary?: { text: string; source: string }, links: string[] = []): PageInput {
  const dates = commits.map((c) => c.date).sort();
  const span = dates.length ? `代码记录从 ${dates[0]} 到 ${dates[dates.length - 1]}，共 ${commits.length} 个提交。` : "";
  return {
    title: name,
    type: "project",
    summary: summary ? `${summary.text}\n\n${span}`.trim() : span,
    summaryProvenance: summary ? "inferred" : "observed",
    summarySources: summary ? [summary.source] : [],
    links,
    timeline: commitTimeline(commits),
  };
}

const MILESTONE_ZH: Record<string, string> = {
  "the full explanation": "完整讲解",
  "the PM version": "讲给 PM",
  "the engineer version": "讲给工程师",
  "the tough follow-up question": "接住追问",
};
const zh = (m: string) => MILESTONE_ZH[m] ?? m;

/** Real practice only: dev/test runs (fewer than 3 spoken turns) are not the author's history. */
export function realSessions(sessions: Session[]): Session[] {
  return sessions.filter((s) => s.turns.filter((t) => t.role === "user").length >= 3);
}

export function practicePage(sessions: Session[], topicOf: (unitId: string) => string | undefined, links: string[] = []): PageInput {
  const real = realSessions(sessions).sort((a, b) => a.started_at.localeCompare(b.started_at));
  const topics = new Set<string>();
  const timeline = real.map((s) => {
    const topic = (topicOf(s.unit_id) ?? "一个话题").replace(/-/g, " ");
    topics.add(topic);
    const done = (s.recap?.completed ?? []).map(zh);
    const missed = (s.recap?.not_completed ?? []).map(zh);
    const parts = [`练习「${topic}」`];
    if (done.length) parts.push(`自己讲出了：${done.join("、")}`);
    if (missed.length) parts.push(`还没做到：${missed.join("、")}`);
    if (!s.recap) parts.push("没有练完");
    return { date: s.started_at.slice(0, 10), text: parts.join("；"), provenance: "observed" as const, sources: [`session:${s.id}`] };
  });
  const last = real[real.length - 1];
  return {
    title: "英语口语练习",
    type: "topic",
    summary: real.length
      ? `用英语讲解自己的项目。共 ${real.length} 次真实练习，涉及 ${topics.size} 个话题；最近一次在 ${last!.started_at.slice(0, 10)}。`
      : "用英语讲解自己的项目。还没有完整的练习记录。",
    summaryProvenance: "observed",
    summarySources: real.map((s) => `session:${s.id}`),
    links,
    timeline,
  };
}

// The FULL history (no -n cap): the page summary states the commit count and span as fact,
// so a truncated log would make it confidently wrong (caught in review: "400 commits since
// 04-17" for a repo with 1576). The timeline itself only shows the latest 30 active days.
export async function gitCommits(repo: string): Promise<Commit[]> {
  try {
    const { stdout } = await run("git", ["-C", repo, "log", "--pretty=%h|%ad|%s", "--date=short"], { maxBuffer: 64 * 1024 * 1024 });
    return parseGitLog(stdout);
  } catch {
    return []; // not a repo / git missing → simply no traces from it
  }
}

export interface SeedOptions {
  repos: { name: string; path: string; projectId?: string }[];
  practice?: { store: Store; projectId: string; repoName: string };
  /** 61 step 4 decision 8: days the author said 「今晚先别写」 on — their commits and sessions are not imported */
  excludeDays?: ReadonlySet<string>;
}

/** Seed writes are origin "seed"; a page the author deleted stays deleted (tombstone). */
async function seedUpsert(wiki: WikiStore, input: PageInput, why: string): Promise<WikiPage | null> {
  try {
    return await wiki.upsertPage({ ...input, origin: "seed" }, why);
  } catch (e) {
    if (e instanceof TombstoneError) return null;
    throw e;
  }
}

export async function seedWiki(wiki: WikiStore, opts: SeedOptions): Promise<{ pages: string[] }> {
  const pages: string[] = [];
  const practiceTitle = "英语口语练习";
  const out = (d: string) => !!opts.excludeDays?.has(d);
  for (const r of opts.repos) {
    const commits = (await gitCommits(r.path)).filter((c) => !out(c.date));
    if (!commits.length) continue;
    let summary: { text: string; source: string } | undefined;
    if (r.projectId && opts.practice) {
      const sp: SignpostMap | null = await opts.practice.store.getSignpost(r.projectId);
      if (sp?.product_summary) summary = { text: sp.product_summary, source: `brief:${r.projectId}` };
    }
    const links = opts.practice?.repoName === r.name ? [practiceTitle] : [];
    const pg = await seedUpsert(wiki, projectPage(r.name || path.basename(r.path), commits, summary, links), "seed: git history");
    if (pg) pages.push(pg.slug);
  }
  if (opts.practice) {
    const { store, projectId, repoName } = opts.practice;
    const units = await store.listUnits(projectId);
    const topicById = new Map(units.map((u) => [u.id, u.topic]));
    const sessions = (await store.listSessions(projectId)).filter((s) => !out(s.started_at.slice(0, 10))); // the date practicePage writes
    if (realSessions(sessions).length) {
      const pg = await seedUpsert(wiki, practicePage(sessions, (id) => topicById.get(id), [repoName]), "seed: speaking sessions");
      if (pg) pages.push(pg.slug);
    }
  }
  return { pages };
}

/** docs/gohan/61 step 0: would seedWiki import anything? The same sources it reads — a linked repo with at least one
 * commit, or real speaking sessions — checked without writing (the home offers 「从你以前的记录生成」 only then). */
export async function seedAvailable(opts: SeedOptions): Promise<boolean> {
  const out = (d: string) => !!opts.excludeDays?.has(d);
  for (const r of opts.repos) {
    // 61 step 4 (brief §4): the same days left out as seedWiki — with excluded days, every commit's date is looked at
    if (opts.excludeDays?.size) { if ((await gitCommits(r.path)).some((c) => !out(c.date))) return true; continue; }
    try {
      const { stdout } = await run("git", ["-C", r.path, "log", "-1", "--pretty=%h|%ad|%s", "--date=short"]);
      if (parseGitLog(stdout).length) return true;
    } catch {} // not a repo / git missing → nothing from it (as gitCommits)
  }
  if (opts.practice) return realSessions((await opts.practice.store.listSessions(opts.practice.projectId)).filter((s) => !out(s.started_at.slice(0, 10)))).length > 0;
  return false;
}

/**
 * Defaults (PLAN_M4, 2026-10-29): git traces from the configured repo (REPO_PATH) + this project;
 * practice from that repo's speaking sessions. WIKI_REPOS="name=/path,name2=/path2"
 * overrides the repo list.
 */
export async function defaultSeedOptions(): Promise<SeedOptions> {
  const { LocalPathSource } = await import("./localPathSource");
  const { JsonStore } = await import("./store");
  const { dataDir } = await import("./ingest");
  const { configuredRepoPath, sourceRepo } = await import("./env");
  const practiceRepo = configuredRepoPath();
  const practiceRepoId = practiceRepo ? new LocalPathSource(practiceRepo).id() : null;
  const repos: SeedOptions["repos"] = process.env.WIKI_REPOS
    ? process.env.WIKI_REPOS.split(",").map((kv) => {
        const [name = "", p = ""] = kv.split("=");
        return { name: name.trim(), path: p.trim(), ...(practiceRepoId && p.trim() === practiceRepo ? { projectId: practiceRepoId } : {}) };
      })
    : [
        ...(practiceRepo && practiceRepoId ? [{ name: path.basename(practiceRepo), path: practiceRepo, projectId: practiceRepoId }] : []),
        { name: path.basename(sourceRepo()), path: sourceRepo() },
      ];
  // Consistency with the consent model: a repo's history is read only if the author linked it.
  const { ConsentStore } = await import("./sources");
  const consent = new ConsentStore(dataDir());
  const linked: typeof repos = [];
  for (const r of repos) if ((await consent.decision(`proj:${path.resolve(r.path)}`)) === "granted") linked.push(r);
  // 61 step 4 decision 8: the nightly's excluded days — an unreadable config throws (nothing seeded), never "none"
  const { NightlyPaths, excludedDays } = await import("./nightly");
  const excludeDays = await excludedDays(new NightlyPaths(dataDir()));
  return { repos: linked, excludeDays, ...(practiceRepo && practiceRepoId ? { practice: { store: new JsonStore(dataDir()), projectId: practiceRepoId, repoName: path.basename(practiceRepo) } } : {}) };
}
