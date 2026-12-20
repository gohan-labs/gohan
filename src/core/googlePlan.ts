// What one Google request on the 设置 page may do (docs/gohan/21 §18, §18.1). Pure: it decides, the server route acts.
// The rule this guards (D6, author 2026-11-11): Gohan only ever asks Google for the items SHE chose — never "all three"
// because nothing was on record.
import { GOOGLE_ITEMS, ITEM_SCOPES, isGoogleItem, type GoogleItem } from "./google";

export type GoogleOp = "relink" | "add" | "remove" | "set";
export type GooglePlan =
  | { ok: false; status: number; error: string }
  /** ask Google for these items (includeGranted: Google keeps the ones already granted); keep ONLY the `allow` scopes of
   * what comes back (21 §18.2 review S2: a box she left unticked before can't come back through the old grant) */
  | { ok: true; kind: "link"; items: GoogleItem[]; includeGranted: boolean; ask: string[]; allow: string[] }
  /** revoke the whole grant once, then link exactly `target` (empty = disconnect), asking for and keeping only `scopes` */
  | { ok: true; kind: "replace"; target: GoogleItem[]; scopes: string[] };

const refuse = (status: number, error: string): GooglePlan => ({ ok: false, status, error });
/** a body list of items: an array of 1–3 known items (a string would match substrings; duplicates are dropped) */
function itemList(v: unknown, allowEmpty: boolean): GoogleItem[] | null {
  if (!Array.isArray(v) || v.length > GOOGLE_ITEMS.length || (!allowEmpty && !v.length) || !v.every(isGoogleItem)) return null;
  return GOOGLE_ITEMS.filter((i) => (v as unknown[]).includes(i));
}

/** every scope of these items — what a consent page that asks for them can grant */
export const itemScopes = (items: readonly GoogleItem[]): string[] => items.flatMap((i) => ITEM_SCOPES[i]);
/** the scopes of these items that the stored grant actually holds */
const storedOf = (items: readonly GoogleItem[], scope: string | null | undefined): string[] => { const s = new Set((scope ?? "").split(" ")); return itemScopes(items).filter((x) => s.has(x)); };

export function planGoogle(op: GoogleOp, body: Record<string, unknown>, ctx: { off: boolean; have: GoogleItem[] | null; needs: GoogleItem[] | null; scope?: string | null; needScopes?: string[] | null }): GooglePlan {
  if (ctx.off) return refuse(409, "这份数据副本没有启用 Google。"); // every operation, relink included (§18.1 S2)
  const have = ctx.have ?? [];
  if (op === "relink") {
    // renew what she has; after a removal that didn't finish, what she kept. Nothing on record → she chooses on the card.
    const items = have.length ? have : ctx.needs?.length ? ctx.needs : null;
    if (!items) return refuse(409, "在设置的 Google 卡里选择要连接的项目。");
    // review of 828706a, S1: renewing asks for — and keeps — only the scopes she already has. Google may approve a scope
    // it still remembers WITHOUT showing its box, so asking for an item's every scope could bring back one she left
    // unticked. Only after a removal that didn't finish (needs: nothing stored any more) are the items asked for afresh.
    // after a removal that didn't finish: the scopes that removal was going to ask for (what she had), not every scope
    // of the items — or she'd be asked again for a box she had left unticked (review of e8437dd, S3)
    const kept = ctx.needScopes?.filter((x) => itemScopes(items).includes(x));
    const ask = have.length ? storedOf(have, ctx.scope) : kept?.length ? kept : itemScopes(items);
    return { ok: true, kind: "link", items, includeGranted: false, ask, allow: ask };
  }
  if (op === "add") {
    if ("item" in body && "items" in body) return refuse(400, "unknown Google item");
    const wanted = "items" in body ? itemList(body.items, false) : isGoogleItem(body.item) ? [body.item] : null;
    if (!wanted) return refuse(400, "unknown Google item");
    if (wanted.every((i) => have.includes(i))) return refuse(409, "这些项目已经连接了。");
    // 21 §18.2 S1-1: include_granted_scopes only when she already has something here — on a first connection Google could
    // otherwise fold in an old grant it still remembers (an unlink whose revoke didn't go through, a reinstall).
    // Review S2: ask only for the NEW items; keep their scopes plus exactly the scopes already stored for what she has —
    // a box she left unticked on an item she has (e.g. 导出到 Google 文档) can't come back with the old token.
    const added = wanted.filter((i) => !have.includes(i));
    return { ok: true, kind: "link", items: added, includeGranted: have.length > 0, ask: itemScopes(added), allow: [...itemScopes(added), ...storedOf(have, ctx.scope)] };
  }
  if (op === "remove") {
    if (!isGoogleItem(body.item)) return refuse(400, "unknown Google item");
    if (!ctx.have) return refuse(409, "Google 还没有连接。");
    const target = have.filter((i) => i !== body.item);
    return { ok: true, kind: "replace", target, scopes: storedOf(target, ctx.scope) };
  }
  // set: the full list she wants; only when something goes away (adding alone is `add`, which revokes nothing)
  const target = itemList(body.items, true);
  if (!target) return refuse(400, "unknown Google item");
  if (!ctx.have) return refuse(409, "Google 还没有连接。");
  if (have.every((i) => target.includes(i))) return refuse(400, "没有要减少的项目：只增加请用「更新授权」。");
  // what she keeps: exactly the scopes she had for it; an item new in this swap: all of its scopes (a fresh box to tick)
  return { ok: true, kind: "replace", target, scopes: [...itemScopes(target.filter((i) => !have.includes(i))), ...storedOf(target.filter((i) => have.includes(i)), ctx.scope)] };
}

/** The one Google slot (one consent flow at a time). */
export interface GoogleGate { busy: boolean }
export type GoogleOpen = { status: "busy" } | { status: "refused"; code: number; error: string } | { status: "go"; plan: Extract<GooglePlan, { ok: true }> };
/** The start of every Google request (21 §18.1 S2, §18.2 S2-1/S2-2): the slot is claimed BEFORE the first await, so a
 * double click can't start a second flow while the first reads its body; a body that isn't a JSON object, a refusal or a
 * throw gives it back. On "go" the caller owns the slot and releases it when its flow ends. */
export async function openGoogleOp(gate: GoogleGate, op: GoogleOp, readBody: () => Promise<string>, ctx: () => Parameters<typeof planGoogle>[2]): Promise<GoogleOpen> {
  if (gate.busy) return { status: "busy" };
  gate.busy = true;
  try {
    let body: unknown;
    try { body = JSON.parse((await readBody()) || "{}"); } catch { body = undefined; }
    if (!body || typeof body !== "object" || Array.isArray(body)) { gate.busy = false; return { status: "refused", code: 400, error: "bad request" }; }
    const plan = planGoogle(op, body as Record<string, unknown>, ctx());
    if (!plan.ok) { gate.busy = false; return { status: "refused", code: plan.status, error: plan.error }; }
    return { status: "go", plan };
  } catch (e) { gate.busy = false; throw e; }
}
