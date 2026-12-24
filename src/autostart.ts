import { loadEnv, projectRoot } from "./core/env";
import { autostartStatus, defaultAutostartOpts, installAutostart, portInUse, restartAutostart, uninstallAutostart } from "./core/autostart";
import { dataDir } from "./core/ingest";
import { launchdHost } from "./core/launchdHost";

// npm run autostart -- --install | --uninstall | --restart | --status
loadEnv();
launchdHost(); // docs/gohan/47 §3: GOHAN_FAKE_LAUNCHD (test-only) set without SP_DATA_DIR stops here; a data copy still installs nothing
const port = Number(process.env.PORT ?? 4321);
const flag = (f: string) => process.argv.includes(f);

async function main() {
  if (process.env.SP_DATA_DIR) throw new Error("这是一份数据副本（设置了 SP_DATA_DIR），不安装开机任务。");
  if (flag("--install")) {
    const r = await installAutostart(defaultAutostartOpts(projectRoot(), dataDir()), port);
    console.log(`✓ 已设置开机自动运行：${r.plist}\n✓ 桌面图标：${r.opener}\n  卸载：npm run autostart -- --uninstall`);
    return;
  }
  if (flag("--uninstall")) {
    console.log((await uninstallAutostart()) ? "✓ 已取消开机自动运行，并移除了 Gohan 建的桌面图标。" : "本来就没有安装。");
    return;
  }
  if (flag("--restart")) {
    await restartAutostart();
    console.log("✓ 已重启。");
    return;
  }
  if (flag("--status")) {
    const s = await autostartStatus();
    console.log(`开机自动运行 · ${s.installed ? (s.loaded ? "已安装，已加载" : "已安装，但没有加载") : "还没安装"}${s.running ? ` · 运行中（进程 ${s.pid}）` : ""}${s.lastExit ? ` · 上次退出码 ${s.lastExit}` : ""}`);
    console.log(`页面 http://localhost:${port}/ · ${(await portInUse(port)) ? "能连上" : "连不上"}`);
    return;
  }
  console.log("用法：npm run autostart -- --install | --uninstall | --restart | --status");
}

main().catch((e) => { console.error(`没有完成：${e?.message ?? e}`); process.exit(1); });
