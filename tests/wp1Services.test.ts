import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { buildServices, sendTurn, type ServiceDeps } from "../src/server/services";
import { snapshotInbox } from "../src/core/inbox";

// PLAN_IMPROVE §12.1 (1.10) — the server's real wiring under test: the registry + ActionService + the outcome hook,
// built with fakes; the turn route's reply shape; the e2e data copy that skips sockets.
async function deps(over: Partial<ServiceDeps> = {}): Promise<ServiceDeps & { dir: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wp1s-"));
  return {
    dir, dataDir: dir, readOnly: false, jobTracker: false, mailDry: () => true,
    docs: () => ({ root: dir } as any), model: "m", createModel: (async () => { throw new Error("no model in this test"); }) as any, transcript: () => [],
    search: { budget: null } as any, exporter: {} as any, exportAvailable: () => [],
    gcal: () => null, calendarRecords: {} as any, agentSvc: {} as any, agentProjects: async () => [],
    gmail: () => null, canSendMail: () => false, self: () => "", mailRecords: {} as any, parse: () => ({}) as any,
    findSource: async () => null,
    inbox: () => {},
    ...over,
  } as any;
}

// the action table: a renamed / re-tiered / no-longer-undoable action fails here (one snapshot, PLAN_IMPROVE 12.1)
const TABLE: Record<string, string> = {
  about_remember: "R1 undo", wiki_bookmark: "R1 undo",
  doc_save_conversation: "R1 undo", doc_save_research: "R1 undo", doc_open: "R0", doc_save_web: "R1 undo",
  search_query: "R2 notifies:executed",
  doc_export: "R1 undo",
  calendar_create: "R1 undo undoable",
  agent_ask_confirm: "R2", agent_change: "R1 undo", agent_merge: "R2 notifies:executed",
  mail_draft: "R1 undo notifies:executed", mail_send: "R2 hold ref",
  project_read_permission: "R2",
};
const describe = (s: any) => [s.tier, s.hold ? "hold" : "", s.undo ? "undo" : "", s.undoable ? "undoable" : "", s.notifies?.length ? `notifies:${s.notifies.join(",")}` : "", s.outcomeRef ? "ref" : ""].filter(Boolean).join(" ");

test("the real registry: every action with its tier / hold / undo / notifies (a snapshot of the server's wiring)", async () => {
  const s = buildServices(await deps());
  const got: Record<string, string> = {};
  for (const t of s.registry.tools()) got[t.name] = describe(s.registry.get(t.name)!.spec);
  assert.deepEqual(got, TABLE);
});

test("read-only flag (live timing runs): only R0 actions exist", async () => {
  const s = buildServices(await deps({ readOnly: true }));
  assert.deepEqual(s.registry.tools().map((t) => t.name), ["doc_open"]);
});

test("the outcome hook is wired: a rejected card reaches the session's inbox as an 'outcome' notice", async () => {
  const pushed: any[] = [];
  const s = buildServices(await deps({ inbox: (sess, kind, text, tasks, key) => pushed.push({ kind, text, key }) }));
  const sess = s.actions.sessions.get(undefined);
  const o = await s.actions.propose(sess, "wiki_bookmark", { note: "周六交房租" });
  assert.equal(o.kind, "card");
  await s.actions.reject((o as any).view.id, sess.id);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].kind, "outcome");
  assert.match(pushed[0].text, /wiki_bookmark/);
  void snapshotInbox;
});

test("sendTurn: 200 with sessionId on success; a failure is a plain line + folded detail + sessionId, never the raw API JSON", async () => {
  const srv = http.createServer((req, res) => {
    const sess = { id: "s1" } as any;
    if (req.url === "/ok") return sendTurn(res, sess, async () => ({ reply: "好", show: null }) as any);
    return sendTurn(res, sess, async () => { throw Object.assign(new Error('{"type":"error","error":{"type":"overloaded_error"}}'), { status: 529 }); });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  const ok = await (await fetch(`http://127.0.0.1:${port}/ok`)).json();
  assert.deepEqual(ok, { reply: "好", show: null, sessionId: "s1" });
  const r = await fetch(`http://127.0.0.1:${port}/fail`);
  const j: any = await r.json();
  assert.equal(r.status, 500);
  assert.equal(j.sessionId, "s1");
  assert.match(j.error, /太忙/);
  assert.equal(j.error.includes("overloaded_error"), false);
  assert.match(j.detail, /HTTP 529/);
  srv.close();
});

test("e2e data copy (L01): a data dir holding a Unix socket copies; the socket is skipped, files kept", async () => {
  const src = await fs.mkdtemp(path.join(os.tmpdir(), "cps-"));
  await fs.mkdir(path.join(src, "tmux"), { recursive: true });
  await fs.writeFile(path.join(src, "a.json"), "{}");
  const sock = path.join(src, "tmux", "s");
  const server = net.createServer().listen(sock);
  await new Promise((r) => server.once("listening", r));
  const dst = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "cpd-")), "copy");
  try {
    const out = execFileSync("python3", [path.resolve("tests/e2e/copydata.py"), src, dst]).toString();
    assert.match(out, /copied/);
    assert.equal(await fs.readFile(path.join(dst, "a.json"), "utf8"), "{}");
    await assert.rejects(fs.lstat(path.join(dst, "tmux", "s")));
  } finally { server.close(); }
});
