import { promises as fs } from "node:fs";
import path from "node:path";
import { NO_AZURE_LINE, ttsChoice } from "./voiceShutdown";
import { KeychainSecrets, MemorySecrets, ensureKeychainHelper, type SecretStore } from "./google";

// docs/gohan/16 A7: model and speech keys pasted on our own page instead of edited into .env. A key goes to the Keychain,
// is never sent back, and reaches the rest of the app through process.env, which is where every provider already reads it.
// A key already set in .env or the environment wins and is shown as managed there, so an existing setup changes nothing.

export const PROVIDERS_KEYCHAIN = "gohan.providers"; // separate from jarvis.google / jarvis.notion
export type ProviderId = "anthropic" | "openai" | "azure";

export interface ProviderDef { id: ProviderId; label: string; purpose: string; envKey: string; required: boolean; keyUrl: string; needsRegion: boolean }

export const PROVIDERS: ProviderDef[] = [
  { id: "anthropic", label: "Anthropic", purpose: "负责对话和思考。你说的内容和用到的资料片段会发给 Anthropic 处理，按用量计费。", envKey: "ANTHROPIC_API_KEY", required: true, keyUrl: "https://console.anthropic.com/settings/keys", needsRegion: false },
  { id: "openai", label: "OpenAI", purpose: "把你说的话转成文字。你的语音会发给 OpenAI 处理，按用量计费。", envKey: "OPENAI_API_KEY", required: true, keyUrl: "https://platform.openai.com/api-keys", needsRegion: false },
  { id: "azure", label: "Azure 语音", purpose: "用更自然的声音朗读回复。要朗读的文字会发给 Microsoft Azure 处理，按用量计费。可以以后再配。", envKey: "AZURE_SPEECH_KEY", required: false, keyUrl: "https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices", needsRegion: true },
];

/** Safe to show on the page: every message here is written by us and never contains a key. */
export class ConnectionError extends Error {}

export interface ProviderStatus { id: ProviderId; label: string; purpose: string; required: boolean; keyUrl: string; needsRegion: boolean; connected: boolean; managed: boolean; last4: string | null; region: string | null; note: string | null }
export interface ConnectionsStatus { providers: ProviderStatus[]; ready: boolean; storeError: string | null }

interface Deps {
  env: NodeJS.ProcessEnv;
  file: string; // non-secret settings: the Azure region
  store: () => Promise<SecretStore>;
  fetch?: typeof fetch;
}

const KEY_SHAPE = /^[\x21-\x7e]{20,400}$/;
const REGION_SHAPE = /^[a-z0-9]{2,40}$/;
const STORE_UNAVAILABLE = "这台 Mac 的钥匙串工具不可用，密钥没有保存。可能还没有安装 Command Line Tools，请联系帮你安装的人。";

const def = (id: unknown): ProviderDef => {
  const p = PROVIDERS.find((x) => x.id === id);
  if (!p) throw new ConnectionError("不认识这个服务");
  return p;
};

export const normalizeRegion = (region: unknown) => String(region ?? "").trim().toLowerCase().replace(/\s+/g, "");

