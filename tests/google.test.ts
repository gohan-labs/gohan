import { projectRoot } from "../src/core/env";
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GoogleAuth, KeychainSecrets, LinkError, MemorySecrets, RelinkNeeded, SCOPE_CAL, SCOPE_GMAIL_READ, grantedCaps, missingCapsText, emailFromIdToken, linkGoogle, pkce, readGrant, ensureKeychainHelper } from "../src/core/google";

// P-C phase 1 (PLAN_CALENDAR v2 §1 + review #4 #7): the link flow against a FAKE Google (no network).

const jwt = (p: object) => `x.${Buffer.from(JSON.stringify(p)).toString("base64url")}.y`;
const client = { client_id: "cid", client_secret: "GOCSPX-test", auth_uri: "https://accounts.example/auth", token_uri: "https://oauth.example/token" };
function fakeGoogle(opts: { scope?: string; email?: string; error?: string } = {}) {
  const posts: { url: string; body: string }[] = [];
  const f = (async (url: string, init: any) => {
    posts.push({ url: String(url), body: String(init?.body ?? "") });
    if (String(url).includes("revoke")) return new Response("{}");
    const b = new URLSearchParams(String(init.body));
    if (b.get("grant_type") === "refresh_token") return new Response(JSON.stringify(opts.error ? { error: opts.error } : { access_token: "ya29.fresh", expires_in: 3600 }), { status: opts.error ? 400 : 200 });
    return new Response(JSON.stringify({ access_token: "ya29.a", refresh_token: "1//refresh", expires_in: 3600, scope: opts.scope ?? `openid ${SCOPE_CAL} https://www.googleapis.com/auth/userinfo.email`, id_token: jwt({ email: opts.email ?? "me@gmail.com", email_verified: true }) }));
  }) as unknown as typeof fetch;
  return { f, posts };
}
/** A "browser": first a forged callback with the wrong state, then the real one. */
const browser = (forgeFirst = true) => async (url: string) => {
  const u = new URL(url);
  const redirect = u.searchParams.get("redirect_uri")!;
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+$/, "loopback on 127.0.0.1 only");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  setTimeout(async () => {
    if (forgeFirst) { const r = await fetch(`${redirect}/?code=evil&state=wrong`); assert.equal(r.status, 400); }
    const ok = await fetch(`${redirect}/?code=good&state=${u.searchParams.get("state")}`);
    assert.doesNotMatch(await ok.text(), /good|state/, "nothing reflected back");
  }, 10);
};

test("link: PKCE + state; a forged callback is refused and doesn't spoil the flow; the grant goes to the store", async () => {
  const store = new MemorySecrets();
  const g = fakeGoogle();
  const r = await linkGoogle({ client, store, openUrl: browser(), fetchImpl: g.f, expectedEmail: "me@gmail.com", timeoutMs: 5000 });
  assert.equal(r.email, "me@gmail.com");
  const body = new URLSearchParams(g.posts[0]!.body);
  assert.equal(body.get("code"), "good");
  assert.ok((body.get("code_verifier") ?? "").length >= 43);
  assert.equal((await readGrant(store))!.refresh_token, "1//refresh");
});

test("link: NO capability ticked → refused and revoked; one box unticked → linked, only that capability off; a different account → refused and revoked", async () => {
  const g1 = fakeGoogle({ scope: "openid email" });
  await assert.rejects(linkGoogle({ client, store: new MemorySecrets(), openUrl: browser(false), fetchImpl: g1.f, timeoutMs: 5000 }), LinkError);
  assert.ok(g1.posts.some((p) => p.url.includes("revoke")));
  const g0 = fakeGoogle({ scope: `openid email ${SCOPE_GMAIL_READ}` }); // calendar unticked, mail ticked
  const s0 = new MemorySecrets();
  await linkGoogle({ client, store: s0, openUrl: browser(false), fetchImpl: g0.f, timeoutMs: 5000 });
  assert.deepEqual(grantedCaps((await readGrant(s0))!.scope), { calendar: false, mailRead: true, mailSend: false, docsRead: false, docsExport: false });
  assert.equal(missingCapsText((await readGrant(s0))!.scope), "日历、发邮件、读 Google 文档、导出到 Google 文档");
  const g2 = fakeGoogle({ email: "someone@gmail.com" });
  const s2 = new MemorySecrets();
  await assert.rejects(linkGoogle({ client, store: s2, openUrl: browser(false), fetchImpl: g2.f, expectedEmail: "me@gmail.com", timeoutMs: 5000 }), /someone@gmail.com/);
  assert.equal(await readGrant(s2), null);
});

