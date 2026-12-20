import { promises as fs } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type { Connector, ActionSpec } from "./actions";
import type { AboutKind, WikiStore } from "./wikiStore";
import { ConsentStore, type ProjectSource } from "./sources";

// M5-P0 §2.7 — the first real actions, all local and reversible, to exercise the safety base:
//   about_remember (R1)  "记住我喜欢……"  → an About-me item (undo = forget, only if unedited)
//   wiki_bookmark  (R1)  "记一下"        → a high-priority trace for tonight (undo = remove)
//   project_read_permission (card)        → the just-in-time project permission, now a pending action
// From a TAINTED session (it read untrusted content) a remembered item is only `proposed` and a
// bookmark carries `tainted: true`, so injected text never becomes "the author's" fact (review M7).

const clean = (s: unknown, max: number) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const localDay = () => new Date().toLocaleDateString("sv-SE");

export function localConnector(deps: { wiki: WikiStore; marksDir: string }): Connector {
  const remember: ActionSpec<{ kind: string; text: string }, { kind: AboutKind; text: string }, { id: string; text: string; pendingOnly?: boolean }> = {
    name: "about_remember",
    tier: "R1",
    description: "Remember a fact, goal or preference about the author in their personal wiki ('About me'). Only when the author asks you to remember something about themselves. The author confirms on screen.",
    inputSchema: { type: "object", properties: { kind: { type: "string", enum: ["goal", "preference", "fact"] }, text: { type: "string", description: "One short sentence, in the author's words" } }, required: ["kind", "text"], additionalProperties: false },
    async prepare(input) {
      const kind = (["goal", "preference", "fact"].includes(input.kind) ? input.kind : "fact") as AboutKind;
      const text = clean(input.text, 200);
      if (!text) throw new Error("nothing to remember");
      return { payload: { kind, text }, preview: { title: "记住关于你的一条", fields: [{ label: "类型", value: { goal: "目标", preference: "偏好", fact: "关于我" }[kind] }, { label: "内容", value: text }] } };
    },
    async execute(p, { session }) {
      // the author clicked; still, from a tainted session the item waits in 「等你回复」
      const item = session.tainted ? await deps.wiki.proposeAbout(p.kind, p.text, "assistant (session had read untrusted content)") : await deps.wiki.addAbout(p.kind, p.text);
      return { id: item.id, text: item.text, ...(session.tainted ? { pendingOnly: true } : {}) }; // 0.3: not the author's fact yet
    },
    async undo(r) {
      const it = (await deps.wiki.listAbout()).find((a) => a.id === r.id);
      if (!it) return;
      if (it.text !== r.text) throw new Error("edited since — not undone");
      await deps.wiki.forgetAbout(r.id);
    },
  };

  const bookmark: ActionSpec<{ note: string }, { note: string; day: string }, { id: string; day: string }> = {
    name: "wiki_bookmark",
    tier: "R1",
    description: "Bookmark this moment for tonight's wiki review ('记一下'): a short note of what the author wants remembered. The author confirms on screen.",
    inputSchema: { type: "object", properties: { note: { type: "string", description: "What to remember, in one or two sentences" } }, required: ["note"], additionalProperties: false },
    async prepare(input) {
      const note = clean(input.note, 400);
      if (!note) throw new Error("empty note");
      return { payload: { note, day: localDay() }, preview: { title: "记一下（今晚整理时会用到）", fields: [{ label: "内容", value: note }] } };
    },
    async execute(p, { session }) {
      const id = "m_" + randomBytes(6).toString("hex");
      await fs.mkdir(deps.marksDir, { recursive: true, mode: 0o700 });
      await fs.appendFile(path.join(deps.marksDir, `${p.day}.jsonl`), JSON.stringify({ id, at: new Date().toISOString(), note: p.note, sessionId: session.id, tainted: session.tainted }) + "\n", { mode: 0o600 });
      return { id, day: p.day };
    },
    async undo(r) {
      const f = path.join(deps.marksDir, `${r.day}.jsonl`);
      const lines = (await fs.readFile(f, "utf8").catch(() => "")).split("\n").filter(Boolean);
      await fs.writeFile(f, lines.filter((l) => JSON.parse(l).id !== r.id).map((l) => l + "\n").join(""), { mode: 0o600 });
    },
  };
  return { id: "local", label: "本机", actions: [remember, bookmark] };
}

/** The just-in-time project permission as a pending action. R0 consent semantically (it only lets
 * the assistant READ), but it must always show a card — declared R2 so the policy never auto-runs it.
 * The author's choice (once / always) comes with the click, not from the model. */
export function consentConnector(deps: { dataDir: string; findSource: (id: string) => Promise<ProjectSource | null> }): Connector {
  const permit: ActionSpec<{ sourceId: string; label: string; path: string; day: string }, { sourceId: string; label: string; path: string; day: string }, { sourceId: string; scope: string }> = {
    name: "project_read_permission",
    tier: "R2",
    description: "(internal) ask the author for permission to read a project",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async prepare(input) {
      return { payload: input, preview: { title: `读取「${input.label}」的记录`, fields: [{ label: "项目", value: input.label }, { label: "位置", value: input.path }, { label: "哪一天", value: input.day }] } };
    },
    async execute(p, ctx) {
      const scope = ctx.choice === "always" ? "always" : "once";
      if (scope === "once") ctx.session.onceGrants.add(p.sourceId);
      else {
        const src = await deps.findSource(p.sourceId);
        if (!src) throw new Error("unknown project");
        // author 2026-11-11: the card says "read" and grants only that. Without a memory record of its own, memory would
        // follow the new read grant and the nightly job would start sending this project to the model — so a project
        // with no memory decision yet gets an explicit "off", in the same write; nightly memory is switched on only on
        // the project page.
        await new ConsentStore(deps.dataDir).grantReadOnly(src);
      }
      return { sourceId: p.sourceId, scope };
    },
  };
  return { id: "consent", label: "授权", actions: [permit] };
}
