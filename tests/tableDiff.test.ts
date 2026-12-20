import { test } from "node:test";
import assert from "node:assert/strict";
import { cellChange, describeCell, describeTable, parseCsv, tableDiff } from "../src/core/tableDiff";
import { diffSummary } from "../src/core/agents";

// PLAN_DEMO_FIXES Fix 3 — a table change as cells. Synthetic rows shaped like a typical job-application tracker
// (id first, company + role, a long `fit_notes` where the newest note goes in front, separated by " || ").

const HEAD = "id,priority,status,date_applied,company,role,location,source,link,fit_notes,cv_angle,interview_at";
const OLD_NOTES = "INTERVIEW 1 DONE 2026-10-22: good chat with the hiring manager; questionnaire to follow || APPLIED 2026-10-16 via LinkedIn Easy Apply, " + "x".repeat(1500);
const row = (id: string, company: string, role: string, notes: string, status = "Interviewing") =>
  `${id},A-,${status},2026-10-16,${company},${role},"Hybrid (Example City, 2 days)",LinkedIn,https://example.com/${id},"${notes.replace(/"/g, '""')}",PM,`;

test("parseCsv: quotes, doubled quotes, commas and newlines inside cells, BOM, CRLF", () => {
  const rows = parseCsv('﻿a,b,c\r\n1,"x, y","he said ""hi"""\r\n2,"line1\nline2",\r\n');
  assert.deepEqual(rows, [["a", "b", "c"], ["1", "x, y", 'he said "hi"'], ["2", "line1\nline2", ""]]);
  assert.deepEqual(parseCsv("a,b\n1,2"), [["a", "b"], ["1", "2"]], "no trailing newline");
});

test("the demo's change: a note PREPENDED to a 2 KB fit_notes cell → only the inserted text, labelled company · role", () => {
  const before = [HEAD, row("acme-pm", "Acme (Acme Group)", "Product Manager", OLD_NOTES), row("contoso-pm", "Contoso", "PM", "n")].join("\n") + "\n";
  const NEW = "QUESTIONNAIRE ANSWERED 2026-10-30: 8 answers sent; they will reply next week. || ";
  const after = [HEAD, row("acme-pm", "Acme (Acme Group)", "Product Manager", NEW + OLD_NOTES), row("contoso-pm", "Contoso", "PM", "n")].join("\n") + "\n";
  const t = tableDiff("job_tracker.csv", before, after)!;
  assert.equal(t.changed.length, 1); assert.equal(t.added.length + t.removed.length, 0);
  const r = t.changed[0]!;
  assert.equal(r.key, "acme-pm"); assert.equal(r.label, "Acme (Acme Group) · Product Manager");
  assert.equal(r.cells.length, 1); assert.equal(r.cells[0]!.kind, "prepend"); assert.equal(r.cells[0]!.inserted, NEW);
  const lines = describeTable(t);
  assert.deepEqual(lines, [
    "job_tracker.csv · 1 行有改动",
    "  Acme (Acme Group) · Product Manager（acme-pm）",
    "    fit_notes：开头新增「QUESTIONNAIRE ANSWERED 2026-10-30: 8 answers sent; they will reply next week. ||」",
  ]);
  assert.ok(lines.join("\n").length < 300, "short — the 1,500-char tail is not shown");
});

test("cells: append, replace, filled, cleared; long values clamped to 300 chars", () => {
  assert.equal(describeCell(cellChange("fit_notes", "a", "a || b")), "fit_notes：末尾新增「|| b」");
  assert.equal(describeCell(cellChange("status", "Applied", "Rejected")), "status：「Applied」→「Rejected」");
  assert.equal(describeCell(cellChange("interview_at", "", "2026-11-04 10:00")), "interview_at：新填「2026-11-04 10:00」");
  assert.equal(describeCell(cellChange("interview_at", "2026-11-04", "")), "interview_at：清空（原来是「2026-11-04」）");
  const long = describeCell(cellChange("x", "a", "b".repeat(1000)));
  assert.ok([...long].length < 330); assert.match(long, /…」/, "clamped");
});

test("rows added and removed; a cell with an embedded newline; a trailing-newline-only change is no change", () => {
  const before = `${HEAD}\n${row("a", "A", "PM", "one")}\n${row("b", "B", "PM", "two")}\n`;
  const after = `${HEAD}\n${row("a", "A", "PM", "one\nmore")}\n${row("c", "C", "PM", "three")}`;
  const t = tableDiff("t.csv", before, after)!;
  assert.deepEqual(t.added.map((x) => x.key), ["c"]); assert.deepEqual(t.removed.map((x) => x.key), ["b"]);
  assert.equal(t.changed[0]!.cells[0]!.inserted, "\nmore");
  assert.deepEqual(describeTable(t).slice(-2), ["  新增一行：C · PM（c）", "  删除一行：B · PM（b）"]);
  const same = tableDiff("t.csv", `${HEAD}\n${row("a", "A", "PM", "x")}\n`, `${HEAD}\n${row("a", "A", "PM", "x")}`)!;
  assert.equal(same.changed.length + same.added.length + same.removed.length, 0);
});

