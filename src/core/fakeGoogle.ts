// A FAKE Google for a data copy only (SP_DATA_DIR + SP_FAKE_GOOGLE=<fixture.json>), so the /api/google/* routes can be
// tested end to end (docs/gohan/21 §18.2): no Keychain, no network, no browser. The consent "page" answers at once with
// what was asked plus the fixture's `extra` scopes — standing in for an old grant Google still remembers. The stored grant
// is mirrored to <data>/google/fake-keychain.json so a test can read exactly what Gohan kept. Never used outside a copy.
import { promises as fs } from "node:fs";
import path from "node:path";
import { MemorySecrets, readGrant, type ClientConfig, type Grant } from "./google";

const TOKEN_URI = "https://oauth2.googleapis.com/token";
export interface FakeGoogleFixture { email?: string; grant?: { scope: string; email?: string }; extra?: string[]; holdMs?: number }
export interface FakeGoogle { client: ClientConfig; store: MemorySecrets; fetch: typeof fetch; openUrl: (url: string) => Promise<void>; asked: string[] }

export async function fakeGoogleFrom(file: string, dataDir: string): Promise<FakeGoogle> {
  const fx: FakeGoogleFixture = JSON.parse(await fs.readFile(file, "utf8"));
  const email = fx.email ?? "her@example.com";
  const dump = path.join(dataDir, "google", "fake-keychain.json");
  const asked: string[] = [], included: boolean[] = [];
  class Mirrored extends MemorySecrets {
    async set(a: string, v: string) { await super.set(a, v); await this.mirror(); }
    async delete(a: string) { await super.delete(a); await this.mirror(); }
    async mirror() { await fs.mkdir(path.dirname(dump), { recursive: true }); await fs.writeFile(dump, JSON.stringify({ grant: await readGrant(this), asked, included })); }
  }
  const store = new Mirrored();
  if (fx.grant) await store.set("default", JSON.stringify({ refresh_token: "1//fake-old", email: fx.grant.email ?? email, scope: fx.grant.scope, linkedAt: new Date().toISOString() } satisfies Grant));
  else await store.mirror();
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const f = (async (url: string, init?: { body?: unknown }) => {
    if (String(url).includes("revoke")) return new Response("{}");
    if (!String(url).startsWith(TOKEN_URI)) return new Response(JSON.stringify({ error: "fake Google: no API here" }), { status: 404 }); // never the network
    if (new URLSearchParams(String(init?.body ?? "")).get("grant_type") === "refresh_token") return new Response(JSON.stringify({ access_token: "ya29.fake", expires_in: 3600 }));
    // include_granted_scopes: like Google, the answer also carries what this app already holds
    const held = included.at(-1) ? ((await readGrant(store))?.scope ?? "").split(" ") : [];
    const scope = [...new Set([...(asked.at(-1) ?? "").split(" "), ...held, ...(fx.extra ?? [])].filter(Boolean))].join(" ");
    return new Response(JSON.stringify({ access_token: "ya29.fake", refresh_token: `1//fake-${asked.length}`, expires_in: 3600, scope, id_token: `x.${b64({ email, email_verified: true })}.y` }));
  }) as unknown as typeof fetch;
  const openUrl = async (u: string) => {
    const q = new URL(u).searchParams;
    asked.push(q.get("scope") ?? "");
    included.push(q.get("include_granted_scopes") === "true");
    await store.mirror();
    setTimeout(() => { void fetch(`${q.get("redirect_uri")}/?code=fake&state=${q.get("state")}`).catch(() => {}); }, fx.holdMs ?? 50);
  };
  return { client: { client_id: "fake.apps.googleusercontent.com", auth_uri: "https://accounts.google.com/o/oauth2/auth", token_uri: TOKEN_URI }, store, fetch: f, openUrl, asked };
}
