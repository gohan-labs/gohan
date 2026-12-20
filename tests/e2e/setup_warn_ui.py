"""A turn that fails because no key is connected: the page names the service, offers one fix and keeps saying so.
python3 tests/e2e/setup_warn_ui.py
Isolated server, no keys at all, so no model request can leave. No Keychain, no sound.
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

fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

with tempfile.TemporaryDirectory(prefix="gohan-warn-", dir="/tmp") as tmp:
    data = Path(tmp) / "data"
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(Path(tmp) / "none"), "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FIRST_RUN", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT"]:
        env.pop(key, None)
    log_path = Path(tmp) / "server.log"
    with log_path.open("w") as log:
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(200):
                if proc.poll() is not None:
                    raise RuntimeError("Server failed: " + log_path.read_text())
                try:
                    urllib.request.urlopen(url, timeout=1)
                    break
                except Exception:
                    time.sleep(.1)
            else:
                raise RuntimeError("Server did not start")
            with sync_playwright() as pw:
                browser = pw.chromium.launch(args=["--mute-audio"])
                page = browser.new_page(viewport={"width": 1440, "height": 900})
                page.add_init_script(SILENCE_JS)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(url + "/")
                page.wait_for_selector("#typeInput")
                check("开始时没有警告", page.locator("#setupWarn").is_hidden())
                page.fill("#typeInput", "你好")
                page.keyboard.press("Enter")
                page.wait_for_selector("#setupWarn:not([hidden])", timeout=15000)
                text = page.inner_text("#setupWarn")
                check("说清是哪一家", "Anthropic" in text and "还没有连接" in text, text)
                check("不提 .env", ".env" not in text, text)
                link = page.locator("#setupWarnAction")
                check("一个修复按钮指向设置页", link.get_attribute("href") == "/connections" and link.inner_text() == "去设置", link.inner_text())
                check("不再出现“再试一次”的旧提示", page.locator(".hintact").count() == 0)
                page.wait_for_timeout(5000)
                check("5 秒后还在", page.locator("#setupWarn").is_visible())
                page.evaluate("""() => window.dispatchEvent(new CustomEvent("gohan:setup", { detail: { stage: "tts", fix: { provider: "openai", kind: "credit", message: "OpenAI 账户余额不足，请充值后再试。", label: "去充值", href: "https://platform.openai.com/" } } }))""")
                check("别的环节恢复前仍显示第一条", "Anthropic" in page.inner_text("#setupWarn"))
                page.evaluate("""() => window.dispatchEvent(new CustomEvent("gohan:setup", { detail: { stage: "turn", fix: null } }))""")
                check("对话恢复后显示还没解决的那条", "OpenAI" in page.inner_text("#setupWarn"), page.inner_text("#setupWarn"))
                check("外部链接在新窗口打开", page.locator("#setupWarnAction").get_attribute("target") == "_blank")
                page.evaluate("""() => window.dispatchEvent(new CustomEvent("gohan:setup", { detail: { stage: "tts", fix: null } }))""")
                check("都解决后消失", page.locator("#setupWarn").is_hidden())

                page.goto(url + "/connections")
                page.wait_for_selector('[data-agent="codex"]')
                check("连接服务页列出 Claude Code 和 Codex", page.locator("[data-agent]").count() == 2)
                check("没有脚本错误", not errors, "; ".join(errors))
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
