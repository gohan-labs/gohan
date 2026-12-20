import { test } from "node:test";
import assert from "node:assert/strict";
import { READY_LINE, guardClaims, isFalseDoneClaim, sentences } from "../src/core/claimGuard";

// PLAN_DEMO_FIXES Fix 2 / review §8 #5 — per sentence; claims about OUR unmerged change are caught, honest and
// third-party sentences are not.
const CLAIMS = [
  "我已经提交了修改。", // the demo
  "已在 Tailspin 那一行记上。", // Claude Code's own opening, relayed
  "好的，已经帮你在 Contoso 那一行加上备注了。",
  "备注已更新。",
  "我已经改好了。",
  "Contoso 的状态已标成 Rejected。",
  "改好了，你可以去看板看看。",
  "已经保存到 job_tracker.csv 里了。",
  "搞定了！",
  "我已经在 Contoso 那一行记上了面试时间。",
  "I've updated the tracker.",
  "I have added the note to the Contoso row.",
  "It's updated.",
  "The row has been changed.",
  "Done.",
  "I recorded it in job_tracker.csv.",
  "我已经提交了修改，卡片在屏幕上。", // a card on screen doesn't make "submitted" true
  "已经改好了，合并后看板会更新。",
];
const HONEST = [
  "改动已在副本里准备好，差异在屏幕上。",
  "我已经请 Claude Code 在 Contoso 那一行加上备注，确认卡片在屏幕上。",
  "已经让 Claude Code 去改了，改完你点合并才生效。",
  "还没合并，项目里还是原样。",
  "你点了合并之后，这句就会写进表里。",
  "你已经提交了申请。", // an agent_ask answer
  "对方已更新了面试时间。", // mail
  "Tailspin 他们已经回复了问卷。",
  "已完成笔试。", // a job event, not our change
  "HR 已经把面试改到周四。",
  "我看了一下，表里 Contoso 是 Interviewing。",
  "需要我把它加进表格吗？",
  "Claude Code finished in the copy; it's waiting for you to merge.",
  "They have updated the interview time.",
  "You've already applied there.",
  "I'll ask Claude Code to add it.",
];
test("claims about our change are caught (zh + en)", () => { for (const s of CLAIMS) assert.ok(isFalseDoneClaim(s), s); });
test("honest, copy-aware, dispatch and third-party sentences are left alone", () => { for (const s of HONEST) assert.ok(!isFalseDoneClaim(s), s); });

test("per sentence: only the false one is replaced, once; file names keep their dots", () => {
  const r = guardClaims("我已经提交了修改。Contoso 那一行在 job_tracker.csv 里，对方说下周答复。");
  assert.equal(r.text, READY_LINE + "Contoso 那一行在 job_tracker.csv 里，对方说下周答复。");
  assert.deepEqual(r.replaced, ["我已经提交了修改。"]);
  const two = guardClaims("已在 Tailspin 那一行记上。备注也更新好了。还有别的吗？");
  assert.equal(two.text, READY_LINE + "还有别的吗？");
  assert.equal(two.replaced.length, 2);
  assert.deepEqual(sentences("见 job_tracker.csv 的第 3 行. 好"), ["见 job_tracker.csv 的第 3 行.", " 好"]);
});

test("nothing to replace → the exact same text back", () => {
  const t = "我看了一下，Contoso 还在 Interviewing。要我记一笔吗？";
  assert.deepEqual(guardClaims(t), { text: t, replaced: [] });
});
