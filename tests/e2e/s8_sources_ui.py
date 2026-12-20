"""S8 source chips on /wiki: a Codex reply, a task sent through Gohan (record + whole answer) and a team-file change open
their stored record. Isolated server, synthetic HOME and data, no keys, no Keychain, no model, no sound; removed on exit.
python3 tests/e2e/s8_sources_ui.py
"""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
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

P = urllib.parse.quote("纸鹤")
with tempfile.TemporaryDirectory(prefix="gohan-s8-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data = tmp / "home", tmp / "data"
    (home / "Documents").mkdir(parents=True)
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    D = subprocess.run(["npx", "tsx", "tests/e2e/fixture_s8_sources.ts", str(data)], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN", "CODEX_HOME"]:
        env.pop(key, None)
    log_path = tmp / "server.log"
    with log_path.open("w") as log:
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(200):
                if proc.poll() is not None: raise RuntimeError("Server failed: " + log_path.read_text())
                try: urllib.request.urlopen(url + "/wiki", timeout=1); break
                except Exception: time.sleep(.1)
            else: raise RuntimeError("Server did not start")
            with sync_playwright() as pw:
                browser = pw.chromium.launch(args=["--mute-audio"])
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                page.add_init_script(SILENCE_JS)
                errors, google = [], []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.on("console", lambda m: m.type == "error" and errors.append(m.text))
                page.on("request", lambda r: "google.com" in r.url and google.append(r.url))
                page.goto(url + f"/wiki#/p/{P}"); page.wait_for_selector("button.srcbtn")
                labels = [b.text_content() for b in page.locator("button.srcbtn").all()]
                for want in ["Codex", "Gohan 派的任务", "任务回答", "团队文件"]:
                    check(f"来源可点：{want}", want in labels, labels)

                page.locator("button.srcbtn", has_text="Codex").first.click()
                box = page.locator(".tracebox").first; box.wait_for()
                check("Codex：显示原始记录", "导出做好了" in (box.text_content() or ""), box.text_content())

                page.locator("button.srcbtn", has_text="任务回答").first.click()
                box = page.locator(".tracebox", has_text="Codex answered"); box.wait_for()
                check("任务回答：先显示截短的一行", "END-OF-ANSWER" not in (box.text_content() or ""))
                box.locator("[data-full]").click()
                page.get_by_text("END-OF-ANSWER").wait_for()
                check("任务回答：点开看完整回答", "END-OF-ANSWER" in page.inner_text("body"))
                check("任务回答：回答里的 HTML 只当文字", page.title() != "XSS" and page.locator(".tracebox img").count() == 0)

                page.locator("button.srcbtn", has_text="团队文件").first.click()
                box = page.locator(".tracebox", has_text="报价单"); box.wait_for()
                link = box.locator("a")
                check("团队文件：显示修改人和文件名", "王小明" in (box.text_content() or ""), box.text_content())
                check("团队文件：链接到 Google 云端硬盘（新标签，不带来源）", link.get_attribute("href") == "https://docs.google.com/spreadsheets/d/f1" and "noopener" in (link.get_attribute("rel") or ""))
                check("没有自动请求 Google", not google, google)

                bad = page.request.get(url + f"/api/wiki/agent-result?date={D}&id=" + urllib.parse.quote("agent:../../x:result"))
                check("完整回答接口：拒绝路径样式的 id", bad.status == 400, bad.status)
                bad2 = page.request.get(url + "/api/wiki/agent-result?date=../../etc&id=agent:t0000000a:result")
                check("完整回答接口：拒绝不是日期的 date", bad2.status == 400, bad2.status)

                for name, w in [("phone", 390)]:
                    page.set_viewport_size({"width": w, "height": 800})
                    check(f"{name}：不横向溢出", page.evaluate("() => document.documentElement.scrollWidth <= innerWidth + 1"))
                check("没有页面错误", not errors, errors)
                browser.close()
        finally:
            proc.terminate(); proc.wait(timeout=10)
print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
