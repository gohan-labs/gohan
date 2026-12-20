"""Chrome 剪藏 on 设置 (docs/gohan/21 §22): isolated server on a data copy, temp HOME, no keys, no model, muted.
python3 tests/e2e/clip_install_ui.py
In a data copy the extension goes to <data>/chrome-clip (never the real ~/Library/…) and 「在访达中显示」 is logged to
<data>/clip-open.log instead of opening Finder. What it proves: another site can't trigger the install; nothing pairs
before the files are there; the files land where the server decides, for its port; reveal opens only the folder on
record; copy, the three steps, pairing (through the extension's real /api/clip/pair), disconnect, 更新文件 only for a
newer version; the dialog only links here. Not covered: loading the extension in a real Chrome, Finder, the real home.
"""
import json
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

with tempfile.TemporaryDirectory(prefix="gohan-clipui-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data = tmp / "home", tmp / "data"
    home.mkdir()
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"),
           "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_FAKE_GOOGLE", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN"]:
        env.pop(key, None)
    ext_dir = data / "chrome-clip"
    open_log = data / "clip-open.log"
    log_path = tmp / "server.log"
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
                ctx = browser.new_context(viewport={"width": 1440, "height": 900}, permissions=["clipboard-read", "clipboard-write"])
                page = ctx.new_page()
                page.add_init_script(SILENCE_JS)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(url + "/connections#clip")
                page.wait_for_selector("#clip button.cinstall")

                # another site can't trigger it: the page's own session, but a foreign Origin → refused, nothing written
                r = page.request.post(url + "/api/clips/install", data={}, headers={"Origin": "http://evil.example"})
                check("install with a foreign Origin is refused (403) and writes nothing", r.status == 403 and not ext_dir.exists(), r.status)
                r = page.request.post(url + "/api/clips/reveal", data={}, headers={"Origin": "http://evil.example"})
                check("reveal with a foreign Origin is refused (403)", r.status == 403 and not open_log.exists(), r.status)
                # nothing to pair with or reveal before the files are there (21 §22.1 S3-6)
                check("before install: pair-start refused (409)", page.request.post(url + "/api/clips/pair-start", data={}).status == 409)
                check("before install: reveal refused (409), Finder not asked", page.request.post(url + "/api/clips/reveal", data={}).status == 409 and not open_log.exists())

                card = "#clip"
                check("not installed: 准备扩展 and what it is for", "没有安装" in page.inner_text(card) and "只读你点的那一页" in page.inner_text(card))
                # the request body is ignored: a path or a port in it changes nothing
                page.click(f"{card} button.cinstall")
                page.wait_for_selector(f"{card} button.creveal")
                popup = (ext_dir / "popup.js").read_text() if (ext_dir / "popup.js").exists() else ""
                check("准备扩展: the files are in <data>/chrome-clip, for this server's port", all((ext_dir / f).is_file() for f in ["manifest.json", "popup.html", "popup.js"]) and f'127.0.0.1:{port}"' in popup, popup[:120])
                check("…and nothing under the temp HOME's Library", not (home / "Library").exists())
                rec = json.loads((data / "web/clip-ext.json").read_text())
                check("the identity record names the folder", rec["dir"] == str(ext_dir), rec)
                t = page.inner_text(card)
                check("installed: where it is, and the three steps in Chrome", str(ext_dir) in t and "开发者模式" in t and "加载已解压的扩展程序" in t and "chrome://extensions" in t, t[:300])
                r = page.request.post(url + "/api/clips/install", data={"dir": str(tmp / "evil"), "port": 1}).json()
                check("a path or a port in the request body is ignored", not (tmp / "evil").exists() and f'127.0.0.1:{port}"' in (ext_dir / "popup.js").read_text(), r)

                page.click(f"{card} button.creveal")
                page.wait_for_timeout(300)
                logged = open_log.read_text().splitlines() if open_log.exists() else []
                check("在访达中显示: only the folder on record (logged in a copy)", logged == [json.dumps(["-R", str(ext_dir / "manifest.json")], separators=(",", ":"))], logged)
                # the record pointing elsewhere: reveal refuses, Finder is not asked
                rec2 = {**rec, "dir": str(tmp / "elsewhere")}
                (data / "web/clip-ext.json").write_text(json.dumps(rec2))
                r = page.request.post(url + "/api/clips/reveal", data={})
                check("a record naming another folder: reveal refused, nothing opened", r.status == 409 and len(open_log.read_text().splitlines()) == 1, r.status)
                (data / "web/clip-ext.json").write_text(json.dumps(rec))
                (data / "web/clip-ext.json").chmod(0o600)

                page.click(f"{card} button.ccopy")
                page.wait_for_timeout(200)
                check("复制 chrome://extensions puts it on the clipboard", page.evaluate("navigator.clipboard.readText()") == "chrome://extensions")

                # pairing, as the extension does it (its real endpoint, its Origin)
                page.click(f"{card} button.cpair")
                page.wait_for_selector(f'{card} [data-clip="code"]')
                code = page.inner_text(f'{card} [data-clip="code"]').strip()
                req = urllib.request.Request(url + "/api/clip/pair", data=json.dumps({"code": code}).encode(), method="POST",
                                             headers={"content-type": "application/json", "origin": f"chrome-extension://{rec['id']}"})
                tok = json.loads(urllib.request.urlopen(req, timeout=5).read())
                check("the extension pairs with the code from the page", bool(tok.get("token")), tok)
                page.wait_for_selector(f"{card} button.off", timeout=10000)
                check("paired: 已连接 and 断开", "已连接" in page.inner_text(card))
                check("the code isn't on the page any more", code not in page.inner_text(card))
                page.click(f"{card} button.off")
                page.wait_for_selector(f"{card} button.cpair", timeout=5000)
                check("断开: back to 连接 Chrome 扩展", "还没配对" in page.inner_text(card))

                # 更新文件 only for a NEWER version than the one installed
                for v, want in [("0.0.1", True), ("99.0.0", False)]:
                    (data / "web/clip-ext.json").write_text(json.dumps({**rec, "version": v}))
                    (data / "web/clip-ext.json").chmod(0o600)
                    page.reload()
                    page.wait_for_selector(f"{card} button.creveal")
                    check(f"installed {v}: 更新文件 {'shown' if want else 'not shown'}", (page.locator(f"{card} button.cinstall").count() == 1) == want, page.inner_text(card)[:200])
                (data / "web/clip-ext.json").write_text(json.dumps(rec))
                (data / "web/clip-ext.json").chmod(0o600)


                page.set_viewport_size({"width": 390, "height": 844})
                page.goto(url + "/connections#clip")
                page.wait_for_selector(f"{card} button.creveal")
                over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                check("390×844: no horizontal scroll", over <= 0, over)
                check("no script errors", not errors, "; ".join(errors))
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
