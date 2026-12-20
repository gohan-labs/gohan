"""The whole 设置 page and the home page at 1440×900, 1280×720 and 390×844 (docs/gohan/21 §10 wrap-up): isolated server on
a data copy, temp HOME, no keys at first, one synthetic project, fake providers, agents off, no Google, muted.
python3 tests/e2e/settings_widths_ui.py <screenshot-dir>
Two situations: a first run (keys missing, projects undecided — the checklist shows) and an everyday one (keys
connected, projects put off, the Chrome extension prepared; Google shown as connected through a faked status). At each
width: every section is there, nothing scrolls sideways, the section list is visible, nothing overlaps the controls on
the home page. Full-page screenshots go to <screenshot-dir> for the design review. What it doesn't prove: real
accounts, a real Chrome extension, screen readers.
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

OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
GOOD = "good-key-1234567890-wxyz"
SIZES = [(1440, 900), (1280, 720), (390, 844)]
SECTIONS = ["status", "keys", "agents", "projects", "services", "google", "notion", "clip", "memory", "advanced"]
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

with tempfile.TemporaryDirectory(prefix="gohan-widths-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data, cc = tmp / "home", tmp / "data", tmp / "cc"
    app = home / "code" / "app"
    (app / ".git").mkdir(parents=True)
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":true}')
    # 47 §1.1: the nightly step needs its job — the test-only fake launchd (launchdHost.ts) with the plist already there
    fake_launchd = tmp / "launchd"
    (fake_launchd / "LaunchAgents").mkdir(parents=True)
    (fake_launchd / "LaunchAgents/com.speakingpractice.nightly.plist").write_text("<plist/>")
    (fake_launchd / "loaded.json").write_text('["com.speakingpractice.nightly"]')  # …and loaded (on = plist there AND loaded)
    d = cc / ("-" + str(app).strip("/").replace("/", "-").replace(".", "-"))
    d.mkdir(parents=True)
    (d / "s1.jsonl").write_text(json.dumps({"type": "user", "cwd": str(app), "timestamp": "2026-11-09T09:00:00Z", "message": {"content": "hi"}}, separators=(",", ":")) + "\n")  # Claude Code's compact form
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(cc),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "SP_FIRST_RUN": "1", "GOHAN_FAKE_LAUNCHD": str(fake_launchd)}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_FAKE_GOOGLE", "JARVIS_DOCS_ROOT"]:
        env.pop(key, None)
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
                page = browser.new_page(viewport={"width": 1440, "height": 900})
                page.add_init_script(SILENCE_JS)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))

                def sweep(situation, home_too):
                    for w, h in SIZES:
                        page.set_viewport_size({"width": w, "height": h})
                        page.goto(url + "/connections")
                        page.wait_for_selector("#clip .head")
                        page.wait_for_timeout(800)
                        missing = [s for s in SECTIONS if page.locator(f"#{s}").count() != 1]
                        check(f"{situation} {w}×{h}: every section is there", not missing, missing)
                        over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                        check(f"{situation} {w}×{h}: nothing scrolls sideways", over <= 0, over)
                        check(f"{situation} {w}×{h}: the section list is visible", page.is_visible("nav.toc"))
                        if w <= 860:  # 21 §23.3 S2-4: on a phone each switch is a finger's height
                            hs = page.eval_on_selector_all("#projects label.opt", "els => els.filter(e => e.offsetParent).map(e => Math.round(e.getBoundingClientRect().height))")
                            check(f"{situation} {w}×{h}: project switches at least 44px tall", bool(hs) and min(hs) >= 44, hs)
                        page.screenshot(path=str(OUT / f"settings-{situation}-{w}.png"), full_page=True)
                        if home_too:
                            page.goto(url + "/")
                            page.wait_for_selector("#typeInput")
                            page.wait_for_timeout(2500)
                            over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                            check(f"{situation} {w}×{h}: home doesn't scroll sideways", over <= 0, over)
                            clash = page.evaluate("""() => { const c = document.getElementById('controls').getBoundingClientRect(), h = document.getElementById('hint'); if (!h.textContent.trim()) return false; const r = h.getBoundingClientRect(); return r.bottom > c.top + 1; }""")
                            check(f"{situation} {w}×{h}: home: the hint row doesn't overlap the controls", not clash)
                            page.screenshot(path=str(OUT / f"home-{situation}-{w}.png"))

                # a first run: keys missing → / goes to 设置; the checklist is there
                page.goto(url + "/connections")
                page.wait_for_selector("#setup:not([hidden])")
                sweep("first-run", False)
                # everyday: keys connected, projects put off, the extension prepared, Google shown as connected
                for pid in ["anthropic", "openai"]:
                    page.request.post(url + "/api/connections/connect", data={"id": pid, "key": GOOD})
                page.request.post(url + "/api/setup", data={"later": True})
                (data / "assistant").mkdir(parents=True, exist_ok=True); (data / "assistant" / (time.strftime("%Y-%m-%d", time.gmtime()) + ".jsonl")).write_text('{"role":"user","text":"今天有点累"}\n')  # 47 §1.1: the first sentence on record
                page.request.post(url + "/api/clips/install", data={})
                page.route("**/api/google/status", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"linked": True, "email": "her@example.com", "items": ["calendar", "drive"], "ageDays": 2, "expiresInDays": 5, "linking": False, "linkError": None, "client": True, "canLink": True, "needs": None, "note": None, "partial": {"drive": ["导出到 Google 文档"]}})))
                page.goto(url + "/connections")
                page.wait_for_selector("#clip .head")
                check("everyday: the checklist is gone", page.is_hidden("#setup"))
                sweep("everyday", True)
                check("no script errors", not errors, "; ".join(errors))
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
