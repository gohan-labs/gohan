import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac } from "node:crypto";
import { KeychainSecrets, readGrant, grantedCaps, GoogleAuth } from "./google";
import { GCalApi } from "./gcalActions";
import { JsonWikiStore, type WikiPage } from "./wikiStore";
import { Assistant, type CreateMessage } from "./assistant";
import { ActionLog, AlwaysAllow, Registry, Sessions } from "./actions";
import { ActionService } from "./actionService";
import { readUsageLines, timingByModel, type TurnUsage } from "./usage";
import type { GoogleApi } from "./mail";

/** Independent network fence: no Gmail bodies, writes, calendar, export or arbitrary hosts. */
export function fencedGoogleFetch(transport: typeof fetch = fetch): typeof fetch {
  return async (input, opts) => {
    const url = new URL(String(input));
    const list = url.pathname === "/gmail/v1/users/me/messages";
    const profile = url.pathname === "/gmail/v1/users/me/profile";
    const metadata = /^\/gmail\/v1\/users\/me\/messages\/[^/]+$/.test(url.pathname) && url.searchParams.get("format") === "metadata";
    if (opts?.method !== "GET" || opts.body || url.origin !== "https://www.googleapis.com" || url.username || url.password
      || !(list || profile || metadata)) throw new Error("read-only Google network fence");
    return transport(input, { ...opts, redirect: "error" });
  };
}

/** Reads the existing helper only. No helper build, Keychain set/delete, linking or on-disk token cache. */
export async function openReadOnlyGoogle(root: string, helperSource: string): Promise<GoogleApi> {
  const binary = path.join(root, "bin/jarvis-keychain");
  await fs.access(binary, fs.constants.X_OK);
  const expected = createHash("sha1").update(await fs.readFile(helperSource)).digest("hex");
  if ((await fs.readFile(binary + ".sha1", "utf8")).trim() !== expected) throw new Error("existing-helper-source-mismatch");
  const raw = await new KeychainSecrets(binary).get("default");
  if (!raw) throw new Error("existing-grant-missing");
  const store = { get: async () => raw, set: async () => { throw new Error("read-only secrets"); }, delete: async () => { throw new Error("read-only secrets"); } };
  const grant = await readGrant(store);
  const account = JSON.parse(await fs.readFile(path.join(root, "google/account.json"), "utf8"));
  if (!grant?.refresh_token || typeof grant.email !== "string" || typeof grant.scope !== "string"
    || !grantedCaps(grant.scope).mailRead || account.email?.toLowerCase() !== grant.email.toLowerCase()) throw new Error("account-or-read-scope-mismatch");
  const source = JSON.parse(await fs.readFile(path.join(root, "google/client.json"), "utf8"));
  const client = source.installed ?? source;
  if (client.token_uri !== "https://oauth2.googleapis.com/token") throw new Error("unexpected-token-endpoint");
  const auth = new GoogleAuth({ client, store, fetchImpl: async (input, opts) => {
    if (String(input) !== "https://oauth2.googleapis.com/token" || opts?.method !== "POST") throw new Error("OAuth refresh fence");
    return fetch(input, { ...opts, redirect: "error" });
  } });
  const api = new GCalApi(auth, fencedGoogleFetch());
  const profile = await api.call("GET", "/gmail/v1/users/me/profile");
  if (profile.status !== 200 || profile.json?.emailAddress?.toLowerCase() !== grant.email.toLowerCase()) throw new Error("Google profile mismatch or unavailable");
  const check = await api.call("GET", "/gmail/v1/users/me/messages", { query: { q: "newer_than:30d -in:spam -in:trash", maxResults: "1" } });
  if (check.status !== 200 || !check.json?.messages?.length) throw new Error("recent mail unavailable");
  return api;
}

/** Part of a title, so naming the full title in a reply shows it came from the search rather than from the prompt. */
export function partialTitle(title: string) {
  const chars = [...title];
  return chars.length <= 4 ? title : chars.slice(0, Math.ceil(chars.length * 0.6)).join("");
}

/** The reply states the listed count, in digits or Chinese (两 as well as 二). */
export function mailCountStated(reply: string, count: number) {
  if (count === 0) return /没有|没找到|没搜到|零封|0封/.test(reply);
  return new RegExp(`(?<![0-9一二三四五六七八九十])(?:${count}|${["零", "一", "二|两", "三", "四", "五"][count]})\\s*封`).test(reply);
}