test("can't key it → null (plain diff): duplicate keys, empty key, header changed; no row-index guessing", () => {
  assert.equal(tableDiff("t.csv", "id,a\n1,x\n1,y\n", "id,a\n1,x\n1,z\n"), null);
  assert.equal(tableDiff("t.csv", "id,a\n,x\n", "id,a\n,y\n"), null);
  assert.equal(tableDiff("t.csv", "id,a\n1,x\n", "id,b\n1,x\n"), null);
  assert.equal(tableDiff("t.csv", "", "id,a\n1,x\n"), null, "a new file");
});

test("more than 20 changed rows → 20 shown + a count", () => {
  const mk = (s: string) => [HEAD, ...Array.from({ length: 25 }, (_, i) => row(`r${i}`, `C${i}`, "PM", "n", s))].join("\n");
  const lines = describeTable(tableDiff("t.csv", mk("Applied"), mk("Rejected"))!);
  assert.match(lines[0]!, /25 行有改动/); assert.equal(lines.at(-1), "  …还有 5 行（完整差异在任务卡片里）");
});

test("secrets in cells are redacted like the raw diff", () => {
  const t = tableDiff("t.csv", "id,note\n1,x\n", "id,note\n1,key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789\n")!;
  assert.doesNotMatch(JSON.stringify(t), /abcdefghijklmnopqrstuvwxyz0123456789/);
});

test("diffSummary: red first-class, tables as cells, generated quiet, others path +N −N; deterministic", () => {
  const t = tableDiff("job_tracker.csv", "id,status\n1,Applied\n", "id,status\n1,Rejected\n")!;
  const d = { files: [{ path: "CLAUDE.md", add: 1, del: 0, red: "助手 / 工具 / git 的配置文件" }, { path: "job_tracker.csv", add: 1, del: 1 }, { path: "jobs_data.js", add: 1, del: 1, generated: true }, { path: "notes.md", add: 3, del: 0 }], text: "", truncated: false, red: [], tables: [t] };
  const s = diffSummary(d);
  assert.equal(s, ["⚠ CLAUDE.md  +1 −0（助手 / 工具 / git 的配置文件）", "job_tracker.csv · 1 行有改动", "  1", "    status：「Applied」→「Rejected」", "jobs_data.js（构建生成，随表格一起更新）", "notes.md  +3 −0"].join("\n"));
  assert.equal(diffSummary(d), s);
});

test("a long cell changed in the middle / in two places → each change on its own line, with where it is (overall-acceptance run)", () => {
  const before = "QUESTIONNAIRE ANSWERED 2026-10-30: 8 answers sent. NEXT: wait for their reply (interview invite or not). || PROGRESSED 2026-10-30: CV shortlisted, asked 8 questions. || APPLIED 2026-10-16";
  const mid = cellChange("fit_notes", before, before.replace("(interview invite or not).", "(interview invite or not). 整体验收，可忽略"));
  assert.equal(mid.kind, "edit"); assert.equal(mid.hunks!.length, 1); assert.equal(mid.hunks![0]!.op, "insert");
  assert.match(describeCell(mid), /^fit_notes：新增「整体验收，可忽略」（接在「…[^」]*\(interview invite or not\)\.」后面）$/);
  // what the run really looked like: a note PREPENDED and, unannounced, a sentence REMOVED further on
  const two = cellChange("fit_notes", before, "NOTE 2026-10-30: 整体验收，可忽略 || " + before.replace(" NEXT: wait for their reply (interview invite or not).", ""));
  assert.equal(two.kind, "edit");
  const text = describeCell(two);
  assert.match(text, /^fit_notes：2 处改动\n {6}· 新增「NOTE 2026-10-30: 整体验收，可忽略 \|\|」（在开头）\n {6}· 删掉「NEXT: wait for their reply \(interview invite or not\)\.」（接在「…/);
  const rep = cellChange("fit_notes", before, before.replace("asked 8 questions", "asked 9 questions"));
  assert.match(describeCell(rep), /^fit_notes：「8」改成「9」（接在「…/);
  assert.equal(describeCell(cellChange("status", "Applied", "Rejected")), "status：「Applied」→「Rejected」", "short cells whole");
});