test("link: one flow at a time", async () => {
  const g = fakeGoogle();
  const slow = linkGoogle({ client, store: new MemorySecrets(), openUrl: async () => {}, fetchImpl: g.f, timeoutMs: 300 }).catch((e) => e);
  await assert.rejects(linkGoogle({ client, store: new MemorySecrets(), openUrl: async () => {}, fetchImpl: g.f, timeoutMs: 300 }), /already in progress/);
  assert.ok((await slow) instanceof LinkError, "the first times out cleanly");
});

test("access token: one refresh at a time, cached; invalid_grant → RelinkNeeded", async () => {
  const store = new MemorySecrets();
  await store.set("default", JSON.stringify({ refresh_token: "1//r", email: "me@gmail.com", scope: SCOPE_CAL, linkedAt: "x" }));
  const g = fakeGoogle();
  const auth = new GoogleAuth({ client, store, fetchImpl: g.f });
  const [a, b] = await Promise.all([auth.accessToken(), auth.accessToken()]);
  assert.equal(a, "ya29.fresh"); assert.equal(b, a);
  await auth.accessToken();
  assert.equal(g.posts.length, 1, "single-flight + cache");
  const bad = new GoogleAuth({ client, store, fetchImpl: fakeGoogle({ error: "invalid_grant" }).f });
  await assert.rejects(bad.accessToken(), RelinkNeeded);
});

test("keychain: the secret never appears in a process argument", async () => {
  const calls: { args: string[]; stdin?: string }[] = [];
  const k = new KeychainSecrets("/bin/kc", "svc", async (_f, args, stdin) => { calls.push({ args, stdin }); return { code: 0, stdout: "", stderr: "" }; });
  await k.set("default", "1//SECRET-REFRESH");
  assert.ok(calls.every((c) => !c.args.join(" ").includes("SECRET")));
  assert.equal(calls[0]!.stdin, "1//SECRET-REFRESH");
});

test("keychain helper (real, macOS): set via stdin → get → delete, on a throwaway test item", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "kc-"));
  const bin = await ensureKeychainHelper(dir);
  const k = new KeychainSecrets(bin, "jarvis.test." + process.pid);
  await k.set("t", "s3cr3t-value");
  assert.equal(await k.get("t"), "s3cr3t-value");
  await k.delete("t");
  assert.equal(await k.get("t"), null);
});

test("pkce / id_token helpers", () => {
  const p = pkce();
  assert.notEqual(p.verifier, p.challenge);
  assert.equal(emailFromIdToken(jwt({ email: "A@Gmail.com", email_verified: true })), "a@gmail.com");
  assert.equal(emailFromIdToken(jwt({ email: "a@gmail.com", email_verified: false })), null);
});

/** The token-shape check: walks a data folder the way the app lays it out and lists files holding a Google token shape.
 * It is run on a synthetic folder built here, never on a real data/ (the maintainer's or a contributor's). */
async function tokenShapes(root: string) {
  const bad: string[] = [], scanned: string[] = [];
  const walk = async (d: string, depth: number): Promise<void> => {
    for (const n of await fs.readdir(d).catch(() => [] as string[])) {
      const p = path.join(d, n);
      const st = await fs.lstat(p).catch(() => null);
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (depth < 4 && !["bin", "vad-logs", "traces"].includes(n)) await walk(p, depth + 1); continue; }
      if (n === "client.json" || st.size > 2_000_000 || !/\.(json|jsonl|txt|log|md)$/.test(n)) continue;
      scanned.push(path.relative(root, p));
      const t = await fs.readFile(p, "utf8");
      if (/ya29\.[\w-]{20,}|1\/\/0[\w-]{20,}|GOCSPX-[\w-]{10,}/.test(t)) bad.push(path.relative(root, p));
    }
  };
  await walk(root, 0);
  return { bad: bad.sort(), scanned: scanned.sort() };
}