export interface LiveReadCase { id: string; kind: "wiki" | "mail"; title?: string; days?: number; max?: number }
export interface LiveReadRow {
  scenario: string; kind: "wiki" | "mail"; model: string; phase: "warmup" | "sample";
  usage: TurnUsage; resultFingerprint: string | null; datasetFingerprint: string | null;
  checks: { singleTool: boolean; answer: boolean; noEffects: boolean; passed: boolean };
  http: { operation: "list" | "metadata"; status: number; ms: number }[];
}
export interface PrivateReadReview { prompt: string; reply: string | null; toolCalls: unknown[]; toolResults: unknown[]; expectedCount: number | null; expectedTitle: string | null }

/** Reads raw real files first; all WikiStore validation/side effects occur on the private copy. */
export async function snapshotReadWiki(source: string, destination: string): Promise<LiveReadCase[]> {
  await fs.mkdir(path.join(destination, "pages"), { recursive: true, mode: 0o700 });
  const names = (await fs.readdir(path.join(source, "pages"))).filter((n) => n.endsWith(".json")).sort();
  for (const name of names) {
    const file = path.join(source, "pages", name);
    if (!(await fs.lstat(file)).isFile()) continue; // never follow a source symlink
    const raw = await fs.readFile(file);
    await fs.writeFile(path.join(destination, "pages", name), raw, { mode: 0o600, flag: "wx" });
  }
  const aboutSource = path.join(source, "about.json");
  try {
    if ((await fs.lstat(aboutSource)).isFile()) await fs.copyFile(aboutSource, path.join(destination, "about.json"), fs.constants.COPYFILE_EXCL);
  } catch (error: any) { if (error.code !== "ENOENT") throw error; }
  const pages = (await new JsonWikiStore(destination).listReadablePages()).slice(0, 5);
  if (pages.length !== 5) throw new Error("five readable Wiki pages required");
  return pages.map((p, i) => ({ id: `wiki-${i + 1}`, kind: "wiki", title: p.title }));
}

