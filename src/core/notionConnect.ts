// POST /api/notion/connect, decided here so it can be tested without a Keychain or Notion (docs/gohan/21 §18.2 S2-3).
// The token goes to `save` only: it is never in a response, and an error that happens to quote it has it blanked.
export type NotionConnectResult = { status: 200; body: { connected: true; workspace: string } } | { status: 400; body: { error: string } };

export async function connectNotion(raw: unknown, d: { verify: (token: string) => Promise<{ workspace?: string }>; save: (token: string) => Promise<void> }): Promise<NotionConnectResult> {
  const token = String(raw ?? "").trim();
  if (!/^(ntn_|secret_)[A-Za-z0-9]{20,120}$/.test(token)) return { status: 400, body: { error: "这不像 Notion 的令牌（应以 ntn_ 开头）" } };
  let me: { workspace?: string };
  try { me = await d.verify(token); } catch (e: any) {
    const why = String(e?.message ?? e).split(token).join("（令牌）").slice(0, 300);
    return { status: 400, body: { error: `Notion 不接受这个令牌：${why}` } };
  }
  await d.save(token);
  return { status: 200, body: { connected: true, workspace: String(me?.workspace || "已连接") } };
}
