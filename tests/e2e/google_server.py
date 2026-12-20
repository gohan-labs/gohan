"""The /api/google/* routes end to end against a FAKE Google (docs/gohan/21 §18.2): isolated server on a data copy with
SP_FAKE_GOOGLE — a memory store instead of the Keychain, no network, no browser tab; the fake "consent page" answers at
once with what was asked, what this app already holds (include_granted_scopes) and the fixture's extra scopes (an old
grant Google still remembers). The grant Gohan kept is mirrored to <data>/google/fake-keychain.json and read from there.
No model, no sound.
python3 tests/e2e/google_server.py
What it proves: the route plans, claims and releases the one Google slot, keeps only the allowed scopes and tells her what
was dropped. What it doesn't: real Google's answer (whether it really folds in old grants), the Keychain, the browser tab.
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

A = "https://www.googleapis.com/auth/"
CAL, DREAD, DFILE = A + "calendar.events.owned", A + "drive.readonly", A + "drive.file"

fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

with tempfile.TemporaryDirectory(prefix="gohan-gserver-", dir="/tmp") as tmp:
    data = Path(tmp) / "data"
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    # she has 云端硬盘 with 导出到 Google 文档 left unticked; Google still remembers drive.file and two scopes an older
    # Gohan used, and hands them back with the next authorization
    fixture = Path(tmp) / "fake-google.json"
    fixture.write_text(json.dumps({"grant": {"scope": f"openid email {DREAD}"}, "extra": [DFILE, A + "gmail.modify", A + "calendar"], "holdMs": 1500}))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(Path(tmp) / "none"), "REPO_PATH": str(Path(tmp) / "none-repo"),
           "ANTHROPIC_API_KEY": "disabled-for-ui-test", "OPENAI_API_KEY": "disabled-for-ui-test", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0",
           "SP_FAKE_GOOGLE": str(fixture)}
    for key in ["SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "AZURE_SPEECH_KEY", "TTS_PROVIDER"]:
        env.pop(key, None)
    log_path = Path(tmp) / "server.log"
    kept = lambda: json.loads((data / "google/fake-keychain.json").read_text())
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
                page.goto(url + "/connections")
                post = lambda path, raw: page.evaluate("([p, b]) => fetch(p, {method:'POST', headers:{'content-type':'application/json'}, body: b}).then(async r => [r.status, await r.json().catch(() => null)])", [path, raw])
                status = lambda: page.evaluate("fetch('/api/google/status').then(r => r.json())")
                def settle():
                    for _ in range(100):
                        s = status()
                        if not s["linking"]:
                            return s
                        time.sleep(.1)
                    raise RuntimeError("the Google flow never finished")

                s = status()
                check("the fake starts with 云端硬盘 only", s["linked"] and s["items"] == ["drive"] and s["canLink"], s)
                check("status names the permission of 云端硬盘 she didn't grant", s.get("partial") == {"drive": ["导出到 Google 文档"]}, s.get("partial"))

                # S2-1 wiring: a body that isn't a JSON object is refused AND gives the slot back
                for raw in ["null", "5", '"x"', "[]"]:
                    code, body = post("/api/google/add", raw)
                    check(f"body {raw}: refused with 400", code == 400, (code, body))
                check("…and the slot was given back (not linking)", status()["linking"] is False)

                # S2-2 wiring: two requests at once — the second is turned away while the first holds the slot
                both = page.evaluate("""() => Promise.all([0, 1].map(() => fetch('/api/google/add', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({items:['calendar']})}).then(r => r.json())))""")
                check("two adds at once: exactly one starts", sorted(json.dumps(b, sort_keys=True) for b in both) == sorted([json.dumps({"started": True}), json.dumps({"linking": True, "started": False}, sort_keys=True)]), both)
                s = settle()

                # review S2 (21 §18.2): only the allowed scopes are kept; what Google added beyond them is said
                k = kept()
                scope = k["grant"]["scope"].split(" ")
                check("Google was asked only for the new item (日历), with include_granted_scopes", CAL in k["asked"][-1] and DREAD not in k["asked"][-1] and k["included"][-1] is True, k["asked"])
                check("kept: 日历 and the drive.readonly she had", CAL in scope and DREAD in scope, scope)
                check("NOT kept: drive.file she had left unticked, and the scopes an older Gohan used", DFILE not in scope and A + "gmail.modify" not in scope and A + "calendar" not in scope, scope)
                check("status: 日历 and 云端硬盘", s["items"] == ["calendar", "drive"] and not s["linkError"], s)
                note = s.get("note") or ""
                check("the card is told what Google gave beyond what she chose, and that Gohan won't use it", "导出到 Google 文档" in note and "gmail.modify" in note and "不会用" in note and "第三方访问" in note, note)

                # relink renews exactly what she has, on a fresh consent page (no include_granted_scopes)
                code, body = post("/api/google/relink", "{}")
                check("relink starts", code == 200 and body == {"started": True}, (code, body))
                s = settle()
                k = kept()
                check("relink asks for what she has and nothing else", CAL in k["asked"][-1] and DREAD in k["asked"][-1] and DFILE not in k["asked"][-1] and A + "gmail.readonly" not in k["asked"][-1] and k["included"][-1] is False, k["asked"][-1])
                check("relink: still only 日历 and 云端硬盘", s["items"] == ["calendar", "drive"], s)
                # 21 §18.4 (review of 828706a, S1): Google still remembers drive.file and hands it back — it is not kept
                rscope = k["grant"]["scope"].split(" ")
                check("relink: drive.file she never ticked is NOT stored, even though Google handed it back", DFILE not in rscope and CAL in rscope and DREAD in rscope, rscope)
                browser.close()
            check("no token in the server log", "1//fake" not in log_path.read_text())
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
