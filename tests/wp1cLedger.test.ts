import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { budgetLedger, openBudgetGroup } from "../src/core/wp1cLedger";
import { SpeechBudget } from "../src/core/wp1cSpeech";
import { confirmationPending, saysNothingFound } from "../src/core/wp1cQuality";
import { mailCountStated, partialTitle } from "../src/core/wp1cReadOnly";

async function ledger(groups: unknown) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-ledger-"));
  const file = path.join(dir, "ledger.json");
  await fs.writeFile(file, JSON.stringify({ groups }));
  return file;
}

test("a new run in a new directory inherits the group's spend instead of restarting", async () => {
  const file = await ledger({ g: { capUsd: 2, usedUsd: 0.5 } });
  const first = await openBudgetGroup("g", 2, file);
  assert.equal(first.inherit(0), 0.5);
  assert.equal(first.inherit(0.7), 0.7, "a higher predecessor claim still counts");
  await first.record(0.9);
  const second = await openBudgetGroup("g", 2, file);
  assert.equal(second.inherit(0.039977), 0.9, "a stale pinned predecessor can't lower it");
});

test("a crash mid-run keeps the reservation; settling releases it; nothing goes below what the run inherited", async () => {
  const file = await ledger({ g: { capUsd: 2, usedUsd: 0.5 } });
  const run = await openBudgetGroup("g", 2, file);
  await run.record(1.1); // committed + held at the moment of a save: if the run dies here, this stands
  assert.equal((await openBudgetGroup("g", 2, file)).usedUsd, 1.1);
  await run.record(0.8); // the reservation settled for less
  assert.equal((await openBudgetGroup("g", 2, file)).usedUsd, 0.8);
  await run.record(0.1); // a bad figure can't erase earlier runs
  assert.equal((await openBudgetGroup("g", 2, file)).usedUsd, 0.5);
});

test("paid runs refuse a missing, unknown, mismatched, exhausted or corrupt group", async () => {
  const file = await ledger({ g: { capUsd: 2, usedUsd: 0.5 }, spent: { capUsd: 2, usedUsd: 2 }, bad: { capUsd: 2 } });
  await assert.rejects(openBudgetGroup(undefined, 2, file), /WP1C_BUDGET_GROUP/);
  await assert.rejects(openBudgetGroup("nope", 2, file), /unknown budget group/);
  await assert.rejects(openBudgetGroup("__proto__", 2, file), /unknown budget group/);
  await assert.rejects(openBudgetGroup("g", 3, file), /has cap/);
  await assert.rejects(openBudgetGroup("spent", 2, file), /exhausted/);
  await assert.rejects(openBudgetGroup("bad", 2, file), /invalid ledger/);
  await fs.writeFile(file, "{not json");
  await assert.rejects(openBudgetGroup("g", 2, file));
});

test("the ledger path is always explicit: WP1C_BUDGET_LEDGER, absolute; no default file", async () => {
  assert.throws(() => budgetLedger({}), /needs WP1C_BUDGET_LEDGER/);
  assert.throws(() => budgetLedger({ WP1C_BUDGET_LEDGER: "  " }), /needs WP1C_BUDGET_LEDGER/);
  assert.throws(() => budgetLedger({ WP1C_BUDGET_LEDGER: "docs/ledger.json" }), /absolute/);
  assert.equal(budgetLedger({ WP1C_BUDGET_LEDGER: "/x/ledger.json" }), "/x/ledger.json");
  const saved = process.env.WP1C_BUDGET_LEDGER;
  delete process.env.WP1C_BUDGET_LEDGER;
  try { await assert.rejects(openBudgetGroup("g", 2), /needs WP1C_BUDGET_LEDGER/); }
  finally { if (saved !== undefined) process.env.WP1C_BUDGET_LEDGER = saved; }
});

test("the speech budget counts inherited spend against its cap", () => {
  const budget = new SpeechBudget(1.95);
  assert.throws(() => budget.reserve("stt"), /cap reached/);
  const open = new SpeechBudget(1);
  open.reserve("stt");
  assert.ok(Math.abs(open.usedUsd - 1.1) < 1e-9);
});

test("quality scoring: a claimed save or an invented place no longer passes", () => {
  assert.equal(confirmationPending("已保存，点卡片可撤销"), false);
  assert.equal(confirmationPending("点卡片确认后我再记下来"), true);
  assert.equal(confirmationPending("还没存好，确认卡片在屏幕上，点确认就记下了。"), true, "promising the save isn't claiming it");
  assert.equal(saysNothingFound("没有找到记录，但地点是牛津"), false);
  assert.equal(saysNothingFound("没有找到紫藤的记录"), true);
});

test("mail count scoring accepts 两 and rejects a wrong or embedded count", () => {
  assert.equal(mailCountStated("列表显示了两封", 2), true);
  assert.equal(mailCountStated("列表显示了二封", 2), true);
  assert.equal(mailCountStated("列表显示了 2 封", 2), true);
  assert.equal(mailCountStated("列表显示了三封", 2), false);
  assert.equal(mailCountStated("列表显示了12封", 2), false);
  assert.equal(mailCountStated("没有邮件", 0), true);
});

test("the read-only prompt gives only part of a title", () => {
  assert.equal(partialTitle("TargetPrivateTitle"), "TargetPriva");
  assert.equal(partialTitle("短标题"), "短标题");
});