/** A synthetic data folder: grant metadata, logs and nightly output without tokens; the places the check skips on purpose
 * (client.json holds the OAuth client secret by design; bin/ is the compiled helper) do hold token shapes. */
async function syntheticData() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-token-shapes-"));
  const put = async (rel: string, text: string) => { await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), text); };
  await put("google/grant-meta.json", JSON.stringify({ email: "me@example.com", scope: SCOPE_CAL, linkedAt: "2026-01-02" }));
  await put("logs/server.log", "2026-01-02 google linked (token in Keychain)\n");
  await put("nightly/2026-01-02/run.json", JSON.stringify({ ok: true }));
  await put("google/client.json", JSON.stringify({ installed: { client_secret: "GOCSPX-fictional-client-secret" } }));
  await put("bin/helper.txt", "ya29.fictional-token-in-a-skipped-folder");
  return root;
}

test("no token shapes in a data folder's files or logs (Keychain only): the check reads the files and finds none", async () => {
  const root = await syntheticData();
  try {
    const r = await tokenShapes(root);
    assert.deepEqual(r.scanned, ["google/grant-meta.json", "logs/server.log", "nightly/2026-01-02/run.json"].map((p) => path.normalize(p)));
    assert.deepEqual(r.bad, []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("the token-shape check fails on a token written into a log or a JSON file", async () => {
  const root = await syntheticData();
  try {
    await fs.appendFile(path.join(root, "logs/server.log"), "refresh ok ya29.FICTIONAL-access-token-0123456789\n");
    await fs.writeFile(path.join(root, "google/grant-meta.json"), JSON.stringify({ refresh_token: "1//0FICTIONAL-refresh-token-0123456789" }));
    assert.deepEqual((await tokenShapes(root)).bad, [path.normalize("google/grant-meta.json"), path.normalize("logs/server.log")]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

/** The app itself (review of stage 3 package 1, S3-4: the checks above only run the test's own function): an isolated
 * server on a temporary data folder links Google through the real route against the built-in FAKE Google
 * (SP_FAKE_GOOGLE: a memory store mirrored to google/fake-keychain.json instead of the Keychain, no network, no browser),
 * then the app's own GoogleAuth refreshes once against the same fake. Afterwards no file in the data folder except the
 * Keychain stand-in, and nothing the server printed, holds a token the fake handed out (exact values) or a token shape.
 * Does NOT prove anything about the real Keychain, real Google, or routes that only run with a model. */
test("the app's link route and a token refresh leave no token in the data folder or the server output (fake Google)", { timeout: 60_000 }, async () => {
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const { fakeGoogleFrom } = await import("../src/core/fakeGoogle");
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-google-app-"));
  const data = path.join(tmp, "data");
  await fs.mkdir(path.join(data, "nightly"), { recursive: true });
  await fs.writeFile(path.join(data, "nightly/config.json"), '{"enabled":false}');
  const fixture = path.join(tmp, "fake-google.json");
  await fs.writeFile(fixture, "{}");
  const port = await new Promise<number>((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as any).port; s.close(() => ok(p)); }); });
  assert.notEqual(port, 4321);
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: path.join(tmp, "home"), PORT: String(port), SP_DATA_DIR: data, SP_FAKE_GOOGLE: fixture,
    CLAUDE_PROJECTS_DIR: path.join(tmp, "none"), REPO_PATH: path.join(tmp, "none-repo"), ANTHROPIC_API_KEY: "disabled-for-test", OPENAI_API_KEY: "disabled-for-test", SP_AGENTS: "0", SP_GOOGLE: "0", SP_MAIL: "0" };
  let out = "";
  const proc = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], { cwd: projectRoot(), env, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.on("data", (b) => { out += b; }); proc.stderr.on("data", (b) => { out += b; });
  const url = `http://127.0.0.1:${port}`;
  const until = async (what: string, ok: () => Promise<boolean>) => { for (let i = 0; i < 300; i++) { if (proc.exitCode != null) throw new Error(`server exited: ${out.slice(-500)}`); if (await ok().catch(() => false)) return; await new Promise((r) => setTimeout(r, 100)); } throw new Error(`${what} never happened: ${out.slice(-500)}`); };
  try {
    let cookie = "";
    await until("server start", async () => { const r = await fetch(`${url}/connections`); cookie = (r.headers.get("set-cookie") ?? "").split(";")[0] ?? ""; return r.ok && !!cookie; });
    const add = await fetch(`${url}/api/google/add`, { method: "POST", headers: { "content-type": "application/json", cookie, origin: url }, body: JSON.stringify({ items: ["calendar"] }) });
    assert.deepEqual(await add.json(), { started: true });
    let status: any;
    await until("link", async () => { status = await (await fetch(`${url}/api/google/status`, { headers: { cookie } })).json(); return !status.linking; });
    assert.equal(status.linked, true, JSON.stringify(status));
    // a refresh with the app's own GoogleAuth against the same fake (no route refreshes without a model)
    const fake = await fakeGoogleFrom(fixture, path.join(tmp, "refresh-only"));
    await fake.store.set("default", JSON.stringify(JSON.parse(await fs.readFile(path.join(data, "google/fake-keychain.json"), "utf8")).grant));
    assert.equal(await new GoogleAuth({ client: fake.client, store: fake.store, fetchImpl: fake.fetch }).accessToken(), "ya29.fake");
  } finally { proc.kill(); await new Promise((r) => proc.once("exit", r)); }
  try {
    // positive control: the Keychain stand-in does hold the refresh token the fake handed out, so the needle is right
    const kept = await fs.readFile(path.join(data, "google/fake-keychain.json"), "utf8");
    assert.match(kept, /"refresh_token":"1\/\/fake-1"/);
    const needles = [/1\/\/fake-\d/, /ya29\.fake/, /ya29\.[\w-]{20,}|1\/\/0[\w-]{20,}/];
    const hits: string[] = [];
    const walk = async (d: string): Promise<void> => {
      for (const n of await fs.readdir(d)) {
        const p = path.join(d, n), rel = path.relative(data, p);
        const st = await fs.lstat(p);
        if (st.isDirectory()) { await walk(p); continue; }
        if (rel === path.normalize("google/fake-keychain.json") || !st.isFile()) continue;
        const t = await fs.readFile(p, "latin1");
        if (needles.some((re) => re.test(t))) hits.push(rel);
      }
    };
    await walk(data);
    assert.ok((await fs.readFile(path.join(data, "google/account.json"), "utf8")).includes("her@example.com"), "the route wrote its account file");
    assert.deepEqual(hits, [], "a token in the data folder");
    assert.ok(!needles.some((re) => re.test(out)), "a token in the server output");
  } finally { await fs.rm(tmp, { recursive: true, force: true }); }
});

// ---- docs/gohan/16 §5 + §13 B16: one card per item, the union when adding, re-link the rest when removing ----
import { SCOPE_DRIVE_READ, SCOPE_DRIVE_FILE, SCOPE_GMAIL_SEND, ClientFileError, itemsOf, missingFor, parseClientFile, removeGoogleItem, replaceGoogleItems, saveClientFile, loadClient, scopesFor } from "../src/core/google";

/** A browser that records the consent URL it was sent to, then completes the flow. */
function recordingBrowser() {
  const seen: URL[] = [];
  const open = async (url: string) => { seen.push(new URL(url)); await browser(false)(url); };
  return { seen, open };
}

test("items: each asks only for its own scopes; drive alone is a valid grant (no longer revoked)", async () => {
  assert.deepEqual(scopesFor(["drive"]), ["openid", "email", SCOPE_DRIVE_FILE, SCOPE_DRIVE_READ]);
  const g = fakeGoogle({ scope: `openid email ${SCOPE_DRIVE_READ} ${SCOPE_DRIVE_FILE}` });
  const b = recordingBrowser();
  const store = new MemorySecrets();
  const r = await linkGoogle({ client, store, items: ["drive"], openUrl: b.open, fetchImpl: g.f, timeoutMs: 5000 });
  const asked = b.seen[0]!.searchParams;
  assert.deepEqual(asked.get("scope")!.split(" ").sort(), ["email", "openid", SCOPE_DRIVE_FILE, SCOPE_DRIVE_READ].sort());
  assert.equal(asked.get("include_granted_scopes"), null, "a first link asks for nothing else");
  assert.ok(!g.posts.some((p) => p.url.includes("revoke")));
  assert.deepEqual(itemsOf((await readGrant(store))!.scope), ["drive"]);
  assert.equal(r.missing, "");
});

test("items: the default (no items) still asks for everything — the author's npm run google -- --link", async () => {
  const b = recordingBrowser();
  await linkGoogle({ client, store: new MemorySecrets(), openUrl: b.open, fetchImpl: fakeGoogle().f, timeoutMs: 5000 });
  assert.ok(b.seen[0]!.searchParams.get("scope")!.includes(SCOPE_GMAIL_SEND));
  assert.ok(b.seen[0]!.searchParams.get("scope")!.includes(SCOPE_DRIVE_READ));
});

test("add: asks for the union with include_granted_scopes; an unticked new item keeps the old grant and says what's missing", async () => {
  const store = new MemorySecrets();
  const g = fakeGoogle({ scope: `openid email ${SCOPE_CAL}` }); // she left Gmail unticked; Google returns what she had
  const b = recordingBrowser();
  const r = await linkGoogle({ client, store, items: ["gmail", "calendar"], includeGranted: true, openUrl: b.open, fetchImpl: g.f, timeoutMs: 5000 });
  assert.equal(b.seen[0]!.searchParams.get("include_granted_scopes"), "true");
  assert.ok(b.seen[0]!.searchParams.get("scope")!.includes(SCOPE_CAL) && b.seen[0]!.searchParams.get("scope")!.includes(SCOPE_GMAIL_READ));
  assert.ok(!g.posts.some((p) => p.url.includes("revoke")), "never revoke while adding");
  assert.deepEqual(itemsOf((await readGrant(store))!.scope), ["calendar"]);
  assert.equal(r.missing, "读邮件、发邮件");
  // nothing usable at all while adding: refused, still not revoked (a revoke would take what she had)
  const g2 = fakeGoogle({ scope: "openid email" });
  await assert.rejects(linkGoogle({ client, store: new MemorySecrets(), items: ["drive"], includeGranted: true, openUrl: browser(false), fetchImpl: g2.f, timeoutMs: 5000 }), /云端硬盘/);
  assert.ok(!g2.posts.some((p) => p.url.includes("revoke")));
});

test("missingFor counts only the items she added", () => {
  assert.equal(missingFor(`openid ${SCOPE_DRIVE_READ}`, ["drive"]), "导出到 Google 文档");
  assert.equal(missingFor(`openid ${SCOPE_DRIVE_READ} ${SCOPE_DRIVE_FILE}`, ["drive"]), "");
});

test("remove: revoke the whole grant FIRST, drop it, then straight away re-link only the rest", async () => {
  const store = new MemorySecrets();
  await store.set("default", JSON.stringify({ refresh_token: "1//old", email: "me@gmail.com", scope: `openid email ${SCOPE_GMAIL_READ} ${SCOPE_GMAIL_SEND} ${SCOPE_DRIVE_READ}`, linkedAt: "2026-11-10T00:00:00Z" }));
  const order: string[] = [];
  const f = (async (url: string) => { order.push(`revoke ${new URL(url).searchParams.get("token")}`); return new Response("{}"); }) as unknown as typeof fetch;
  const r = await removeGoogleItem({ store, item: "drive", fetchImpl: f, relink: async (keep) => { order.push(`relink ${keep.join(",")} stored=${(await readGrant(store)) ? "yes" : "no"}`); } });
  assert.deepEqual(order, ["revoke 1//old", "relink gmail stored=no"]);
  assert.deepEqual(r, { keep: ["gmail"], relinked: true });
  // the last item: revoke only
  await store.set("default", JSON.stringify({ refresh_token: "1//x", email: "me@gmail.com", scope: `openid ${SCOPE_CAL}`, linkedAt: "2026-11-10T00:00:00Z" }));
  let relinked = false;
  assert.deepEqual(await removeGoogleItem({ store, item: "calendar", fetchImpl: f, relink: async () => { relinked = true; } }), { keep: [], relinked: false });
  assert.equal(relinked, false);
  assert.equal(await readGrant(store), null);
});

test("remove: Google not confirming the revoke changes nothing", async () => {
  const store = new MemorySecrets();
  const saved = JSON.stringify({ refresh_token: "1//old", email: "me@gmail.com", scope: `openid ${SCOPE_CAL} ${SCOPE_DRIVE_READ}`, linkedAt: "2026-11-10T00:00:00Z" });
  await store.set("default", saved);
  let relinked = false;
  for (const f of [async () => new Response("{}", { status: 503 }), async () => { throw new Error("offline"); }]) {
    await assert.rejects(removeGoogleItem({ store, item: "drive", fetchImpl: f as unknown as typeof fetch, relink: async () => { relinked = true; } }), /没有确认撤销/);
  }
  assert.equal(relinked, false);
  assert.equal(await store.get("default"), saved);
  // already revoked at Google (invalid_token) counts as done
  const gone = (async () => new Response(JSON.stringify({ error: "invalid_token" }), { status: 400 })) as unknown as typeof fetch;
  assert.equal((await removeGoogleItem({ store, item: "drive", fetchImpl: gone, relink: async () => {} })).relinked, true);
});

const desktop = (over: Record<string, unknown> = {}) => JSON.stringify({ installed: { client_id: "123-abc.apps.googleusercontent.com", project_id: "p", auth_uri: "https://accounts.google.com/o/oauth2/auth", token_uri: "https://oauth2.googleapis.com/token", client_secret: "GOCSPX-canary", redirect_uris: ["http://localhost"], ...over } });

test("client.json: a Desktop client from Google is accepted; anything else is refused with one plain sentence that never echoes the secret", async () => {
  assert.equal(parseClientFile(desktop()).client_id, "123-abc.apps.googleusercontent.com");
  const bad: [string, RegExp][] = [
    ["", /空的/],
    ["not json", /不是 JSON/],
    [JSON.stringify({ web: { client_id: "x.apps.googleusercontent.com" } }), /网页应用/],
    [JSON.stringify({ other: 1 }), /桌面应用/],
    [desktop({ client_id: "evil" }), /客户端 ID/],
    [desktop({ token_uri: "https://evil.example/token" }), /登录地址/],
    [desktop({ auth_uri: "https://accounts.google.com.evil.example/o/oauth2/auth" }), /登录地址/],
    [desktop({ redirect_uris: ["https://evil.example/cb"] }), /回调地址/],
    [desktop({ redirect_uris: ["http://localhost.evil.example"] }), /回调地址/],
    [desktop({ redirect_uris: ["http://user:pw@127.0.0.1"] }), /回调地址/],
  ];
  for (const [text, why] of bad) {
    assert.throws(() => parseClientFile(text), (e: any) => e instanceof ClientFileError && why.test(e.message) && !e.message.includes("GOCSPX-canary"), text);
  }
});

test("client.json: saved 0600 with only the fields Gohan uses, and loadClient reads it back", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gohan-client-"));
  try {
    await assert.rejects(saveClientFile(dir, desktop({ token_uri: "https://evil.example/token" })), ClientFileError);
    await assert.rejects(fs.stat(path.join(dir, "google", "client.json")), "a refused file is never written");
    await saveClientFile(dir, desktop());
    const st = await fs.stat(path.join(dir, "google", "client.json"));
    assert.equal(st.mode & 0o777, 0o600);
    assert.deepEqual(await loadClient(dir), { client_id: "123-abc.apps.googleusercontent.com", client_secret: "GOCSPX-canary", auth_uri: "https://accounts.google.com/o/oauth2/auth", token_uri: "https://oauth2.googleapis.com/token" });
    assert.ok(!(await fs.readFile(path.join(dir, "google", "client.json"), "utf8")).includes("project_id"));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("replaceGoogleItems (21 §18.1): one revoke, then a link of EXACTLY the target — a swap is one step", async () => {
  const store = new MemorySecrets();
  await store.set("default", JSON.stringify({ refresh_token: "1//all", email: "me@gmail.com", scope: `openid email ${SCOPE_GMAIL_READ} ${SCOPE_CAL} ${SCOPE_DRIVE_READ}`, linkedAt: "2026-11-10T00:00:00Z" }));
  const order: string[] = [];
  const f = (async (url: string) => { order.push(`revoke ${new URL(url).searchParams.get("token")}`); return new Response("{}"); }) as unknown as typeof fetch;
  const r = await replaceGoogleItems({ store, target: ["calendar"], fetchImpl: f, relink: async (keep) => { order.push(`relink ${keep.join(",")}`); } });
  assert.deepEqual(order, ["revoke 1//all", "relink calendar"], "two items gone in ONE revoke; she is asked for calendar only");
  assert.deepEqual(r, { keep: ["calendar"], relinked: true });
});

test("replaceGoogleItems: the link failing after the revoke leaves Google NOT connected in the store (no half state)", async () => {
  const store = new MemorySecrets();
  await store.set("default", JSON.stringify({ refresh_token: "1//old", email: "me@gmail.com", scope: `openid email ${SCOPE_GMAIL_READ} ${SCOPE_DRIVE_READ}`, linkedAt: "2026-11-10T00:00:00Z" }));
  const f = (async () => new Response("{}")) as unknown as typeof fetch;
  await assert.rejects(replaceGoogleItems({ store, target: ["gmail"], fetchImpl: f, relink: async () => { throw new Error("she closed the Google tab"); } }));
  assert.equal(await readGrant(store), null, "the revoked token is gone — the server shows 未连接, with what she kept as needs");
});

test("S1-1 (21 §18.2): Google handing back an item she didn't ask for — it is not stored, so Gohan never uses it; the caller is told", async () => {
  const store = new MemorySecrets();
  // she ticked only 日历; Google also returns an old Gmail grant it still remembered
  const g = fakeGoogle({ scope: `openid email ${SCOPE_CAL} ${SCOPE_GMAIL_READ} ${SCOPE_GMAIL_SEND}` });
  const r = await linkGoogle({ client, store, items: ["calendar"], openUrl: browser(false), fetchImpl: g.f, timeoutMs: 5000 });
  const saved = (await readGrant(store))!;
  assert.deepEqual(itemsOf(saved.scope), ["calendar"], "Gmail must not be in the stored grant");
  assert.ok(!saved.scope.includes(SCOPE_GMAIL_READ) && !saved.scope.includes(SCOPE_GMAIL_SEND));
  assert.equal(grantedCaps(saved.scope).mailRead, false);
  assert.deepEqual(r.extra, ["读邮件", "发邮件"], "the caller says what Google gave beyond what she asked for");
  assert.deepEqual(itemsOf(r.scope), ["calendar"]);
  // only extras beyond what was asked are dropped: everything asked for stays
  const s2 = new MemorySecrets();
  const r2 = await linkGoogle({ client, store: s2, items: ["calendar", "gmail"], includeGranted: true, openUrl: browser(false), fetchImpl: g.f, timeoutMs: 5000 });
  assert.deepEqual(itemsOf((await readGrant(s2))!.scope), ["gmail", "calendar"]);
  assert.deepEqual(r2.extra, []);
});

test("21 §18.2: a revoke Google doesn't confirm is said, not swallowed (link refusal and npm run google -- --unlink)", async () => {
  const { unlinkGoogle } = await import("../src/core/google");
  const refuses = (base: ReturnType<typeof fakeGoogle>) => (async (url: string, init: any) => String(url).includes("revoke") ? new Response(JSON.stringify({ error: "server_error" }), { status: 503 }) : base.f(url as any, init)) as unknown as typeof fetch;
  const g = fakeGoogle({ email: "someone@gmail.com" });
  await assert.rejects(linkGoogle({ client, store: new MemorySecrets(), openUrl: browser(false), fetchImpl: refuses(g), expectedEmail: "me@gmail.com", timeoutMs: 5000 }), /可能还留着/);
  const store = new MemorySecrets();
  await store.set("default", JSON.stringify({ refresh_token: "1//x", email: "me@gmail.com", scope: `openid ${SCOPE_CAL}`, linkedAt: "2026-11-10T00:00:00Z" }));
  assert.deepEqual(await unlinkGoogle(store, refuses(fakeGoogle())), { revoked: false });
  assert.equal(await readGrant(store), null, "still deleted locally");
  await store.set("default", JSON.stringify({ refresh_token: "1//y", email: "me@gmail.com", scope: `openid ${SCOPE_CAL}`, linkedAt: "2026-11-10T00:00:00Z" }));
  assert.deepEqual(await unlinkGoogle(store, fakeGoogle().f), { revoked: true });
  assert.equal(await unlinkGoogle(store, fakeGoogle().f), null);
});

test("review S2 (21 §18.2): only the allowed scopes are kept — an unticked box from an old grant and unknown scopes are dropped and reported", async () => {
  const OLD_FULL_CAL = "https://www.googleapis.com/auth/calendar", MODIFY = "https://www.googleapis.com/auth/gmail.modify";
  // Google answers an add of 日历 with the old drive.readonly + drive.file, and two scopes an older Gohan used
  const g = fakeGoogle({ scope: `openid https://www.googleapis.com/auth/userinfo.email ${SCOPE_CAL} ${SCOPE_DRIVE_READ} ${SCOPE_DRIVE_FILE} ${OLD_FULL_CAL} ${MODIFY} https://www.googleapis.com/auth/userinfo.profile` });
  const store = new MemorySecrets();
  const r = await linkGoogle({ client, store, items: ["calendar"], includeGranted: true, allowScopes: [SCOPE_CAL, SCOPE_DRIVE_READ], openUrl: browser(false), fetchImpl: g.f, timeoutMs: 5000 });
  const saved = (await readGrant(store))!.scope.split(" ");
  assert.deepEqual(saved.sort(), ["openid", "https://www.googleapis.com/auth/userinfo.email", SCOPE_CAL, SCOPE_DRIVE_READ].sort());
  assert.equal(grantedCaps(saved.join(" ")).docsExport, false, "导出到 Google 文档 stays off");
  assert.deepEqual(r.extra, ["导出到 Google 文档", "calendar", "gmail.modify"], "profile is not reported; the rest is, in her words where Gohan knows them");
});

test("21 §18.4: without an allow list, only what was asked for is kept; a scope outside the chosen items can't be asked", async () => {
  // a renewal of 云端硬盘 that asks only for drive.readonly; Google also approves the drive.file it remembered
  const g = fakeGoogle({ scope: `openid email ${SCOPE_DRIVE_READ} ${SCOPE_DRIVE_FILE}` });
  const b = recordingBrowser();
  const store = new MemorySecrets();
  const r = await linkGoogle({ client, store, items: ["drive"], scopes: [SCOPE_DRIVE_READ], openUrl: b.open, fetchImpl: g.f, timeoutMs: 5000 });
  assert.deepEqual(b.seen[0]!.searchParams.get("scope")!.split(" "), ["openid", "email", SCOPE_DRIVE_READ], "asked for drive.readonly only");
  assert.ok(!(await readGrant(store))!.scope.includes(SCOPE_DRIVE_FILE));
  assert.deepEqual(r.extra, ["导出到 Google 文档"]);
  assert.equal(r.missing, "");
  await assert.rejects(linkGoogle({ client, store: new MemorySecrets(), items: ["drive"], scopes: [SCOPE_GMAIL_SEND], openUrl: browser(false), fetchImpl: g.f, timeoutMs: 5000 }), /outside the chosen items/);
});

test("integration review S3: npm run google refuses in a data copy, before anything touches the Keychain", async () => {
  const { googleCliRefusal } = await import("../src/core/google");
  assert.match(googleCliRefusal({ SP_DATA_DIR: "/tmp/x" })!, /SP_DATA_DIR/);
  assert.equal(googleCliRefusal({}), null);
  // wiring, read from the source (running the CLI would load the real .env): the refusal comes first in main()
  const src = await fs.readFile(path.join(projectRoot(), "src", "google.ts"), "utf8");
  const main = src.slice(src.indexOf("async function main()"));
  assert.ok(main.indexOf("googleCliRefusal(process.env)") > -1 && main.indexOf("googleCliRefusal(process.env)") < main.indexOf("new KeychainSecrets"), "the refusal must come before the Keychain");
  assert.match(main, /if \(refusal\) \{[^}]*return; \}/);
});