export class Connections {
  private readonly managed = new Set<ProviderId>();
  private readonly last4 = new Map<ProviderId, string>();
  private ttsManaged = false;
  private azureRegion: string | null = null;
  private storeError: string | null = null;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly d: Deps) { this.fetchImpl = d.fetch ?? fetch; }

  /** At startup, after .env. The Keychain is only touched when something still needs a key. */
  async load(): Promise<void> {
    this.azureRegion = await fs.readFile(this.d.file, "utf8").then((t) => JSON.parse(t).azureRegion ?? null).catch(() => null);
    this.ttsManaged = !!this.d.env.TTS_PROVIDER;
    for (const p of PROVIDERS) if (this.d.env[p.envKey]) this.managed.add(p.id);
    const rest = PROVIDERS.filter((p) => !this.managed.has(p.id));
    if (!rest.length) return;
    try {
      const store = await this.d.store();
      for (const p of rest) {
        const key = (await store.get(p.id))?.trim();
        if (key && (p.id !== "azure" || this.azureRegion)) this.activate(p, key);
      }
    } catch {
      this.storeError = STORE_UNAVAILABLE;
    }
  }

  private activate(p: ProviderDef, key: string): void {
    this.d.env[p.envKey] = key;
    this.last4.set(p.id, key.slice(-4));
    if (p.id === "azure") {
      this.d.env.AZURE_SPEECH_REGION = this.azureRegion ?? "";
      if (!this.ttsManaged) this.d.env.TTS_PROVIDER = "azure";
    }
  }

  private async saveSettings(): Promise<void> {
    await fs.mkdir(path.dirname(this.d.file), { recursive: true });
    await fs.writeFile(this.d.file, JSON.stringify({ azureRegion: this.azureRegion }, null, 2), { mode: 0o600 });
  }

  status(): ConnectionsStatus {
    const providers = PROVIDERS.map((p): ProviderStatus => ({
      id: p.id, label: p.label, purpose: p.purpose, required: p.required, keyUrl: p.keyUrl, needsRegion: p.needsRegion,
      connected: !!this.d.env[p.envKey], managed: this.managed.has(p.id), last4: this.last4.get(p.id) ?? null,
      region: p.needsRegion ? (this.d.env.AZURE_SPEECH_REGION || null) : null,
      // docs/gohan/38: without Azure, replies are read by the system voice — said on the card, not discovered by ear
      note: p.id === "azure" && ttsChoice(this.d.env).provider === "browser" ? NO_AZURE_LINE : null,
    }));
    return { providers, ready: !this.needsSetup(), storeError: this.storeError };
  }

  /** Where each key came from — for logs (never the key itself). */
  keySources(): Record<ProviderId, KeySource> {
    const out = {} as Record<ProviderId, KeySource>;
    for (const p of PROVIDERS) out[p.id] = this.managed.has(p.id) ? "env" : this.d.env[p.envKey] ? "keychain" : "missing";
    return out;
  }

  needsSetup(): boolean {
    return PROVIDERS.some((p) => p.required && !this.d.env[p.envKey]);
  }

  /** Free calls only: a list endpoint proves the key is accepted. It cannot show whether the account has credit. */
  private async verify(p: ProviderDef, key: string, region: string): Promise<void> {
    const [url, headers]: [string, Record<string, string>] =
      p.id === "anthropic" ? ["https://api.anthropic.com/v1/models", { "x-api-key": key, "anthropic-version": "2023-06-01" }]
      : p.id === "openai" ? ["https://api.openai.com/v1/models", { authorization: `Bearer ${key}` }]
      : [`https://${region}.tts.speech.microsoft.com/cognitiveservices/voices/list`, { "ocp-apim-subscription-key": key }];
    let status: number;
    try {
      status = (await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })).status;
    } catch {
      throw new ConnectionError(p.needsRegion ? `连不上 ${p.label}，请检查网络和区域名称。` : `连不上 ${p.label}，请检查网络后再试。`);
    }
    if (status === 401 || status === 403) throw new ConnectionError(`${p.label} 不接受这个密钥，请重新复制一次。`);
    if (status < 200 || status >= 300) throw new ConnectionError(`${p.label} 暂时没有响应（${status}），请稍后再试。`);
  }

  async connect(id: unknown, rawKey: unknown, rawRegion?: unknown): Promise<void> {
    const p = def(id);
    if (this.managed.has(p.id)) throw new ConnectionError(`${p.label} 由 .env 管理，不能在这里修改。`);
    const key = String(rawKey ?? "").trim();
    if (!KEY_SHAPE.test(key)) throw new ConnectionError(`这不像 ${p.label} 的密钥，请重新复制一次。`);
    const region = p.needsRegion ? normalizeRegion(rawRegion) : "";
    if (p.needsRegion && !REGION_SHAPE.test(region)) throw new ConnectionError("请填写区域名称，例如 eastus。");
    await this.verify(p, key, region);
    try {
      await (await this.d.store()).set(p.id, key);
      this.storeError = null;
    } catch {
      this.storeError = STORE_UNAVAILABLE;
      throw new ConnectionError(STORE_UNAVAILABLE);
    }
    if (p.needsRegion) { this.azureRegion = region; await this.saveSettings(); }
    this.activate(p, key);
  }

  async disconnect(id: unknown): Promise<void> {
    const p = def(id);
    if (this.managed.has(p.id)) throw new ConnectionError(`${p.label} 由 .env 管理，不能在这里断开。`);
    try {
      await (await this.d.store()).delete(p.id);
    } catch {
      throw new ConnectionError(STORE_UNAVAILABLE);
    }
    delete this.d.env[p.envKey];
    this.last4.delete(p.id);
    if (p.id === "azure") {
      delete this.d.env.AZURE_SPEECH_REGION;
      if (!this.ttsManaged) delete this.d.env.TTS_PROVIDER;
      this.azureRegion = null;
      await this.saveSettings();
    }
  }
}

export type KeySource = "env" | "keychain" | "missing";

/** The keys' store: the Keychain (`gohan.providers`), or — for a data copy (SP_DATA_DIR) — an in-memory store, so a copy
 * never touches the real Keychain. */
export function providerStore(dataDir: string, env: NodeJS.ProcessEnv = process.env): () => Promise<SecretStore> {
  const copy = new MemorySecrets();
  return async () => (env.SP_DATA_DIR ? copy : new KeychainSecrets(await ensureKeychainHelper(dataDir), PROVIDERS_KEYCHAIN));
}

/** docs/gohan/16 §13 B11: the ONE way the model and speech keys are found — the environment / .env first, then the Keychain —
 * shared by the server and the nightly job (launchd starts the job without a shell, so .env alone left it keyless). */
export async function loadProviderKeys(o: { env: NodeJS.ProcessEnv; dataDir: string; store?: () => Promise<SecretStore>; fetch?: typeof fetch }): Promise<Connections> {
  const c = new Connections({ env: o.env, file: path.join(o.dataDir, "connections.json"), store: o.store ?? providerStore(o.dataDir, o.env), ...(o.fetch ? { fetch: o.fetch } : {}) });
  await c.load();
  return c;
}

/** For isolated UI tests (SP_DATA_DIR + SP_FAKE_PROVIDERS): a key containing "good-key" is accepted. */
export const fakeProviderFetch = (async (_url: unknown, init?: { headers?: unknown }) =>
  new Response("{}", { status: JSON.stringify(init?.headers ?? {}).includes("good-key") ? 200 : 401 })) as unknown as typeof fetch;
