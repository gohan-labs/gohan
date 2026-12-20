"""设置 · 高级 (docs/gohan/21 §5.7, §10 step 9): isolated servers, temporary HOME and data, no keys (a data copy never reads
.env), no Keychain, no model, muted Chromium with speech silenced. Runs twice: without REPO_PATH (an outside user's
install) and with a synthetic REPO_PATH (the author's).
python3 tests/e2e/settings_advanced_ui.py
Proves: 高级 is folded; it lists the terminal commands and where things are kept (paths and names only); 核对项目说法
appears — on the page and in the dialog — only with REPO_PATH, and /brief otherwise says what it needs. Does not prove:
the brief tool itself, real paths on her Mac.
"""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/e2e"))
from sim_audio import SILENCE_JS  # noqa: E402
from wp1c_voice_chain_silence import SILENT  # noqa: E402

fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

def run(repo: bool):
    tag = "作者（有 REPO_PATH）" if repo else "外部用户（没有 REPO_PATH）"
    with tempfile.TemporaryDirectory(prefix="gohan-adv-", dir="/tmp") as tmp:
        tmp = Path(tmp).resolve()
        home = tmp / "home"
        data = home / "data"  # under HOME, so the page must show it as ~/data (integration review S3)
        (data / "nightly").mkdir(parents=True)
        (data / "nightly/config.json").write_text('{"enabled":false}')
        repo_dir = home / "code" / "talk-project"
        (repo_dir / ".git").mkdir(parents=True)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        assert port != 4321
        url = f"http://127.0.0.1:{port}"
        env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"),
               "JARVIS_DOCS_ROOT": str(tmp / "docs"), "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0",
               "ANTHROPIC_API_KEY": "", "OPENAI_API_KEY": ""}
        for key in ["AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_FIRST_RUN", "SP_DOTENV"]:
            env.pop(key, None)
        if repo:
            env["REPO_PATH"] = str(repo_dir)
        log_path = tmp / "server.log"
        with log_path.open("w") as log:
            proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
            try:
                for _ in range(300):
                    if proc.poll() is not None:
                        raise RuntimeError("Server failed: " + log_path.read_text())
                    try:
                        urllib.request.urlopen(url + "/connections", timeout=1)
                        break
                    except Exception:
                        time.sleep(.1)
                with sync_playwright() as pw:
                    browser = pw.chromium.launch(args=["--mute-audio"])
                    page = browser.new_page(viewport={"width": 1440, "height": 900})
                    page.add_init_script(SILENCE_JS)
                    page.add_init_script(SILENT)
                    errors = []
                    page.on("pageerror", lambda e: errors.append(str(e)))
                    page.goto(url + "/connections#advanced")
                    page.wait_for_selector("#advancedList .card", state="attached")
                    if page.evaluate("String(window.speechSynthesis && window.speechSynthesis.speak).includes('[native code]')"):
                        raise SystemExit("speech is still native — not silenced; aborting")
                    check(f"{tag}：高级默认折叠", not page.eval_on_selector("#advancedBody", "d => d.open") and not page.is_visible("#advancedList"))
                    page.click("#advancedBody > summary")
                    text = page.inner_text("#advancedList")
                    check(f"{tag}：列出终端命令", all(c in text for c in ["npm run doctor", "npm run nightly", "npm run probe:codex", "npm run chrome-clip"]), text[:200])
                    check(f"{tag}：列出数据存放位置（只有路径和名字，家目录写成 ~）", "~/data" in text and str(home) not in text and "gohan.providers" in text and "jarvis.google" in text, text[-300:])
                    has = page.locator('#advancedList [data-advanced="brief"]').count() == 1
                    check(f"{tag}：核对项目说法{'出现' if repo else '不出现'}", has == repo, text[-200:])
                    brief = page.request.get(url + "/brief").text()
                    check(f"{tag}：/brief {'是工具本身' if repo else '是说明页'}", ("还没有开启" in brief) != repo, brief[:80])
                    direct = page.request.get(url + "/index.html").text()  # integration review S3: no way around the gate
                    check(f"{tag}：直接打开 /index.html 也{'是工具本身' if repo else '只是说明页'}", ("还没有开启" in direct) != repo, direct[:80])
                    page.goto(url + "/brief")
                    if repo:
                        page.wait_for_selector("#repo")
                        check(f"{tag}：/brief 打开工具本身", page.locator("#repo").count() == 1)
                    else:
                        page.wait_for_selector("main h1")
                        body = page.inner_text("main")
                        check(f"{tag}：/brief 写明需要先设置 REPO_PATH", "REPO_PATH" in body and "还没有开启" in body, body[:120])
                        check(f"{tag}：/brief 有共用导航", page.locator("nav.rail").count() == 1)  # 49: the shared left rail
                    # the dialog is gone (21 step 10): its 核对项目说法 link lived there; the 设置 page's 高级 has it (checked above)
                    page.goto(url + "/")
                    page.wait_for_selector("#typeInput")
                    check(f"{tag}：主页没有设置弹窗了", page.locator("#consent").count() == 0 and page.get_attribute("#railSettings", "href").startswith("/connections"))  # 49: the rail's 设置 (a notice may point it at its section)
                    check(f"{tag}：页面没有脚本错误", not errors, "; ".join(errors))
                    browser.close()
            finally:
                proc.terminate()
                proc.wait(timeout=10)

run(False)
run(True)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
