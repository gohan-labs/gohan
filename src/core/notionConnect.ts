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

// 70 A6: POST /api/notion/disconnect, decided here so it can be tested without a Keychain. A Keychain delete that fails is
// reported — the connection is kept as it was (nothing is reloaded); after a delete the reload decides what is answered.
export const NOTION_DELETE_FAILED = "没能从这台 Mac 的钥匙串里删掉 Notion 令牌，所以还没有断开。再点一次「断开」试试；还不行，就在「钥匙串访问」里删掉 jarvis.notion 这一项。";
export const NOTION_STILL_CONNECTED = "断开后重新检查，Notion 仍然连着（钥匙串里还有令牌）。再点一次「断开」试试。";
export type NotionDisconnectResult = { status: 200; body: { connected: false } } | { status: 500; body: { connected: true; error: string } };
export async function disconnectNotion(d: { remove?: () => Promise<void>; clear: () => void; reload?: () => Promise<void>; connected: () => boolean }): Promise<NotionDisconnectResult> {
  if (d.remove) {
    try { await d.remove(); } catch { return { status: 500, body: { connected: true, error: NOTION_DELETE_FAILED } }; }
  }
  d.clear();
  if (d.reload) await d.reload();
  return d.connected() ? { status: 500, body: { connected: true, error: NOTION_STILL_CONNECTED } } : { status: 200, body: { connected: false } };
}
