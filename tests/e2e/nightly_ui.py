"""Silent browser self-test of M4.2 phase D surfaces: the nightly switch on /wiki (3 viewports) and the
purge option when a project is un-ticked on /connections (项目授权). Self-contained: own server on a free port, a fresh
temp data dir, a synthetic HOME and synthetic Claude Code projects, keys and Google/mail/agents off; nothing is
installed: the job counts as on through the test-only fake launchd (GOHAN_FAKE_LAUNCHD, launchdHost.ts — a plist and
loaded.json in a temp folder, no launchctl); 今晚先别写 only writes data/nightly/config.json in the temp dir.
  python3 tests/e2e/nightly_ui.py <out-dir>
"""
import json, os, socket, subprocess, sys, tempfile, time, urllib.request
from playwright.sync_api import sync_playwright

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
S = sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix="nightly-ui-"); os.makedirs(S, exist_ok=True)
with socket.socket() as _s:
    _s.bind(("127.0.0.1", 0)); PORT = _s.getsockname()[1]
U = f"http://localhost:{PORT}"
D = tempfile.mkdtemp(prefix="nightly-data-")
HOME = tempfile.mkdtemp(prefix="nightly-home-"); CC = os.path.join(HOME, "cc"); PROJ = os.path.realpath(os.path.join(HOME, "code", "app"))
os.makedirs(os.path.join(PROJ, ".git")); _cd = os.path.join(CC, "-" + PROJ.strip("/").replace("/", "-").replace(".", "-")); os.makedirs(_cd)
open(os.path.join(_cd, "s1.jsonl"), "w").write(json.dumps({"type": "user", "cwd": PROJ, "timestamp": "2026-11-09T09:00:00Z", "message": {"content": "hi"}}, separators=(",", ":")) + "\n")
FAKE = os.path.realpath(tempfile.mkdtemp(prefix="nightly-launchd-")); os.makedirs(os.path.join(FAKE, "LaunchAgents"))
open(os.path.join(FAKE, "LaunchAgents", "com.speakingpractice.nightly.plist"), "w").write("<plist/>")
open(os.path.join(FAKE, "loaded.json"), "w").write('["com.speakingpractice.nightly"]')
ENV = {**{k: v for k, v in os.environ.items() if k not in ("ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "JARVIS_DOCS_ROOT")},
       "SP_DATA_DIR": D, "PORT": str(PORT), "HOME": HOME, "CLAUDE_PROJECTS_DIR": CC, "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "GOHAN_FAKE_LAUNCHD": FAKE}
errs, fails = [], []
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""), flush=True)
    if not ok: fails.append(name)

srv = subprocess.Popen(["npx", "tsx", "src/server/index.ts"], cwd=ROOT, env=ENV,
                       stdout=open(os.path.join(S, "server.log"), "w"), stderr=subprocess.STDOUT)
for _ in range(60):
    try: urllib.request.urlopen(U + "/", timeout=1); break
    except Exception: time.sleep(0.5)
cfg = lambda: json.load(open(os.path.join(D, "nightly", "config.json"))) if os.path.exists(os.path.join(D, "nightly", "config.json")) else {}
OVERFLOW = "document.documentElement.scrollWidth > innerWidth + 1"
try:
    with sync_playwright() as pw:
        b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
        for (vw, vh, tag, deep) in [(1440, 900, "desktop", True), (820, 1180, "tablet", False), (390, 844, "phone", False)]:
            print(f"\n[每晚整理 {tag} {vw}×{vh}]")
            p = b.new_context(viewport={"width": vw, "height": vh}).new_page()
            p.on("pageerror", lambda e, t=tag: errs.append(f"{t}: {e}"))
            p.on("console", lambda m, t=tag: m.type == "error" and errs.append(f"{t}: {m.text}"))
            p.goto(U + "/wiki"); p.wait_for_selector(".card.nightly", timeout=15000); time.sleep(0.3)
            p.screenshot(path=f"{S}/nightly-{tag}.png", full_page=True)
            check("首页：有「每晚整理」卡片", p.locator(".card.nightly").count() == 1)
            for _ in range(30):  # the card renders the health state once; the server's first check takes a moment
                if "正在检查" not in (p.text_content(".nightly .nstate") or ""): break
                time.sleep(0.5); p.reload(); p.wait_for_selector(".card.nightly", timeout=15000)
            st = p.text_content(".nightly .nstate") or ""
            # 47 review S2-5: the same meaning and copy as the 设置 switch; no 「装之前会先问你」
            card = p.inner_text("#side") or ""  # 61 step 5: the card is in the right column; the heading carries the name and the time, the card the state
            check("首页：开着（定时任务在、也加载了）", "开着" in st, st)
            check("首页：和设置一样的说法，没有“装之前会先问你”", "每晚帮你写日记" in card and "11 点" in card and "烂笔头" in card and "装之前会先问你" not in (p.inner_text(".inkpage") or "") and p.locator('[data-night="off"]').count() == 0, card[:200])
            check("首页：列出今晚会读的来源", p.locator(".nightly .nsrc summary").count() == 1)
            check("首页：不横向溢出", not p.evaluate(OVERFLOW))
            if deep:
                p.click("[data-night='skip_tonight']"); p.wait_for_selector("[data-night='resume']", timeout=5000)
                check("今晚先别写 → 写入暂停到今天", cfg().get("pausedUntil") == time.strftime("%Y-%m-%d"), json.dumps(cfg()))
                p.click("[data-night='resume']"); p.wait_for_selector("[data-night='skip_tonight']", timeout=5000)
                check("今晚还是写吧 → 不再暂停", not cfg().get("pausedUntil") and cfg().get("enabled") is True, json.dumps(cfg()))
                # 项目授权 (/connections): un-ticking a project and its memory offers the purge (default on)
                sid = f"proj:{PROJ}"
                p.goto(U + "/connections#projects"); p.wait_for_selector(f'#projects li[data-id="{sid}"] input.read', timeout=15000)
                # docs/gohan/21 §17.1: the first 确认 needs a 授权方式; afterwards switches save as they change and deleting what
                # was collected is its own step, asked in the row once reading and memory are both off
                row = f'#projects li[data-id="{sid}"]'
                p.check("#projects input[value=all]")
                p.click("#projects button:has-text('确认')"); p.wait_for_selector("#projects > [role=status]:has-text('已保存')", timeout=5000)
                check("项目授权：打开时没有删除选项", p.locator(f"{row} button.purgeask").count() == 0)
                p.uncheck(f"{row} input.read"); p.wait_for_selector(f"{row} [role=status]:has-text('已关掉读取')", timeout=5000)
                p.uncheck(f"{row} input.memory"); p.wait_for_selector(f"{row} button.purgeask", timeout=5000)
                check("项目授权：取消读取和整理 → 这一行出现「删除已经收集的记录」", p.is_visible(f"{row} button.purgeask"))
                p.screenshot(path=f"{S}/settings-purge.png")
                p.click(f"{row} button.purgeask"); p.click(f"{row} button.purgeyes")
                p.wait_for_selector(f"{row} [role=status]:has-text('已删除')", timeout=5000)
                check("项目授权：删除后提示已删除", "已删除" in (p.text_content(f"{row} [role=status]") or ""), (p.text_content(f"{row} [role=status]") or "")[:60])
            p.context.close()
        b.close()
finally:
    srv.terminate()
    import shutil; shutil.rmtree(HOME, ignore_errors=True); shutil.rmtree(D, ignore_errors=True); shutil.rmtree(FAKE, ignore_errors=True)
check("没有控制台错误", not errs, "; ".join(errs[:3]))
print(f"\n{'ALL PASS' if not fails else f'{len(fails)} FAILED'} · {S}")
sys.exit(1 if fails else 0)
