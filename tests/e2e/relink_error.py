"""Why a Google relink failed reaches the page. Synthetic data; no Google, no model, no sound.
python3 tests/e2e/relink_error.py
Runs an isolated server with nothing connected. Since docs/gohan/21 §18.1 S1 the server refuses a relink with nothing on
record (it used to ask Google for every item), so this checks that 去连接 then goes to the Google card and that a refusal
reaches the page with its reason. A relink that STARTS and then fails needs a real grant and is not covered here.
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

with tempfile.TemporaryDirectory(prefix="gohan-relink-", dir="/tmp") as tmp:
    data = Path(tmp) / "data"
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(Path(tmp) / "none"), "REPO_PATH": str(Path(tmp) / "none-repo"),
           "ANTHROPIC_API_KEY": "disabled-for-ui-test", "OPENAI_API_KEY": "disabled-for-ui-test", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT"]:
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
                # docs/gohan/21 §18.1 S1: with nothing really connected, a relink would ask for items she never chose — so
                # 去连接 now sends her to the Google card, and the server refuses such a relink with its reason
                faked = {"n": 0}
                def first_status(route):
                    faked["n"] += 1
                    if faked["n"] == 1:
                        route.fulfill(status=200, content_type="application/json", body='{"linked":true,"linking":false,"ageDays":7,"expiresInDays":0,"items":["calendar"]}')
                    else:
                        route.continue_()
                page.route("**/api/google/status", first_status)
                page.goto(url)
                button = page.locator("#hint button", has_text="去连接")
                button.wait_for(timeout=10000)
                check("expired grant offers 去连接", "已过期" in page.inner_text("#hint"), page.inner_text("#hint"))
                button.click()
                try:
                    page.wait_for_url("**/connections#google", timeout=10000)
                except Exception:
                    pass
                check("nothing really connected: 去连接 opens the Google card in 设置", page.url.endswith("/connections#google"), page.url)
                r = page.request.post(url + "/api/google/relink", data={})
                refusal = r.json().get("error", "")
                # a data copy refuses before anything else (21 §18.1 S2); the "nothing on record" rule (S1) is pinned in
                # tests/googlePlan.test.ts — either way no Google flow starts
                check("the server refuses that relink, and says why", r.status == 409 and bool(refusal), (r.status, r.text()))
                page.unroute("**/api/google/status")
                # a refusal reaches the page: the status says calendar is held, the server (nothing really there) refuses
                page.route("**/api/google/status", lambda route: route.fulfill(status=200, content_type="application/json", body='{"linked":true,"linking":false,"ageDays":7,"expiresInDays":0,"items":["calendar"]}'))
                page.goto(url)
                button = page.locator("#hint button", has_text="去连接")
                button.wait_for(timeout=10000)
                button.click()
                page.locator("#hint details").wait_for(timeout=20000)
                text = page.inner_text("#hint")
                check("failure says so and offers another try", "没有连接上" in text and page.locator("#hint button", has_text="去连接").count() == 1, text)
                page.locator("#hint details summary").click()
                page.wait_for_function("(t) => document.querySelector('#hint details').innerText.includes(t)", arg=refusal[:8], timeout=5000)
                reason = page.inner_text("#hint details")
                check("the server's reason is on the page", refusal in reason, reason)
                page.unroute("**/api/google/status")
                # 21 §18.2 review S3: connected with NO item granted (and no service named) — nothing to renew, so 去连接
                # goes to the Google card and sends no relink at all
                page.route("**/api/google/status", lambda route: route.fulfill(status=200, content_type="application/json", body='{"linked":true,"linking":false,"ageDays":7,"expiresInDays":0,"items":[]}'))
                relinks = []
                page.on("request", lambda rq: relinks.append(rq.url) if rq.url.endswith("/api/google/relink") else None)
                page.goto(url)
                button = page.locator("#hint button", has_text="去连接")
                button.wait_for(timeout=10000)
                button.click()
                try:
                    page.wait_for_url("**/connections#google", timeout=10000)
                except Exception:
                    pass
                check("connected with nothing granted: 去连接 opens the Google card, no relink sent", page.url.endswith("/connections#google") and not relinks, (page.url, relinks))
                browser.close()
        finally:
            proc.terminate()
            proc.wait(10)
print("FAILED" if fails else "ALL PASS")
sys.exit(1 if fails else 0)
