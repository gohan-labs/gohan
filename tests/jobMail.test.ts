import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { companyTerms, jobQueries, openCompanies, OPEN_DEFAULT, JOBS_MAX } from "../src/core/jobMail";
import { DEFAULT_RULES } from "../src/core/jobTracker";
import { mailSearchJobs, type GoogleApi } from "../src/core/mail";
import { Assistant, type CreateMessage } from "../src/core/assistant";
import { JsonWikiStore } from "../src/core/wikiStore";
import { Sessions } from "../src/core/actions";

// PLAN_DEMO_FIXES P3 (Fix 1): the job-mail search is built by CODE from rules + the open companies of the author's
// tracker — the same every time; the model only picks preset "jobs".

test("company terms: main name + bracketed alias, short/common words dropped, acronyms kept, sorted, deduped", () => {
  assert.deepEqual(companyTerms(["Litware (Woodgrove)", "Open (Open Ledgerworks)", "Fin (Proseware)", "Tailspin", "QRX", "Wingtip's (Adatum)", "tailspin", "Team"]),
    ["\"Open Ledgerworks\"", "Adatum", "Litware", "Proseware", "QRX", "Tailspin", "Wingtip's", "Woodgrove"]);
});

test("company terms: the length edge — a 4-letter name that is no acronym and no common word is kept; 3 letters is dropped", () => {
  // review r1 S2-2: Vexo / Qor are fictional; a 4-letter company name must still be searched (`< 4` in jobMail.ts)
  assert.deepEqual(companyTerms(["Vexo", "Qor", "Litware (Vexo)"]), ["Litware", "Vexo"]);
});

