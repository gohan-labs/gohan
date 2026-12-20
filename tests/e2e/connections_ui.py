"""The first-run 连接服务 page: isolated server, no real keys, no Keychain, no model, no sound.
python3 tests/e2e/connections_ui.py
Provider checks are faked (SP_FAKE_PROVIDERS): a key containing "good-key" is accepted.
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

GOOD = "good-key-1234567890-wxyz"
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

with tempfile.TemporaryDirectory(prefix="gohan-conn-", dir="/tmp") as tmp:
    data = Path(tmp) / "data"
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(Path(tmp) / "none"),
           "SP_FIRST_RUN": "1", "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT"]:
        env.pop(key, None)
    log_path = Path(tmp) / "server.log"
    with log_path.open("w") as log:
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(200):
                if proc.poll() is not None:
                    raise RuntimeError("Server failed: " + log_path.read_text())
                try:
                    urllib.request.urlopen(url + "/connections", timeout=1)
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
                page.wait_for_selector('[data-provider="anthropic"]')
                check("首次打开直接到连接服务", page.url.endswith("/connections"), page.url)
                check("开始使用还不能点", page.locator("#start").is_hidden())
                check("写明还缺哪些", "Anthropic、OpenAI" in page.inner_text("#remaining"), page.inner_text("#remaining"))
                check("说明订阅不能代替密钥", "订阅不能代替" in page.inner_text("main"))
                page.wait_for_selector("#subscription")
                check("没有项目时订阅同意也显示（21 §17.1 S2-6）", page.is_visible("#agents #subscription") and not page.is_checked("#subscription input.subscription"))
                for pid in ["anthropic", "openai", "azure"]:
                    text = page.inner_text(f'[data-provider="{pid}"]')
                    check(f"{pid} 卡片写明数据去向和收费", "发给" in text and "计费" in text, text)

                a = '[data-provider="anthropic"]'
                page.fill(f"{a} input[type=password]", "bad-key-1234567890-wxyz")
                page.click(f"{a} button[type=submit]")
                page.wait_for_selector(f"{a} .alert:not([hidden])")
                check("错误密钥说明原因", "不接受" in page.inner_text(f"{a} .alert"), page.inner_text(f"{a} .alert"))
                page.wait_for_timeout(5000)
                check("错误 5 秒后还在", page.locator(f"{a} .alert").is_visible())
                check("输入框已清空", page.input_value(f"{a} input[type=password]") == "")

                page.fill(f"{a} input[type=password]", GOOD)
                page.click(f"{a} button[type=submit]")
                page.wait_for_selector(f"{a}.on")
                check("连接后只显示末 4 位", "wxyz" in page.inner_text(a) and GOOD not in page.content(), page.inner_text(a))

                o = '[data-provider="openai"]'
                page.fill(f"{o} input[type=password]", GOOD)
                page.keyboard.press("Enter")
                page.wait_for_selector(f"{o}.on")
                check("两项必需连好后可以开始", page.locator("#start").is_visible())
                check("Azure 仍是没有连接", "没有连接" in page.inner_text('[data-provider="azure"]'))

                z = '[data-provider="azure"]'
                page.click(f"{z} button.reveal")  # optional: 「连接」 opens the form (docs/gohan/21 step 3)
                page.fill(f"{z} input[type=password]", GOOD)
                page.click(f"{z} button[type=submit]")
                page.wait_for_selector(f"{z} .alert:not([hidden])")
                check("Azure 没填区域会提示", "区域" in page.inner_text(f"{z} .alert"))
                page.fill(f"{z} input[type=password]", GOOD)
                page.fill(f"{z} input[name=azure-region]", "East US")
                page.click(f"{z} button[type=submit]")
                page.wait_for_selector(f"{z}.on")
                check("Azure 显示规范后的区域", "eastus" in page.inner_text(z), page.inner_text(z))

                page.click(f"{z} button.off")
                page.wait_for_selector(f"{z}:not(.on)")
                check("断开后回到没有连接", "没有连接" in page.inner_text(z))

                page.goto(url + "/")
                page.wait_for_selector("#typeInput")
                check("连好后首页不再跳转", not page.url.endswith("/connections"), page.url)
                # 21 step 10: 「设置」 in the nav goes straight to the 设置 page (no dialog)
                page.click("#railSettings")  # 49: 设置 is the shared rail's link now (was #sourcesLink in the top bar)
                try:
                    page.wait_for_url("**/connections", timeout=10000)
                except Exception:
                    pass
                check("导航的「设置」直接打开设置页", page.url.endswith("/connections") and page.locator("#consent").count() == 0, page.url)

                for w, h in [(1280, 720), (390, 844)]:
                    page.set_viewport_size({"width": w, "height": h})
                    page.goto(url + "/connections")
                    page.wait_for_selector('[data-provider="azure"]')
                    over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                    check(f"{w}×{h} 没有横向滚动", over <= 0, str(over))
                check("页面没有脚本错误", not errors, "; ".join(errors))
                browser.close()
            check("服务器日志里没有密钥", GOOD not in log_path.read_text())
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
