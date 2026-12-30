import { promises as fs } from "node:fs";
import path from "node:path";
import type { Repairable } from "./repair";
import { NO_SESSION } from "../server/guard";

export const NOT_GOHAN = (port: number) => `端口 ${port} 上的程序不像 Gohan，没有把本地会话凭据发给它。如果你用 PORT=… 在别的端口启动了 Gohan，运行 doctor 时也带上同一个 PORT（例如 PORT=4330 npm run doctor），或把 PORT 写进 .env。`;

/** The CLI has no direct repair mode: all mutations use the running, guarded server. */
export async function doctorClient(o: { dataDir: string; port: number; fetch?: typeof fetch }) {
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new Error("PORT 必须是 1–65535 的整数");
  const token = (await fs.readFile(path.join(o.dataDir, ".session-token"), "utf8")).trim();
  if (!/^[a-f0-9]{48}$/.test(token)) throw new Error("本地会话凭据不可用，请先启动助理");
  // 70 A7: first ask WITHOUT the token. Gohan's guard answers 401 with its own fixed reason; anything else (another program
  // on this port, or a Gohan behind something else) never gets the token.
  const probe = await (o.fetch ?? fetch)(`http://127.0.0.1:${o.port}/api/health`, { method: "GET", headers: {}, signal: AbortSignal.timeout(15_000), redirect: "error" });
  const said: any = await probe.json().catch(() => null);
  if (probe.status !== 401 || said?.error !== NO_SESSION) throw new Error(NOT_GOHAN(o.port));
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
