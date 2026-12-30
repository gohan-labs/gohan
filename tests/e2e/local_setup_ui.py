"""Local setup, step one (docs/gohan/47): the first-time setup by layer, and the 设置 page's two switches — 每晚帮你写日记
(记忆) and 开机自动打开 Gohan (高级) — on an isolated server: temp HOME, temp SP_DATA_DIR, a free port (never 4321), no keys,
SP_AGENTS=0 SP_GOOGLE=0 SP_MAIL=0, fake providers, muted Chromium with speech silenced (24 §2), and the test-only fake
launchd (GOHAN_FAKE_LAUNCHD, src/core/launchdHost.ts): LaunchAgents and Desktop are folders in the temp dir, and
launchctl / plutil / osacompile are only written to calls.jsonl — nothing is started, nothing under ~/Library is touched.
python3 tests/e2e/local_setup_ui.py

What it proves:
  - a fresh install shows exactly two required steps (keys, a first sentence), then the optional nightly diary (70 A10);
    Claude Code / Codex and the projects sit under 任务（可选）, Google under 工具（可选）, none counted in 还差 N 步;
  - the nightly switch: on writes the same plist `npm run nightly -- --install` writes (fixed template, TMPDIR in it) and
    bootstraps it through argv; off removes it; the page state follows; the setup step follows;
  - installed from the terminal (the real CLI, same fake launchd) → the page shows it on; uninstalled there → off;
  - the autostart switch writes / removes only the plist and the desktop icon — launchctl is never called for
    com.gohan.assistant (calls.jsonl); the copy says it takes effect at the next login;
  - the switch routes take {"on": bool} only (extra keys, paths → 400) and stay behind the guard (no cookie → 401);
  - GOHAN_FAKE_LAUNCHD pointing inside HOME stops the server at startup.
Not covered: a real launchd (whether the job runs at 23:00, reads the Keychain, gets a 文稿 privacy prompt — S10 on a
real Mac), a real login, the real desktop icon.
"""
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/e2e"))
from sim_audio import SILENCE_JS  # noqa: E402

GOOD = "good-key-1234567890-wxyz"
NIGHTLY = "com.speakingpractice.nightly"
AUTO = "com.gohan.assistant"
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]

