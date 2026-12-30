import { test } from "node:test";
import assert from "node:assert/strict";
import { setupSteps, type SetupFacts } from "../src/core/setupSteps";

// docs/gohan/21 §5.1, §21; reordered by layer in docs/gohan/47 §1.1 (author 11-27); 70 A10 (author 12-29): two required
// steps — the keys, a first sentence — then the optional nightly diary, then 工具 (Google) and 任务 (Claude Code and Codex,
// the projects), all optional.
const ready = [{ id: "claude", label: "Claude Code", state: "ready" }, { id: "codex", label: "Codex", state: "ready" }];
const base: SetupFacts = { missingKeys: [], nightly: { enabled: true, installed: true }, spoken: true, agents: ready, subscription: true, googleLinked: false, policy: true, projects: 3, later: false };
const step = (s: ReturnType<typeof setupSteps>, id: string) => s.steps.find((x) => x.id === id)!;
const fresh: SetupFacts = { missingKeys: ["Anthropic", "OpenAI"], nightly: { enabled: false, installed: false }, spoken: false, agents: [{ id: "claude", label: "Claude Code", state: "login" }, { id: "codex", label: "Codex", state: "missing" }], subscription: false, googleLinked: false, policy: false, projects: 2, later: false };

test("all done: complete — the optional layers don't count", () => {
  const s = setupSteps(base);
  assert.deepEqual(s.steps.map((x) => x.id), ["keys", "talk", "nightly", "google", "agents", "projects"]);
  assert.deepEqual(s.steps.map((x) => x.group), ["core", "core", "core", "tools", "tasks", "tasks"]);
  assert.equal(s.remaining, 0);
  assert.equal(s.complete, true);
  assert.equal(step(s, "google").done, false);
});

test("70 A10: a fresh install — exactly the keys and the first sentence are required; the nightly diary is optional", () => {
  const s = setupSteps(fresh);
  assert.equal(step(s, "nightly").optional, true, "the nightly diary is optional");
  assert.deepEqual(s.steps.filter((x) => !x.optional).map((x) => x.id), ["keys", "talk"]);
  assert.match(step(s, "nightly").title, /（可选）$/);
  assert.equal(s.remaining, 2);
  assert.equal(s.complete, false);
  assert.match(step(s, "keys").line, /Anthropic、OpenAI/);
});

test("47 §1.1: Claude Code / Codex and the projects are optional (任务) — not done, still complete", () => {
  const s = setupSteps({ ...fresh, missingKeys: [], nightly: { enabled: true, installed: true }, spoken: true });
  for (const id of ["agents", "projects"]) {
    assert.equal(step(s, id).optional, true, `${id} optional`);
    assert.equal(step(s, id).group, "tasks");
    assert.equal(step(s, id).done, false);
  }
  assert.equal(step(s, "google").group, "tools");
  assert.equal(s.remaining, 0);
  assert.equal(s.complete, true, "the agents and projects never hold setup open");
  assert.match(step(s, "agents").line, /还不能用：Claude Code、Codex/);
});

test("47 §1.1: the nightly step needs the switch on AND the job really there — 70 A10: off never holds setup open", () => {
  assert.equal(step(setupSteps({ ...base, nightly: { enabled: true, installed: false } }), "nightly").done, false);
  assert.equal(step(setupSteps({ ...base, nightly: { enabled: false, installed: true } }), "nightly").done, false);
  const off = setupSteps({ ...base, nightly: { enabled: false, installed: false } });
  assert.equal(off.remaining, 0, "the diary left off is not a step still to do");
  assert.equal(off.complete, true);
  assert.equal(step(setupSteps(base), "nightly").done, true);
});

test("47 §1.1: the first sentence is its own required step", () => {
  const s = setupSteps({ ...base, spoken: false });
  assert.equal(step(s, "talk").done, false);
  assert.equal(step(s, "talk").href, "/");
  assert.equal(s.remaining, 1);
});

test("the subscription tick is not part of the agents step — only a pointer while it is off", () => {
  const off = setupSteps({ ...base, subscription: false });
  assert.equal(step(off, "agents").done, true);
  assert.equal(off.complete, true);
  assert.match(step(off, "agents").note!, /^可选：.*勾选同意/, "said as a choice, not a to-do (21 §23.3 S2-5)");
  assert.equal(step(setupSteps(base), "agents").note, undefined);
});

test("a data copy that doesn't use the agents: nothing to set up there", () => {
  assert.equal(step(setupSteps({ ...base, agents: ready.map((a) => ({ ...a, state: "off" })) }), "agents").done, true);
  assert.equal(step(setupSteps({ ...base, agents: [ready[0]!, { id: "codex", label: "Codex", state: "unverified" }] }), "agents").done, false);
});

test("projects: 以后再说 kept — not 'done', says what it means; none found → done; confirmed wins", () => {
  const later = setupSteps({ ...base, policy: false, later: true });
  assert.equal(later.complete, true);
  assert.equal(step(later, "projects").done, false, "以后再说 is not a decision");
  assert.equal(step(later, "projects").later, true);
  assert.match(step(later, "projects").line, /一个项目也不看/);
  assert.equal(step(setupSteps({ ...base, policy: false }), "projects").later, undefined);
  assert.equal(step(setupSteps({ ...base, policy: false, projects: 0 }), "projects").done, true);
  assert.equal(step(setupSteps({ ...base, policy: true, later: true }), "projects").later, undefined, "confirmed wins over 以后再说");
});

test("one key missing keeps setup open", () => {
  const s = setupSteps({ ...base, missingKeys: ["OpenAI"] });
  assert.equal(s.complete, false);
  assert.equal(s.remaining, 1);
});

test("47 §1.3: no technical words in the setup copy (API / 额度 aside)", () => {
  const all = [setupSteps(base), setupSteps(fresh), setupSteps({ ...fresh, later: true, homeMoodAsked: false })]
    .flatMap((s) => s.steps.flatMap((x) => [x.title, x.line, x.note ?? "", x.action]));
  for (const t of all) assert.doesNotMatch(t, /npm|launchd|launchctl|plist|安装|终端|\.env|已关掉|还没安装/, t);
});