test("company terms: hostile names can't add operators, brackets or quotes", () => {
  const t = companyTerms(['Evil) OR in:spam (x', 'Acme" OR from:me "', "label:secret", "{braces}", "Acme\nCorp"]);
  for (const x of t) {
    const inner = x.replace(/^"|"$/g, "");
    assert.doesNotMatch(inner, /[(){}":]/, x);
  }
  assert.ok(t.every((x) => !/^(?:or|and|not)$/i.test(x)));
  assert.ok(t.includes('"Acme Corp"'));
});

test("queries: senders + keywords first; companies on from:/subject: only; 14 days; no own mail; deny; ≤ 1,500 chars; ≤ 3 calls", () => {
  const terms = Array.from({ length: 64 }, (_, i) => `Company${String(i).padStart(2, "0")}`);
  const { queries, used, dropped } = jobQueries(DEFAULT_RULES, terms);
  assert.equal(queries.length, 2); assert.equal(used, 64); assert.equal(dropped, 0);
  assert.match(queries[0]!, /^\(from:\(greenhouse\.io OR /);
  assert.match(queries[0]!, /subject:\(interview OR /);
  for (const q of queries) {
    assert.ok(q.length <= 1500, `${q.length}`);
    assert.match(q, / newer_than:14d -in:spam -in:trash -from:me -from:\(ycombinator\.com\)$/);
    assert.doesNotMatch(q.replace(/(?:from|subject):\([^)]*\)/g, ""), /Company\d/, "companies never in full text");
  }
  assert.match(queries[1]!, /^\(from:\(Company\d\d OR .*\) OR subject:\(Company\d\d OR /);
  assert.deepEqual(jobQueries(DEFAULT_RULES, terms), { queries, used, dropped }, "deterministic");
  const many = jobQueries(DEFAULT_RULES, Array.from({ length: 400 }, (_, i) => `Company${i}`));
  assert.equal(many.queries.length, 3); assert.ok(many.dropped > 0, "over 3 calls → counted, not silent");
  assert.equal(jobQueries(DEFAULT_RULES, []).queries.length, 1, "no tracker → senders + keywords only");
});

test("open companies: only the open statuses; a config pointing outside the project reads nothing", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jm-"));
  await fs.writeFile(path.join(dir, "job_tracker.csv"), 'id,status,company\n1,Applied,Contoso\n2,Rejected,Fabrikam\n3,Interviewing,"Tailspin"\n4,No response,Litware (Woodgrove)\n5,Closed,X\n');
  const cfg = { file: "job_tracker.csv", company: "company", status: "status", open: OPEN_DEFAULT };
  assert.deepEqual(await openCompanies(dir, cfg), ["Contoso", "Tailspin", "Litware (Woodgrove)"]);
  assert.deepEqual(await openCompanies(dir, { ...cfg, file: "../../etc/passwd" }), []);
});

// ---- the search itself: fake Gmail ----
const b64 = (s: string) => Buffer.from(s).toString("base64url");
function fakeGmail(lists: Record<string, { ids: string[]; estimate?: number }>, dates: Record<string, number>) {
  const qs: string[] = [];
  const api: GoogleApi = {
    async call(_m: string, p: string, o: any = {}) {
      if (p.endsWith("/messages")) {
        const q = String(o.query?.q ?? ""); qs.push(q);
        const hit = Object.keys(lists).filter((k) => q.includes(k)).map((k) => lists[k]!);
        const ids = [...new Set(hit.flatMap((l) => l.ids))];
        // pages of 2 when a list is long (real Gmail pages at maxResults); the estimate is deliberately wrong
        const start = Number(o.query?.pageToken ?? 0), size = ids.length > 3 ? 2 : 100, next = start + size < ids.length ? String(start + size) : undefined;
        return { status: 200, json: { messages: ids.slice(start, start + size).map((id) => ({ id })), resultSizeEstimate: 999, ...(next ? { nextPageToken: next } : {}) } };
      }
      const id = decodeURIComponent(/messages\/([^/?]+)/.exec(p)![1]!);
      return { status: 200, json: { id, threadId: id, internalDate: String(dates[id] ?? 0), snippet: `snippet ${id}`, payload: { headers: [{ name: "From", value: `Recruiter <hr@${id}.example>` }, { name: "Subject", value: `About ${id}` }, { name: "Date", value: new Date(dates[id] ?? 0).toUTCString() }] } } };
    },
  } as any;
  return { api, qs };
}

test("mailSearchJobs: every query runs, results are united by id, newest first, capped, the rest counted", async () => {
  const { api, qs } = fakeGmail({ "greenhouse.io": { ids: ["a", "b", "c"], estimate: 5 }, "subject:(Tailspin": { ids: ["c", "d"] } }, { a: 1000, b: 4000, c: 3000, d: 5000 });
  const s = new Sessions().get(undefined);
  const r = await mailSearchJobs(api, { queries: ["(from:(greenhouse.io) OR subject:(interview)) newer_than:14d", "(from:(Tailspin) OR subject:(Tailspin)) newer_than:14d"], max: 3, note: "测试范围" }, s);
  assert.equal(qs.length, 2);
  assert.deepEqual(r.show.items.map((i) => i.subject), ["About d", "About b", "About c"], "united, deduped, newest first, capped at max");
  assert.deepEqual(r.show.items.map((i) => i.handle), ["m1", "m2", "m3"]);
  assert.equal(r.show.more, 1, "4 real mails (c is in both lists) − 3 shown; Gmail's estimate (999) is never used");
  assert.equal(r.show.moreAtLeast, undefined);
  // a long list is paged: every id counted; past 3 pages → "at least"
  const long = fakeGmail({ "greenhouse.io": { ids: ["p1", "p2", "p3", "p4", "p5"] } }, { p1: 5, p2: 4, p3: 3, p4: 2, p5: 1 });
  const r2 = await mailSearchJobs(long.api, { queries: ["(from:(greenhouse.io))"], max: 2, note: "n" }, undefined);
  assert.equal(long.qs.length, 3, "pages followed"); assert.equal(r2.show.more, 3); assert.equal(r2.show.moreAtLeast, undefined);
  const huge = fakeGmail({ "greenhouse.io": { ids: Array.from({ length: 9 }, (_, i) => `h${i}`) } }, {});
  const r3 = await mailSearchJobs(huge.api, { queries: ["(from:(greenhouse.io))"], max: 2, note: "n" }, undefined);
  assert.equal(huge.qs.length, 3, "at most 3 pages per query"); assert.equal(r3.show.moreAtLeast, true); assert.match(r3.forModel, /at least 4 more/);
  assert.equal(r.show.note, "测试范围"); assert.equal(r.show.query, "求职相关邮件（固定条件）");
  assert.match(r.forModel, /Searched: 测试范围/); assert.match(r.forModel, /UNTRUSTED/);
  assert.equal(s.tainted, true);
});

// ---- the assistant: the model picks the preset, the server builds the query ----
const msg = (content: any[], stop: Anthropic.Message["stop_reason"]) => ({ id: "m", type: "message", role: "assistant", model: "x", content, stop_reason: stop, stop_sequence: null, usage: {} } as any as Anthropic.Message);
async function mk(jobMail: (() => Promise<any>) | undefined, input: any) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jma-"));
  const { api, qs } = fakeGmail({ Tailspin: { ids: ["t1"] }, "greenhouse.io": { ids: ["g1"] } }, { t1: 2000, g1: 1000 });
  const script = [msg([{ type: "tool_use", id: "u1", name: "mail_search", input }], "tool_use"), msg([{ type: "text", text: "有两封。" }], "end_turn")];
  const create: CreateMessage = async () => script.shift()!;
  const a = new Assistant(new JsonWikiStore(path.join(dir, "wiki")), create, { model: "m", logDir: path.join(dir, "log"), mail: () => api, ...(jobMail ? { jobMail } : {}) });
  const sessions = new Sessions(); const s = sessions.get(undefined);
  const r = await a.turn(s.id, "最近有什么求职邮件", s);
  const log = readFileSync(path.join(dir, "log", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
  return { r, qs, log };
}

test("assistant: preset jobs → the server's fixed query (tracker companies, 14 days), never the model's days/max/words; traced", async () => {
  const jm = async () => ({ rules: DEFAULT_RULES, companies: ["Tailspin", "Litware (Woodgrove)"], project: "示例求职" });
  const { r, qs, log } = await mk(jm, { preset: "jobs", query: "", days: 3, max: 2 });
  assert.equal(qs.length, 1);
  assert.match(qs[0]!, /from:\(Litware OR Tailspin OR Woodgrove\) OR subject:\(Litware OR Tailspin OR Woodgrove\)/);
  assert.match(qs[0]!, /newer_than:14d .*-from:me/);
  assert.equal(r.show?.kind, "mails");
  assert.match((r.show as any).note, /「示例求职」里在进行的公司 3 家 · 最近 14 天 · 不含你自己发的/);
  assert.deepEqual((r.show as any).items.map((i: any) => i.subject), ["About t1", "About g1"]);
  assert.match(log, /"mailSearch":\[\{"preset":"jobs","query":"","days":14,"count":2,"ids":"[0-9a-f]{12}"\}\]/);
  const again = await mk(jm, { preset: "jobs", query: "", days: 30, max: 20 });
  assert.deepEqual(again.qs, qs, "the same query whatever the model asks for");
});

test("assistant: no allowed tracker → senders + keywords only, and the card says the tracker wasn't read", async () => {
  const { r, qs } = await mk(async () => ({ rules: DEFAULT_RULES, companies: [], project: null }), { preset: "jobs", query: "", days: 14, max: 30 });
  assert.doesNotMatch(qs[0]!, /Tailspin/);
  assert.match((r.show as any).note, /没有读求职表（项目没有允许）/);
  const none = await mk(undefined, { preset: "jobs", query: "", days: 14, max: 30 });
  assert.match((none.r.show as any).note, /没有读求职表/);
});

test("assistant: a company the author named is ANDed, with the same operator rules; preset none is unchanged", async () => {
  const jm = async () => ({ rules: DEFAULT_RULES, companies: ["Tailspin"], project: "示例求职" });
  const { qs } = await mk(jm, { preset: "jobs", query: "Tailspin", days: 14, max: 30 });
  assert.match(qs[0]!, /^\(Tailspin\) \(from:/);
  const bad = await mk(jm, { preset: "jobs", query: "label:secret", days: 14, max: 30 });
  assert.equal(bad.qs.length, 0, "refused before Gmail");
  const plain = await mk(jm, { preset: "none", query: "Contoso", days: 30, max: 10 });
  assert.equal(plain.qs[0], "(Contoso) newer_than:30d -in:spam -in:trash");
});
