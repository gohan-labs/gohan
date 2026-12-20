import { promises as fs } from "node:fs";
import path from "node:path";
import type { Repairable } from "./repair";

/** The CLI has no direct repair mode: all mutations use the running, guarded server. */
export async function doctorClient(o: { dataDir: string; port: number; fetch?: typeof fetch }) {
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new Error("PORT 必须是 1–65535 的整数");
  const token = (await fs.readFile(path.join(o.dataDir, ".session-token"), "utf8")).trim();
  if (!/^[a-f0-9]{48}$/.test(token)) throw new Error("本地会话凭据不可用，请先启动助理");
  const call = async (endpoint: string, body?: unknown): Promise<any> => {
    const r = await (o.fetch ?? fetch)(`http://127.0.0.1:${o.port}${endpoint}`, {
      method: body === undefined ? "GET" : "POST", headers: { cookie: `sp_session=${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000), redirect: "error",
    });
    const j: any = await r.json(); if (!r.ok) throw new Error(j.error || "助理拒绝了这次请求"); return j;
  };
  return {
    health: () => call("/api/health"),
    repairs: async (): Promise<Repairable[]> => (await call("/api/repair")).items,
    repair: (key: string, extra: { revalidate?: boolean; link?: string } = {}) => call("/api/repair", { key, ...extra }),
  };
}
