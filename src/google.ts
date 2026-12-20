import path from "node:path";
import { execFile } from "node:child_process";
import { loadEnv } from "./core/env";
import { dataDir } from "./core/ingest";
import { KeychainSecrets, ensureKeychainHelper, linkGoogle, loadClient, readGrant, unlinkGoogle, readAccount, itemsOf, isGoogleItem, GOOGLE_ITEMS, ITEM_SCOPES, googleCliRefusal } from "./core/google";
import { writeJsonAtomic } from "./core/jsonFile";

// `npm run google` — link the author's Google account (PLAN_CALENDAR §1).
//   npm run google -- --link [--email you@gmail.com] [--print-url]   opens (or prints) Google's consent page
//   npm run google -- --status                         the linked account, scopes, age (never the token)
//   npm run google -- --unlink                         revoke at Google + remove from the Keychain
loadEnv();
const argv = process.argv.slice(2);
const val = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };

async function main() {
  const refusal = googleCliRefusal(process.env); // before anything touches the Keychain
  if (refusal) { console.error(refusal); process.exitCode = 1; return; }
  const dir = dataDir();
  const accountFile = path.join(dir, "google", "account.json");
  const store = new KeychainSecrets(await ensureKeychainHelper(dir));
  if (argv.includes("--status")) {
    const g = await readGrant(store);
    if (!g) return console.log("Google：还没连接。运行 npm run google -- --link");
    const days = Math.floor((Date.now() - Date.parse(g.linkedAt)) / 86400000);
    return console.log(`Google：已连接 ${g.email} · ${days} 天前 · 权限：${g.scope.split(" ").map((s) => s.replace("https://www.googleapis.com/auth/", "")).join(", ")}`);
  }
  if (argv.includes("--unlink")) {
    const r = await unlinkGoogle(store);
    if (!r) return console.log("本来就没有连接。");
    if (r.revoked) return console.log("✓ 已撤销 Google 授权，并从钥匙串删除。");
    console.error("⚠ 已从钥匙串删除，但 Google 没有确认撤销：它那边可能还留着授权。请到 Google 账号的第三方访问页面（https://myaccount.google.com/connections）收回。");
    process.exitCode = 1;
    return;
  }
  if (argv.includes("--link")) {
    const saved = (await readAccount(dir))?.email;
    const expectedEmail = val("--email") ?? saved;
    const client = await loadClient(dir);
    console.log("正在打开 Google 的授权页面（3 分钟内完成）…");
    // --print-url: print the consent URL instead of opening the default browser (to finish it in another browser window)
    const openUrl = argv.includes("--print-url") ? async (u: string) => { console.log("CONSENT_URL " + u); } : (u: string) => new Promise<void>((res, rej) => execFile("/usr/bin/open", [u], (e) => (e ? rej(e) : res())));
    // docs/gohan/16 B16: renew the items already linked; nothing linked yet → only the items named with --items, never
    // all three by default (D6; 21 §18.2 review S3)
    const have = itemsOf((await readGrant(store))?.scope ?? "");
    const named = (val("--items") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (!have.length && (!named.length || !named.every(isGoogleItem))) {
      console.error("还没有连接 Google：用 --items 写明要连接哪几项，例如 npm run google -- --link --items calendar,gmail（可选 gmail、calendar、drive）。");
      process.exitCode = 1;
      return;
    }
    const items = have.length ? have : GOOGLE_ITEMS.filter((i) => named.includes(i));
    // renewing: ask for — and keep — exactly the permissions already stored (21 §18.4: Google may approve one it still
    // remembers without showing its box)
    const stored = ((await readGrant(store))?.scope ?? "").split(" ").filter((x) => have.some((i) => ITEM_SCOPES[i].includes(x)));
    const r = await linkGoogle({ client, store, expectedEmail, openUrl, items, ...(have.length ? { scopes: stored, allowScopes: stored } : {}) });
    await writeJsonAtomic(accountFile, { email: r.email }, 0o600);
    return console.log(`✓ 已连接 ${r.email}（授权存在钥匙串里）。${r.missing ? `没有勾选：${r.missing}` : ""}`);
  }
  console.log("用法：npm run google -- --link [--items gmail,calendar,drive] | --status | --unlink");
}
main().catch((e) => { console.error("google:", e?.message ?? e); process.exitCode = 1; });
