"""Two decisions from the design review (docs/gohan/21 §23.3, gohan-bc 11-11): isolated server on a data copy, temp HOME,
fake providers with keys connected, no Claude Code projects of hers (only Gohan's own code is listed), agents off, no
Google, no model, muted.
python3 tests/e2e/settings_nav_ui.py
S2-1: with only Gohan's own code listed there is nothing for her to confirm — the project section says so and the
checklist doesn't count it. S2-2: while an undo is counting down on the home page (or a conversation runs), 「设置」 opens
in a new tab and the undo stays; at rest it opens in the same tab. Not covered: a real conversation with a microphone.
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

GOOD = "good-key-1234567890-wxyz"
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

CARD = {"id": "c1", "hash": "h1", "action": "about_remember", "tier": "R1", "tainted": False, "expiresAt": 0,
        "preview": {"title": "记住一件事", "fields": [{"label": "内容", "value": "虚构的内容"}]}}

with tempfile.TemporaryDirectory(prefix="gohan-setnav-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data = tmp / "home", tmp / "data"
    home.mkdir()
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":true}')
    # 47 §1.1: the nightly step needs its job — the test-only fake launchd (launchdHost.ts) with the plist already there
    fake_launchd = tmp / "launchd"
    (fake_launchd / "LaunchAgents").mkdir(parents=True)
    (fake_launchd / "LaunchAgents/com.speakingpractice.nightly.plist").write_text("<plist/>")
    (fake_launchd / "loaded.json").write_text('["com.speakingpractice.nightly"]')  # …and loaded (on = plist there AND loaded)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "GOHAN_FAKE_LAUNCHD": str(fake_launchd)}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_FAKE_GOOGLE", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN"]:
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
                ctx = browser.new_context(viewport={"width": 1440, "height": 900})
                ctx.add_init_script(SILENCE_JS)
                page = ctx.new_page()
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                page.goto(url + "/connections")
                for pid in ["anthropic", "openai"]:
                    page.request.post(url + "/api/connections/connect", data={"id": pid, "key": GOOD})

                # S2-1: only Gohan's own code → nothing of hers to confirm
                (data / "assistant").mkdir(parents=True, exist_ok=True); (data / "assistant" / (time.strftime("%Y-%m-%d", time.gmtime()) + ".jsonl")).write_text('{"role":"user","text":"今天有点累"}\n')  # 47 §1.1: the first sentence on record
                src = page.request.get(url + "/api/sources").json()
                kinds = [(s.get("own"), s.get("forbidden")) for s in src["sources"]]
                if not src["sources"] or any(not o and not f for o, f in kinds):
                    raise SystemExit(f"this copy must list only Gohan's own code / forbidden folders — it proves nothing otherwise: {kinds}")
                st = page.request.get(url + "/api/setup").json()
                proj = [s for s in st["steps"] if s["id"] == "projects"][0]
                check("S2-1: only Gohan's own code listed — the projects step is done, setup complete", proj["done"] and st["complete"], st)
                page.reload()
                page.wait_for_selector("#projects .plist, #projects p")
                pt = page.inner_text("#projects")
                check("S2-1: the project section says none of hers were found, and says Gohan's own is listed apart", "还没有找到你的项目" in pt and "Gohan 自己的程序" in pt and "找到了 0 个" not in pt, pt[:200])

                # S2-2: at rest, 「设置」 opens in the same tab
                page.goto(url + "/?debug")
                page.wait_for_selector("#typeInput")
                page.click("#railSettings")
                try:
                    page.wait_for_url("**/connections", timeout=10000)
                except Exception:
                    pass
                check("S2-2: at rest, 「设置」 opens the 设置 page in the same tab", page.url.split("#")[0].endswith("/connections") and len(ctx.pages) == 1, (page.url, len(ctx.pages)))

                # S2-2: with an undo counting down, a new tab — and the undo bar is still there
                def actions(route):
                    kind = route.request.url.split("?")[0].rsplit("/", 1)[-1]
                    body = {"ok": True, "executionId": "x1"} if kind == "confirm" else {"pending": [], "held": []} if kind == "pending" else {"ok": True}
                    route.fulfill(status=200, content_type="application/json", body=json.dumps(body))
                page.route("**/api/actions/*", actions)
                page.goto(url + "/?debug")
                page.wait_for_selector("#typeInput")
                page.wait_for_timeout(600)
                page.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [CARD]})
                page.wait_for_selector("#cards .card[data-id=c1] .acts button")
                page.locator("#cards .card[data-id=c1] .acts button").first.click()
                page.wait_for_selector("#undoBar:not([hidden]) #undoBtn", timeout=5000)
                newp = None
                try:
                    with ctx.expect_page(timeout=10000) as opened:
                        page.click("#railSettings")
                    newp = opened.value
                    newp.wait_for_load_state()
                except Exception:
                    page.wait_for_timeout(500)
                # 49: the rail's 设置 link may carry a section (#status, #setup, #google…) when a notice is up — the page is what counts
                check("S2-2: with an undo counting down, 「设置」 opens in a new tab", newp is not None and newp.url.split("#")[0].endswith("/connections"), newp.url if newp else page.url)
                check("S2-2: …and the home page stays where it was", "/connections" not in page.url, page.url)
                check("S2-2: the undo bar is still on screen", page.is_visible("#undoBar #undoBtn"))
                check("no script errors", not errors, "; ".join(errors))
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