with tempfile.TemporaryDirectory(prefix="gohan-localsetup-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data, fake = tmp / "home", tmp / "data", tmp / "launchd"
    for d in [home, data / "nightly", fake]:
        d.mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":true,"homeMood":false}')
    agents_dir = fake / "LaunchAgents"
    nightly_plist, auto_plist = agents_dir / f"{NIGHTLY}.plist", agents_dir / f"{AUTO}.plist"
    opener = fake / "Desktop" / "打开 Gohan.app"
    port = free_port()
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "SP_FIRST_RUN": "1",
           "GOHAN_FAKE_LAUNCHD": str(fake)}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_FAKE_GOOGLE", "JARVIS_DOCS_ROOT", "SP_DOTENV"]:
        env.pop(key, None)

    def calls():
        f = fake / "calls.jsonl"
        return [json.loads(l) for l in f.read_text().splitlines()] if f.exists() else []
    def cli(script, *args):
        return subprocess.run(["node", "--import", "tsx", script, *args], cwd=ROOT, env=env, capture_output=True, text=True, timeout=120)

    # gate 2 (launchdHost.ts): a fake folder inside HOME is refused — the server does not start
    bad_dir = home / "Library"
    bad_dir.mkdir()
    r = subprocess.run(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env={**env, "PORT": str(free_port()), "GOHAN_FAKE_LAUNCHD": str(bad_dir)}, capture_output=True, text=True, timeout=60)
    check("GOHAN_FAKE_LAUNCHD inside HOME: the server stops at startup", r.returncode != 0 and "不能在用户目录下面" in (r.stderr + r.stdout), (r.returncode, r.stderr[-300:]))
    check("…and nothing was written there", not any(bad_dir.iterdir()))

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
            else:
                raise RuntimeError("Server did not start")
            with sync_playwright() as pw:
                browser = pw.chromium.launch(args=["--mute-audio"])
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                page.add_init_script(SILENCE_JS)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                step = lambda sid: f'#setupSteps li[data-step="{sid}"]'
                nsw = '[data-memory="nightly"] button[data-switch="nightly"]'

                # ---- 47 §1.1, 70 A10: two required steps; the rest optional, by layer
                page.goto(url + "/connections")
                page.wait_for_selector("#setup:not([hidden]) #setupSteps li")
                required = page.eval_on_selector_all("#setupSteps li:not(.optional)", "els => els.map(e => e.dataset.step)")
                check("first-time setup: exactly two required steps — keys, first sentence", required == ["keys", "talk"], required)
                check("还差 2 步", "还差 2 步" in page.inner_text("#setupLeft"), page.inner_text("#setupLeft"))
                check("the nightly diary says optional", "（可选）" in page.inner_text(step("nightly")), page.inner_text(step("nightly")))
                groups = page.eval_on_selector_all("#setupSteps ol.steps", "els => els.map(e => [e.dataset.group, [...e.querySelectorAll('li')].map(l => l.dataset.step)])")
                check("Google under 工具; Claude Code / Codex and the projects under 任务", groups == [["core", ["keys", "talk", "nightly"]], ["tools", ["google"]], ["tasks", ["agents", "projects"]]], groups)
                st = page.inner_text("#setupSteps")
                check("the optional layers are labelled", "工具（可选）" in st and "任务（可选）" in st, st)
                check("no technical words in the checklist", all(w not in st for w in ["npm", "launchd", "安装", "终端", "API"]), st)
                check("nightly step jumps to 记忆", page.get_attribute(f'{step("nightly")} a.go', "href") == "#memory")

                # ---- the nightly switch: off at first (enabled in config, but no job)
                page.goto(url + "/connections#memory")
                page.wait_for_selector(nsw)
                card = lambda: page.inner_text('[data-memory="nightly"]')
                check("nightly: switch off while the job isn't there", page.get_attribute(nsw, "aria-checked") == "false" and page.get_attribute(nsw, "role") == "switch")
                check("nightly copy: what it is and what it costs; no state words; commands only in 详情", "每晚帮你写日记" in card() and "AI 额度" in card() and all(w not in card() for w in ["已关掉", "还没安装", "npm"]), card())
                n0 = len(calls())
                page.click(nsw)
                page.wait_for_selector(f'{nsw}[aria-checked="true"]', timeout=10000)
                check("nightly on: the page says so", "打开了" in card(), card())
                check("nightly on: the plist is written from the fixed template with TMPDIR", nightly_plist.exists() and "<key>TMPDIR</key>" in nightly_plist.read_text() and "--scheduled" in nightly_plist.read_text())
                new = [c for c in calls()[n0:] if c["args"][:1] != ["print"]]  # print = the health check's read-only status
                check("nightly on: plutil lint, then launchctl bootout + bootstrap with argv only", [c["cmd"] for c in new] == ["/usr/bin/plutil", "/bin/launchctl", "/bin/launchctl"] and new[2]["args"][0] == "bootstrap" and new[2]["args"][2] == str(nightly_plist), new)
                check("nightly on: config enabled", json.loads((data / "nightly/config.json").read_text()).get("enabled") is True)
                check("nightly on: 「今晚先别写」 with why you'd use it", "今晚先别写" in card() and "不想写进日记" in card(), card())
                page.click('[data-night="skip_tonight"]')
                page.wait_for_selector('[data-night="resume"]', timeout=5000)
                check("今晚先别写: paused for tonight, the switch stays on", page.get_attribute(nsw, "aria-checked") == "true" and json.loads((data / "nightly/config.json").read_text()).get("pausedUntil") == time.strftime("%Y-%m-%d"))
                page.click('[data-night="resume"]')
                page.wait_for_selector('[data-night="skip_tonight"]', timeout=5000)
                setup = page.request.get(url + "/api/setup").json()
                check("setup: the nightly step is done once on", [s for s in setup["steps"] if s["id"] == "nightly"][0]["done"] and setup["remaining"] == 2, setup["remaining"])

                n0 = len(calls())
                page.click(nsw)
                page.wait_for_selector(f'{nsw}[aria-checked="false"]', timeout=10000)
                check("nightly off: plist removed, launchctl bootout (argv), config off", not nightly_plist.exists() and [c["args"][0] for c in calls()[n0:] if c["args"][:1] != ["print"]] == ["bootout"] and json.loads((data / "nightly/config.json").read_text()).get("enabled") is False, calls()[n0:])
                check("nightly off: the page says what stays", "以前写的都还在" in card(), card())

                # ---- installed from the terminal (the real CLI, same fake launchd) → shown on
                r = cli("src/nightly.ts", "--install")
                check("terminal: nightly --install works on the fake launchd", r.returncode == 0 and nightly_plist.exists(), r.stderr[-300:])
                page.reload()
                page.wait_for_selector(nsw)
                # 47 review S1-1: --install also switches the config on (the page switched it off above) — no hand edit here
                check("terminal-installed: the page shows the switch on", page.get_attribute(nsw, "aria-checked") == "true", json.loads((data / "nightly/config.json").read_text()))
                r = cli("src/nightly.ts", "--status")
                check("terminal status agrees (installed and loaded)", "已安装，已加载" in r.stdout, r.stdout + r.stderr[-200:])
                r = cli("src/nightly.ts", "--uninstall")
                page.reload()
                page.wait_for_selector(nsw)
                check("terminal --uninstall → the page shows off, config off too", r.returncode == 0 and page.get_attribute(nsw, "aria-checked") == "false" and json.loads((data / "nightly/config.json").read_text()).get("enabled") is False)

                # ---- 47 review S2-5: /wiki says the same thing as the 设置 switch
                page.goto(url + "/wiki")
                page.wait_for_selector(".card.nightly")
                wc = page.inner_text(".card.nightly")
                check("/wiki off: 没有打开, a way to the switch, no 关掉 / 装之前会先问你", "没有打开" in page.inner_text(".nightly .nstate") and page.locator('.card.nightly a[href="/connections#memory"]').count() >= 1 and "装之前会先问你" not in wc and page.locator('[data-night="off"]').count() == 0, wc)
                check("/wiki: same copy as 设置 (每晚帮你写日记, 11 点, 烂笔头)", all(w in page.inner_text("#side") for w in ["每晚帮你写日记", "11 点", "烂笔头"]))  # 49: renamed
                page.goto(url + "/connections#memory")
                page.wait_for_selector(nsw)
                page.click(nsw)
                page.wait_for_selector(f'{nsw}[aria-checked="true"]', timeout=10000)
                # 47 review S2-3: just switched on, no run yet — 需要处理 has no nightly row
                page.wait_for_timeout(1500)
                page.reload()
                page.wait_for_selector("#healthBox .row, #healthBox p")
                page.wait_for_timeout(800)
                check("just switched on: 需要处理 doesn't say 'no run in two days'", page.locator('#healthBox .row[data-check="nightly"]').count() == 0 and "最近两天" not in page.inner_text("#healthBox"), page.inner_text("#healthBox"))
                check("just switched on: the card shows no trouble line", "没能按时写" not in card(), card())
                page.goto(url + "/wiki")
                page.wait_for_selector(".card.nightly")
                check("/wiki on: 开着 and 「今晚先别写」", "开着" in page.inner_text(".nightly .nstate") and page.locator('[data-night="skip_tonight"]').count() == 1, page.inner_text(".card.nightly"))
                r = cli("src/nightly.ts", "--uninstall")
                check("cleanup: terminal --uninstall", r.returncode == 0 and not nightly_plist.exists())

                # ---- the autostart switch (高级): files only, never launchctl on com.gohan.assistant
                asw = '[data-advanced="autostart"] button[data-switch="autostart"]'
                page.goto(url + "/connections#advanced")
                page.click("#advancedBody summary")
                page.wait_for_selector(asw)
                acard = lambda: page.inner_text('[data-advanced="autostart"]')
                check("autostart: off at first", page.get_attribute(asw, "aria-checked") == "false")
                n0 = len(calls())
                page.click(asw)
                page.wait_for_selector(f'{asw}[aria-checked="true"]', timeout=10000)
                check("autostart on: plist (TMPDIR) and the desktop icon written", auto_plist.exists() and "<key>TMPDIR</key>" in auto_plist.read_text() and opener.exists())
                check("autostart on: says it takes effect at the next login", "下次开机起自动打开" in acard(), acard())
                # 47 review S3-11: on, but the desktop icon was deleted → 「开」 again makes only the icon
                shutil.rmtree(opener)
                r = page.request.post(url + "/api/autostart", data={"on": True})
                check("autostart on again with the icon gone: the icon is back", r.ok and opener.exists() and auto_plist.exists())
                page.goto(url + "/connections#advanced")
                page.wait_for_selector("#advancedBody")
                page.evaluate("document.getElementById('advancedBody').open = true")  # (a jump to #advanced may already open it)
                page.wait_for_selector(asw)
                page.click(asw)
                page.wait_for_selector(f'{asw}[aria-checked="false"]', timeout=10000)
                check("autostart off: plist and icon removed", not auto_plist.exists() and not opener.exists())
                check("autostart off: 「这次照常用，下次开机不再自动打开」", "这次照常用，下次开机不再自动打开" in acard(), acard())
                # the health check may `launchctl print` the NIGHTLY job meanwhile (read-only); nothing may touch com.gohan.assistant
                launchctl = [c for c in calls()[n0:] if c["cmd"].endswith("launchctl") and any(AUTO in x for x in c["args"])]
                check("autostart on + icon again + off: launchctl never called", launchctl == [] and [c["cmd"] for c in calls()[n0:] if not c["cmd"].endswith("launchctl")] == ["/usr/bin/plutil", "/usr/bin/osacompile", "/usr/bin/osacompile"], calls()[n0:])
                check("the Gohan serving this page is still up", page.request.get(url + "/api/autostart").ok)

                # ---- the routes: body is {"on": bool} only; the guard stays in front
                for path in ["/api/nightly/schedule", "/api/autostart"]:
                    for body in [{"on": True, "plist": "<plist/>"}, {"on": "true"}, {"path": str(tmp)}, {"action": "install"}, {}]:
                        r = page.request.post(url + path, data=body)
                        check(f"{path} refuses {json.dumps(body)}", r.status == 400, r.status)
                check("nothing was installed by the refused bodies", not nightly_plist.exists() and not auto_plist.exists())
                before = (data / "nightly/config.json").read_text()
                r = page.request.post(url + "/api/nightly", data={"action": "off"})
                check("/api/nightly {action: off} is gone: 400, config unchanged", r.status == 400 and (data / "nightly/config.json").read_text() == before, (r.status, before))
                try:
                    req = urllib.request.Request(url + "/api/autostart", data=b'{"on":true}', method="POST", headers={"content-type": "application/json", "origin": url})
                    code = urllib.request.urlopen(req, timeout=5).status
                except urllib.error.HTTPError as e:
                    code = e.code
                check("no session cookie → 401 (the guard)", code == 401, code)
                check("…and still nothing installed", not auto_plist.exists())

                for w, h in [(390, 844)]:
                    page.set_viewport_size({"width": w, "height": h})
                    page.goto(url + "/connections#memory")
                    page.wait_for_selector(nsw)
                    over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                    check(f"{w}×{h}: no horizontal scroll", over <= 0, over)
                check("no script errors", not errors, "; ".join(errors))
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
