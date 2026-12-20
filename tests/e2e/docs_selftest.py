"""Silent browser self-test of 「文档」 (D1, PLAN_DOCS §6). Self-contained: starts its own server on a
fresh temp data dir (never the author's data/ or ~/Documents), with `open` and the Trash stubbed.
  python3 tests/e2e/docs_selftest.py <out-dir>
Muted Chromium; screenshots at 3 viewports.
"""
import json, os, subprocess, sys, tempfile, time, urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
S = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix="docs-ui-"); os.makedirs(S, exist_ok=True)
PORT = 4397; U = f"http://localhost:{PORT}"
D = tempfile.mkdtemp(prefix="docs-data-"); DOCS = os.path.join(D, "data", "Documents-Jarvis", "docs"); os.makedirs(DOCS)
OPEN_LOG = os.path.join(D, "open.jsonl")
errs, fails = [], []

def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)

EVIL = """---
title: "外部笔记"
external: false
---
# 不会显示的一级标题

<script>window.__pwned = 1</script> <img src=x onerror="window.__pwned=2">

[坏链接](JaVaScRiPt:alert(1)) [好链接](https://example.com/a) ![像素](https://track.example/p.png)

- 第一条
- [x] 做完了

| 列 | 值 |
|--|--|
| a | 1 |
"""
open(os.path.join(DOCS, "外部笔记.md"), "w").write(EVIL)
open(os.path.join(DOCS, "会议记录.md"), "w").write("# 会议\n\n第一段。\n")

subprocess.run(f"lsof -ti tcp:{PORT} | xargs kill 2>/dev/null", shell=True)
srv = subprocess.Popen(["npx", "tsx", "src/server/index.ts"], cwd=ROOT,
                       env={**os.environ, "SP_DATA_DIR": os.path.join(D, "data"), "PORT": str(PORT), "SP_OPEN_STUB": OPEN_LOG, "SP_TRASH_STUB": os.path.join(D, "trash")},
                       stdout=open(os.path.join(S, "server.log"), "w"), stderr=subprocess.STDOUT)
for _ in range(60):
    try: urllib.request.urlopen(U + "/", timeout=1); break
    except Exception: time.sleep(0.5)

OVERFLOW = "document.documentElement.scrollWidth > innerWidth + 1"
try:
    with sync_playwright() as pw:
        b = pw.chromium.launch(args=["--mute-audio"])
        for (vw, vh, tag, deep) in [(1440, 900, "desktop", True), (820, 1180, "tablet", False), (390, 844, "phone", False)]:
            print(f"\n[文档 {tag} {vw}×{vh}]")
            p = b.new_context(viewport={"width": vw, "height": vh}).new_page()
            p.on("pageerror", lambda e, t=tag: errs.append(f"{t}: {e}"))
            p.on("console", lambda m, t=tag: m.type == "error" and errs.append(f"{t}: {m.text}"))
            p.goto(U + "/tools#/docs"); p.wait_for_selector(".doccard", timeout=15000); time.sleep(0.4)
            p.screenshot(path=f"{S}/docs-{tag}-list.png", full_page=True)
            want = 2 if deep else 1  # the desktop pass deletes one in Finder
            check(f"列表：{want} 份文档", p.locator(".doccard").count() == want, str(p.locator(".doccard").count()))
            check("列表：放进来的文件标「外部资料」", p.locator(".doccard:has-text('外部笔记') .badge:has-text('外部资料')").count() == 1)
            check("列表：在工具页，左栏「工具」亮着（49 §1.3：文档从烂笔头搬到工具）", p.get_attribute("nav.rail a[data-layer=tools]", "aria-current") == "page")
            check("列表：不横向溢出", not p.evaluate(OVERFLOW))
            p.click(".doccard:has-text('外部笔记')"); p.wait_for_selector(".mdbody p", timeout=5000); time.sleep(0.3)
            p.screenshot(path=f"{S}/docs-{tag}-reader.png", full_page=True)
            body = p.text_content(".mdbody") or ""
            check("阅读：<script> 显示成文字", "<script>" in body)
            check("阅读：脚本和 onerror 没有执行", p.evaluate("window.__pwned === undefined"))
            check("阅读：正文里没有 script/img 元素", p.locator(".mdbody script, .mdbody img").count() == 0)
            check("阅读：危险链接被停用", p.locator(".mdbody .link-off").count() == 1 and p.locator(".mdbody a[href^='javascript' i]").count() == 0)
            check("阅读：好链接显示真实域名", "(example.com)" in body)
            check("阅读：远程图片不加载", "图片未加载" in body)
            check("阅读：表格和任务列表", p.locator(".mdbody table").count() == 1 and p.locator(".mdbody li.task").count() == 1)
            check("阅读：不横向溢出", not p.evaluate(OVERFLOW))
            if deep:
                p.click("button:has-text('在 Finder 中显示')"); time.sleep(0.5)
                argv = [json.loads(l) for l in open(OPEN_LOG)] if os.path.exists(OPEN_LOG) else []
                check("打开：在 Finder 中显示 → open -R 已索引的路径", bool(argv) and argv[-1][0] == "-R" and argv[-1][1].endswith("外部笔记.md"), str(argv[-1:]))
                # an edit in another editor shows up within 2s
                p.goto(U + "/tools#/docs"); p.click(".doccard:has-text('会议')"); p.wait_for_selector(".mdbody p")
                f = os.path.join(DOCS, "会议记录.md")
                open(f, "a").write("\n别处加的一段。\n"); t0 = time.time()
                try:
                    p.wait_for_selector(".mdbody p:has-text('别处加的一段')", timeout=2500)
                    check("同步：别的编辑器改了，2 秒内显示", True, f"{time.time() - t0:.1f}s")
                except Exception:
                    check("同步：别的编辑器改了，2 秒内显示", False)
                check("同步：标「在别处改过」", p.locator(".badge:has-text('外部资料'), .badge:has-text('在别处改过')").count() >= 1)
                # the in-app editor autosaves to the real file
                p.click("button:has-text('编辑')"); p.fill(".doceditor textarea", "# 会议\n\n在 App 里改的。\n")
                p.wait_for_selector(".savestate:has-text('已保存')", timeout=5000)
                p.screenshot(path=f"{S}/docs-{tag}-editor.png", full_page=True)
                check("编辑：自动保存进文件", "在 App 里改的" in open(f).read())
                check("编辑：文件开头的属性还在", open(f).read().startswith("---\n"))
                # deleted in Finder → gone from the list, never recreated
                p.click("button:has-text('完成')"); time.sleep(0.3)
                p.goto(U + "/tools#/docs"); p.wait_for_selector(".doccard")
                os.remove(f); time.sleep(1.0)  # the open list follows the folder (watcher → push)
                check("删除：在 Finder 删了 → 列表里没有了", p.locator(".doccard:has-text('会议')").count() == 0)
                check("删除：没有被重新创建", not os.path.exists(f))
            p.context.close()
        b.close()
finally:
    srv.terminate()

check("没有控制台错误", not errs, "; ".join(errs[:3]))
print(f"\n{'ALL PASS' if not fails else f'{len(fails)} FAILED'} · screenshots: {S}")
sys.exit(1 if fails else 0)