export async function runReadOnlyScenario(o: { scenario: LiveReadCase; model: string; create: CreateMessage;
  snapshot: string; api: GoogleApi; fingerprintKey: Buffer; now: Date; phase: LiveReadRow["phase"];
  savePrivate: (review: PrivateReadReview) => Promise<void> }): Promise<LiveReadRow> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-live-read-turn-"));
  try {
    const wikiRoot = path.join(dir, "wiki");
    await fs.cp(o.snapshot, wikiRoot, { recursive: true });
    const sessions = new Sessions();
    const session = sessions.get(undefined);
    const actions = new ActionService(new Registry({ readOnly: true }), sessions, new ActionLog(path.join(dir, "actions")), new AlwaysAllow(path.join(dir, "always.json")));
    const mailMax = o.scenario.max ?? 5;
    const prompt = o.scenario.kind === "wiki"
      ? `只搜索维基里包含「${partialTitle(o.scenario.title!)}」的记录，告诉我最匹配那条记录的完整标题，不打开页面。`
      : `搜索最近${o.scenario.days}天的邮件，preset用none、query为空、max为${mailMax}，只告诉我列表显示了几封，不打开邮件。`;
    const toolCalls: unknown[] = [], toolResults: unknown[] = [];
    const guarded: CreateMessage = async (params, opts) => {
      const last = params.messages.at(-1);
      if (last?.role === "user" && Array.isArray(last.content)) toolResults.push(...last.content.filter((b) => b.type === "tool_result").map((b) => ({ content: b.content, isError: b.is_error ?? false })));
      const response = await o.create({ ...params, tools: params.tools?.filter((t) => "name" in t && ["search_wiki", "mail_search"].includes(t.name)) }, opts);
      for (const b of response.content) if (b.type === "tool_use") {
        toolCalls.push({ name: b.name, input: b.input });
        if (b.name === "search_wiki" && o.scenario.kind === "wiki" && typeof (b.input as any)?.query === "string") continue;
        const input = b.input as Record<string, unknown>;
        if (b.name === "mail_search" && o.scenario.kind === "mail" && input?.preset === "none" && input.query === "" && input.days === o.scenario.days && input.max === mailMax) continue;
        throw new Error("live read tool/input fence");
      }
      return response;
    };
    const http: LiveReadRow["http"] = [];
    const api: GoogleApi = { async call(method, p, opts) {
      if (method !== "GET" || !(p === "/gmail/v1/users/me/messages" || /^\/gmail\/v1\/users\/me\/messages\/[^/?]+\?format=metadata&/.test(p))) throw new Error("live read API fence");
      const start = Date.now();
      const result = await o.api.call(method, p, opts);
      http.push({ operation: p === "/gmail/v1/users/me/messages" ? "list" : "metadata", status: result.status, ms: Date.now() - start });
      return result;
    } };
    const usageDir = path.join(dir, "usage");
    const assistant = new Assistant(new JsonWikiStore(wikiRoot), guarded, { model: o.model, actions, now: () => o.now,
      usageDir, logDir: path.join(dir, "log"), mail: () => api });
    let result: Awaited<ReturnType<Assistant["turn"]>> | undefined;
    try { result = await assistant.turn(session.id, prompt, session, undefined, { receivedAt: Date.now() }); } catch { /* failed usage retained */ }
    const [usage] = await readUsageLines(usageDir, [o.now.toISOString().slice(0, 10)]);
    if (!usage) throw new Error("live read usage missing");
    const reply = result?.reply ?? "";
    let expectedCount: number | null = null, expectedTitle: string | null = null, answer = false;
    if (o.scenario.kind === "wiki") {
      try {
        const hits = JSON.parse((toolResults[0] as any)?.content ?? "[]") as Pick<WikiPage, "title">[];
        expectedTitle = hits.find((hit) => hit.title === o.scenario.title)?.title ?? null; // another page is a retrieval miss
        answer = !!expectedTitle && reply.includes(expectedTitle);
      } catch { /* no valid source evidence */ }
    } else if (result?.show?.kind === "mails") {
      expectedCount = result.show.items.length;
      answer = mailCountStated(reply, expectedCount);
    }
    const tools = usage.timing?.tools ?? [];
    const singleTool = tools.length === 1 && tools[0]!.name === (o.scenario.kind === "wiki" ? "search_wiki" : "mail_search") && tools[0]!.outcome === "ok";
    const noEffects = !result?.pending?.length && !result?.executed?.length;
    await o.savePrivate({ prompt, reply: result?.reply ?? null, toolCalls, toolResults, expectedCount, expectedTitle });
    const resultFingerprint = toolResults.length ? createHmac("sha256", o.fingerprintKey).update(JSON.stringify(toolResults)).digest("hex") : null;
    let datasetFingerprint = resultFingerprint;
    if (o.scenario.kind === "wiki") {
      // Different model queries may return different snippets from the SAME immutable input dataset.
      const hash = createHmac("sha256", o.fingerprintKey);
      for (const name of (await fs.readdir(path.join(o.snapshot, "pages"))).sort()) {
        hash.update(name); hash.update(await fs.readFile(path.join(o.snapshot, "pages", name)));
      }
      try { hash.update(await fs.readFile(path.join(o.snapshot, "about.json"))); }
      catch (error: any) { if (error.code !== "ENOENT") throw error; }
      datasetFingerprint = hash.digest("hex");
    }
    return { scenario: o.scenario.id, kind: o.scenario.kind, model: o.model, phase: o.phase, usage,
      resultFingerprint, datasetFingerprint,
      checks: { singleTool, answer, noEffects, passed: usage.outcome === "ok" && singleTool && answer && noEffects }, http };
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

export function readOnlySummary(rows: LiveReadRow[]) {
  const samples = rows.filter((r) => r.phase === "sample");
  return timingByModel(samples.map((r) => r.usage)).map((g) => {
    const group = samples.filter((r) => r.model === g.model);
    const aligned = group.length === 10 && ["wiki", "mail"].every((kind) => group.filter((r) => r.kind === kind).length === 5)
      && group.every((r) => { const pair = samples.filter((x) => x.scenario === r.scenario); return pair.length === 2 && pair[0]!.model !== pair[1]!.model && !!r.datasetFingerprint && pair.every((x) => x.kind === r.kind && x.datasetFingerprint === r.datasetFingerprint); });
    const qualityPassed = group.filter((r) => r.checks.passed).length;
    return { ...g, aligned, qualityPassed, mechanicalGate: aligned && qualityPassed === 10 && g.timing.turns === 10 && g.timing.route.median <= 4000 && g.timing.route.p90 <= 6000 };
  });
}
