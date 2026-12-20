import { createInterface } from "node:readline/promises";
import { loadEnv } from "./core/env";
import { dataDir } from "./core/ingest";
import { ClipInstallRefused, clipInstallDir, installChromeClip, validPort } from "./core/chromeClipInstall";

// `npm run chrome-clip` — put the Chrome extension (PLAN_BROWSER P4) where Chrome loads it from, then tell the author
// the two steps that only they can do. The same as 「准备扩展」 on the 设置 page (docs/gohan/21 §22).
// `-- --force`: replace a copy made by another Gohan (another key) or for another port — only after typing yes in a
// terminal (gohan-bc 11-11, like D7): the extension's id changes, it has to be paired again, clips from the old one stop.
loadEnv(); // PORT from .env (docs/install.md); a variable already set in the environment still wins
const argv = process.argv.slice(2);
const port = validPort(process.env.PORT ?? 4321);
if (port == null) { console.error(`PORT=${process.env.PORT} 不是一个端口（1–65535 的整数）。没有改动。`); process.exit(1); }
const dest = clipInstallDir({ dataDir: dataDir(), dataCopy: !!process.env.SP_DATA_DIR });
let force = false;
if (argv.includes("--force")) {
  console.log(`
  --force 会覆盖 ${dest} 里现有的扩展文件：
    · 如果那是另一份 Gohan 装的，扩展会换成这一份的身份（扩展 id 改变）；
    · 已经配对的要重新配对，旧的剪藏会断开；
    · 扩展会连到端口 ${port}。
`);
  if (!process.stdin.isTTY) { console.error("--force 只能在终端里亲手确认，不接受管道输入。没有改动。"); process.exit(1); }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const a = (await rl.question("确定要覆盖吗？输入 yes 继续：")).trim();
  rl.close();
  if (a !== "yes") { console.log("没有改动。"); process.exit(1); }
  force = true;
}
try {
  const ext = await installChromeClip({ dataDir: dataDir(), dest, port, force });
  console.log(`
  Gohan 剪藏 ${ext.version} 已放好：${ext.dir}（连接端口 ${port}）

  第一次：
    1. Chrome 打开 chrome://extensions ，右上角打开「开发者模式」
    2. 点「加载已解压的扩展程序」，选上面这个文件夹
    3. 在「设置」的 Chrome 剪藏里点「连接 Chrome 扩展」，把 6 位码输入扩展弹窗
  以后更新：再运行一次这个命令（或在「设置」里点「更新文件」），然后在 chrome://extensions 点 Gohan 剪藏的刷新按钮。
`);
} catch (e) {
  if (e instanceof ClipInstallRefused) {
    // what to do depends on why (21 §22.2 S3-2): a port first means "say which port", not "force"
    const next = e.code === "other-port"
      ? `如果助理实际在那个端口运行，请用 PORT=<端口> npm run chrome-clip 再试一次。确定要改连到端口 ${port}，才运行 npm run chrome-clip -- --force。`
      : e.code === "other-key" ? "确定要用这一份替换，请运行 npm run chrome-clip -- --force（扩展 id 会改变，要重新配对）。"
      : "--force 也不会跳过这一项：请先按上面的说明处理。";
    console.error(`${e.message}\n${next}`);
    process.exit(1);
  }
  throw e;
}
