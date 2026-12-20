"""The Google cards on 连接服务 (docs/gohan/16 §5 + §13 B16): isolated server, SP_GOOGLE=0, no Keychain, no OAuth,
no network to Google, no model, no sound.
python3 tests/e2e/google_cards_ui.py
Real uploads go to the server (client.json validation + save). States the isolated server can't reach — linked items,
a removal waiting to re-link — are drawn from a faked /api/google/status; the add/remove POSTs still go to the real
server, which refuses them because Google is off in a data copy. Real OAuth is only verifiable on a real Mac.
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

SECRET = "GOCSPX-canary-s5-secret"
def desktop(**over):
    c = {"client_id": "123-abc.apps.googleusercontent.com", "project_id": "p", "auth_uri": "https://accounts.google.com/o/oauth2/auth",
         "token_uri": "https://oauth2.googleapis.com/token", "client_secret": SECRET, "redirect_uris": ["http://localhost"]}
    c.update(over)
    return json.dumps({"installed": c})

fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

with tempfile.TemporaryDirectory(prefix="gohan-gcards-", dir="/tmp") as tmp:
    data = Path(tmp) / "data"
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    files = Path(tmp) / "files"
    files.mkdir()
    (files / "web.json").write_text(json.dumps({"web": {"client_id": "x.apps.googleusercontent.com"}}))
    (files / "evil.json").write_text(desktop(token_uri="https://evil.example/token"))
    (files / "evil-redirect.json").write_text(desktop(redirect_uris=["https://evil.example/cb"]))
    (files / "client.json").write_text(desktop())
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(Path(tmp) / "none"),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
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

                # docs/gohan/21 §5.4, §18, §18.1: ONE Google card; items she ticks, one authorization; nothing ticked for her
                page.goto(url + "/connections")
                page.wait_for_selector('[data-google="drive"]')
                card = '[data-google="card"]'
                check("一张 Google 卡（不再是每项一张）", page.locator(card).count() == 1 and page.locator(f'{card} [data-google="gmail"]').count() == 1)
                check("没有客户端文件时，上传框就在 Google 卡里", page.locator(f'{card} [data-google="client"]').is_visible())
                for gid in ["gmail", "calendar", "drive"]:
                    row = f'[data-google="{gid}"]'
                    text = page.inner_text(row)
                    check(f"{gid}：写明数据去向，没有连接", "发给 AI" in text and "没有连接" in text, text)
                    check(f"{gid}：没有客户端文件时不能勾", page.is_disabled(f"{row} input.gpick"))
                check("没有客户端文件时「连接 Google」不能点", page.is_disabled(f"{card} button.gconnect"))
                dt = page.inner_text('[data-google="drive"]')
                check("云端硬盘写明搜全部文件（F6：不再只看选定文件夹）", "全部文件" in dt and "选定" not in dt and "Gohan 自己加的限制" not in dt, dt)
                check("云端硬盘仍写明别人写的文件只当资料、Office 暂时读不了", "不照着里面的话做事" in dt and "暂时读不了" in dt, dt)

                c = '[data-google="client"]'
                for name, why in [("web.json", "网页应用"), ("evil.json", "登录地址"), ("evil-redirect.json", "回调地址")]:
                    page.reload()
                    page.wait_for_selector(f"{c} input[type=file]")
                    page.set_input_files(f"{c} input[type=file]", str(files / name))
                    page.click(f"{c} button[type=submit]")
                    page.wait_for_selector(f"{c} .alert:not([hidden])")
                    msg = page.inner_text(f"{c} .alert")
                    check(f"{name} 被拒绝并说明原因", why in msg and SECRET not in msg, msg)
                check("被拒绝的文件没有写入", not (data / "google/client.json").exists())
                page.set_input_files(f"{c} input[type=file]", str(files / "client.json"))
                page.click(f"{c} button[type=submit]")
                page.wait_for_selector(f'{card} [data-google="client"]', state="detached")
                saved = data / "google/client.json"
                check("合格的 client.json 已保存为 0600", saved.exists() and (saved.stat().st_mode & 0o777) == 0o600, oct(saved.stat().st_mode) if saved.exists() else "missing")
                check("页面上不出现客户端密钥", SECRET not in page.content())
                check("数据副本里写明没有启用 Google", "没有启用 Google" in page.inner_text(card), page.inner_text(card))
                # the server refuses every operation in a data copy — relink included (21 §18.1 S2) — and unknown items
                st = lambda path, body: page.evaluate(f"fetch('{path}', {{method:'POST', headers:{{'content-type':'application/json'}}, body: JSON.stringify({json.dumps(body)})}}).then(r => r.status)")
                for path, body in [("/api/google/add", {"items": ["gmail"]}), ("/api/google/relink", {}), ("/api/google/set", {"items": []}), ("/api/google/remove", {"item": "gmail"})]:
                    check(f"数据副本里服务器拒绝 {path}", st(path, body) == 409)

                # states the isolated server can't reach: a faked status; the POSTs are captured (never reach Google)
                real = json.loads(page.evaluate("fetch('/api/google/status').then(r => r.text())"))
                sent = []
                def capture(route):
                    sent.append((route.request.url.rsplit("/", 1)[1], json.loads(route.request.post_data or "{}")))
                    route.fulfill(status=200, content_type="application/json", body='{"started":true}')
                page.route("**/api/google/add", capture); page.route("**/api/google/set", capture); page.route("**/api/google/relink", capture); page.route("**/api/google/remove", capture)
                fake = {**real, "linked": False, "items": [], "client": True, "canLink": True, "needs": None}
                page.route("**/api/google/status", lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps(fake)))
                page.reload()
                page.wait_for_selector(f"{card} button.gconnect")
                check("没连接：三项默认都不勾（D6）", not any(page.is_checked(f'[data-google="{g}"] input.gpick') for g in ["gmail", "calendar", "drive"]))
                check("一项都没勾时「连接 Google」不能点", page.is_disabled(f"{card} button.gconnect"))
                page.check('[data-google="gmail"] input.gpick'); page.check('[data-google="drive"] input.gpick')
                page.click(f"{card} button.gconnect")
                page.wait_for_timeout(300)
                check("「连接 Google」只申请勾上的两项，一次", sent[-1:] == [("add", {"items": ["gmail", "drive"]})], sent)

                # 21 §18.2 S2-2: while a request is in flight the whole card stays locked — even after a redraw (she ticks
                # another box) — and a second click sends nothing. The request is held open so "in flight" is real.
                held = []
                def hold(route):
                    sent.append(("add", json.loads(route.request.post_data or "{}")))
                    held.append(route)
                page.unroute("**/api/google/add")
                page.route("**/api/google/add", hold)
                page.reload()
                page.wait_for_selector(f"{card} button.gconnect")
                page.check('[data-google="gmail"] input.gpick')
                n = len(sent)
                page.click(f"{card} button.gconnect")
                page.wait_for_timeout(200)
                page.evaluate("""() => { const b = document.querySelector('[data-google="calendar"] input.gpick'); b.checked = !b.checked; b.dispatchEvent(new Event('change')); }""")
                page.evaluate("""() => document.querySelector('[data-google="card"] button.gconnect')?.click()""")
                page.wait_for_timeout(300)
                locked = page.is_disabled(f"{card} button.gconnect") and all(page.is_disabled(f'[data-google="{g}"] input.gpick') for g in ["gmail", "calendar", "drive"])
                check("请求进行中：重画后整张卡仍锁住，再点不会发第二次", len(sent) == n + 1 and locked, (sent[n:], locked))
                for r in held: r.fulfill(status=200, content_type="application/json", body='{"started":true}')
                page.wait_for_timeout(300)
                page.unroute("**/api/google/add")
                page.route("**/api/google/add", capture)

                fake.update({"linked": True, "email": "her@example.com", "items": ["gmail", "drive"], "expiresInDays": 4, "partial": {"drive": ["导出到 Google 文档"]}})
                page.reload()
                page.wait_for_selector(f"{card} button.grelink")
                check("已连接：显示账号，一直有「重新连接」", "her@example.com" in page.inner_text(card) and page.is_visible(f"{card} button.grelink"))
                note = page.locator(f"{card} .grelinknote")
                check("「重新连接」写明只续已有的权限（21 §18.4）", note.count() == 1 and "只续你已有的权限" in note.inner_text())
                check("已连接的项目勾着，没加的没勾", page.is_checked('[data-google="gmail"] input.gpick') and not page.is_checked('[data-google="calendar"] input.gpick'))
                check("没改勾选时没有「更新授权」", page.locator(f"{card} button.gupdate").count() == 0)
                gp = page.locator('[data-google="drive"] .gpartial')
                check("没开的子权限：那一行写明怎么打开（先移除再重新添加，21 §18.4）", gp.count() == 1 and "导出到 Google 文档" in gp.inner_text() and "重新添加" in gp.inner_text() and page.locator('[data-google="gmail"] .gpartial').count() == 0)
                n = len(sent)
                page.check('[data-google="calendar"] input.gpick')
                page.click(f"{card} button.gupdate")
                page.wait_for_timeout(300)
                check("只增加：不用确认，只申请新加的那一项（Google 保留已有的）", sent[n:] == [("add", {"items": ["calendar"]})], sent[n:])
                page.reload()
                page.wait_for_selector(f"{card} button.grelink")
                n = len(sent)
                page.uncheck('[data-google="drive"] input.gpick')
                page.click(f"{card} button.gupdate")
                page.wait_for_timeout(300)
                check("（有减少时出现确认，而不是直接发出请求）", page.locator(f"{card} .confirm").count() == 1 and len(sent) == n, sent[n:])
                if not page.locator(f"{card} .confirm").count():
                    raise SystemExit("no confirm — the rest of this check would prove nothing")
                conf = page.inner_text(f"{card} .confirm")
                check("有减少：先确认，写明整份撤销、只重新连接剩下的", "整份撤销" in conf and "只重新连接 Gmail" in conf and "云端硬盘" in conf and len(sent) == n, conf)
                page.click(f"{card} .confirm button.quiet")
                check("点「取消」不发请求", len(sent) == n and page.locator(f"{card} .confirm").count() == 0)
                page.click(f"{card} button.gupdate")
                page.click(f"{card} button.gconfirm")
                page.wait_for_timeout(300)
                check("确认后一次 set，正好是要保留的", sent[n:] == [("set", {"items": ["gmail"]})], sent[n:])
                n = len(sent)
                fake.update({"linked": False, "items": [], "needs": ["gmail", "calendar"], "expiresInDays": None})
                page.reload()
                page.wait_for_selector(f"{card} button.grelink")
                t = page.inner_text(card)
                check("没连回来：写明要重新连接哪些，只有一个「重新连接」", "Gmail、日历" in t and page.locator(f"{card} button").count() == 1 and page.locator(f"{card} input.gpick").count() == 0, t)
                page.click(f"{card} button.grelink")
                page.wait_for_timeout(300)
                check("「重新连接」续的是她保留的（relink，不带新项目）", sent[n:] == [("relink", {})], sent[n:])
                page.unroute("**/api/google/status")
                for r in ["add", "set", "relink", "remove"]: page.unroute(f"**/api/google/{r}")

                # Notion (moved from the dialog, 21 §18): on the page, the token never comes back
                page.goto(url + "/connections#notion")
                page.wait_for_selector("#notion input[name=notion-token]")
                check("Notion 在设置页，令牌框是密码框", page.get_attribute("#notion input[name=notion-token]", "type") == "password")
                page.fill("#notion input[name=notion-token]", "ntn_canary_token_123456")
                page.click("#notion button[type=submit]")
                page.wait_for_timeout(800)
                check("提交后令牌不留在页面上", "ntn_canary_token_123456" not in page.content() and page.input_value("#notion input[name=notion-token]") == "" if page.locator("#notion input[name=notion-token]").count() else "ntn_canary_token_123456" not in page.content())
                # 21 §18.2 S2-3: once connected (a faked status — a data copy never connects to Notion), the token is
                # nowhere on the page; 「断开」 works from the page (the real server's disconnect)
                ns = {"connected": False}
                page.route("**/api/notion/status", lambda rt: rt.fulfill(status=200, content_type="application/json", body=json.dumps({"connected": ns["connected"], "workspace": "测试空间" if ns["connected"] else "", "gdocs": False})))
                def nconnect(rt):
                    ns["connected"] = rt.request.post_data_json.get("token") == "ntn_canary_token_123456"
                    rt.fulfill(status=200, content_type="application/json", body=json.dumps({"connected": True, "workspace": "测试空间"}))
                def ndisconnect(rt):
                    ns["connected"] = False
                    rt.fallback()
                page.route("**/api/notion/connect", nconnect)
                page.route("**/api/notion/disconnect", ndisconnect)
                page.goto(url + "/connections#notion")
                page.wait_for_selector("#notion input[name=notion-token]")
                page.fill("#notion input[name=notion-token]", "ntn_canary_token_123456")
                page.click("#notion button[type=submit]")
                page.wait_for_selector("#notion .state.ok")
                nt = page.inner_text("#notion")
                check("连上 Notion 后：显示已连接，令牌不在页面上，也没有令牌框", "已连接「测试空间」" in nt and "ntn_canary_token_123456" not in page.content() and page.locator("#notion input").count() == 0, nt)
                page.click("#notion button.off")
                page.wait_for_selector("#notion input[name=notion-token]")
                check("设置页上「断开」Notion 后回到没有连接", "没有连接" in page.inner_text("#notion") and not ns["connected"])
                for r in ["status", "connect", "disconnect"]: page.unroute(f"**/api/notion/{r}")

                for w, h in [(1280, 720), (390, 844)]:
                    page.set_viewport_size({"width": w, "height": h})
                    page.goto(url + "/connections")
                    page.wait_for_selector('[data-google="drive"]')
                    over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                    check(f"{w}×{h} 没有横向滚动", over <= 0, str(over))
                check("页面没有脚本错误", not errors, "; ".join(errors))
                browser.close()
            check("服务器日志里没有客户端密钥", SECRET not in log_path.read_text())
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
