"""Gohan / WP1b-2 acceptance using synthetic data only; no model, accounts, mic or author records.
python3 tests/e2e/wp1b2_ui.py [output-directory]
Starts its own isolated server and removes all test data on exit. Screenshots are retained in output.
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
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/gohan-wp1b2-ui")
OUT.mkdir(parents=True, exist_ok=True)
HIT = """s => [...document.querySelectorAll(s)].filter(e => !e.disabled).every(e => {const r=e.getBoundingClientRect(); const x=Math.max(0,r.left)+Math.min(r.width,innerWidth-r.left)/2; const y=r.top+r.height/2; return r.width>0 && r.height>0 && y>=0 && y<innerHeight && e.contains(document.elementFromPoint(x,y));})"""
with tempfile.TemporaryDirectory(prefix="gohan-wp1b2-ui-", dir="/tmp") as tmp:
    data = Path(tmp) / "data"
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    # loadEnv deliberately treats empty values as unset; nonempty dummy keys prevent loading the author's .env keys.
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(Path(tmp) / "no-claude-projects"), "REPO_PATH": str(Path(tmp) / "no-input-repo"), "ANTHROPIC_API_KEY": "disabled-for-ui-test", "OPENAI_API_KEY": "disabled-for-ui-test", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT"]:
        env.pop(key, None)
    with (OUT / "server.log").open("w") as log:
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(100):
                if proc.poll() is not None:
                    raise RuntimeError("Server failed: " + (OUT / "server.log").read_text())
                try:
                    urllib.request.urlopen(url, timeout=1)
                    break
                except Exception:
                    time.sleep(.1)
            else:
                raise RuntimeError("Server did not start")
            with sync_playwright() as pw:
                browser = pw.chromium.launch(args=["--mute-audio"])
                for width, height, tag in [(1440, 900, "desktop"), (1280, 720, "laptop"), (390, 844, "phone")]:
                    context = browser.new_context(viewport={"width": width, "height": height})
                    context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(url) else route.abort())
                    p = context.new_page()
                    errors = []
                    p.on("pageerror", lambda error: errors.append(str(error)))
                    # docs/gohan/21 §5.5: what needs her is on the 设置 page's 需要处理 (it was in the dialog on /)
                    p.goto(url + "/connections#status")
                    p.wait_for_selector("#healthBox .okline, #healthBox .row")
                    p.wait_for_timeout(1800)
                    assert p.title() == "Gohan · 设置"
                    assert p.locator(".rail .brand").text_content() == "gohan."  # 49: the wordmark is in the shared left rail
                    assert not p.evaluate("document.documentElement.scrollWidth > innerWidth + 1")
                    p.screenshot(path=str(OUT / f"{tag}-settings.png"), full_page=True)
                    # Force the fixed-list repair view to discover a new corruption without a server restart.
                    (data / "web").mkdir(exist_ok=True)
                    budget = data / "web/budget.json"
                    budget.write_text("{broken")
                    p.reload()
                    row = p.locator('#healthBox .row[data-key="web:budget"]')
                    row.wait_for()
                    row.get_by_role("button", name="修复", exact=True).click()
                    assert "今天不再读取" in row.inner_text()
                    assert p.evaluate(HIT, "#healthBox button"), tag + " repair controls obscured"
                    p.screenshot(path=str(OUT / f"{tag}-repair.png"), full_page=True)
                    row.get_by_role("button", name="确认修复", exact=True).click()
                    p.wait_for_function("() => !document.querySelector('#healthBox .row[data-key=\"web:budget\"]')")
                    assert json.loads(budget.read_text())["reads"] == 60
                    assert list((data / "web").glob("budget.json.corrupt-*"))
                    assert not Path(str(budget) + ".broken").exists()
                    # Manual account recovery never launches OAuth or bypasses account identity checks.
                    (data / "google").mkdir(exist_ok=True)
                    account = data / "google/account.json"
                    account.write_text('{"email":3}')
                    p.reload()
                    manual = p.locator('#healthBox .row[data-key="google:account"]')
                    manual.wait_for()
                    assert manual.get_by_role("button", name="修复", exact=True).count() == 0
                    assert context.request.post(url + "/api/google/relink", data={}).status == 409
                    account.write_text('{"email":"me@example.com"}')
                    manual.get_by_role("button", name="已恢复，重新检查").click()
                    p.wait_for_function("() => !document.querySelector('#healthBox .row[data-key=\"google:account\"]')")
                    # Doctor uses the running guarded server on this data copy.
                    doc = subprocess.run(["node", "--import", "tsx", "src/doctor.ts"], cwd=ROOT, env=env, capture_output=True, text=True, timeout=20)
                    assert "Gohan · 本地健康检查" in doc.stdout, doc.stderr
                    assert doc.returncode in (0, 1)  # cached state may still contain the just-repaired store
                    p.goto(url + "/wiki")
                    assert p.title() == "Gohan · 烂笔头"  # 49: /wiki → /ink, renamed
                    assert p.locator(".rail .brand").text_content() == "gohan."  # 49: the wordmark is in the shared left rail
                    p.wait_for_selector(".nightly")
                    assert "已关掉" in p.locator(".nightly").inner_text()
                    p.screenshot(path=str(OUT / f"{tag}-wiki.png"), full_page=True)
                    assert not errors, errors
                    context.close()
                    print(f"PASS {tag} {width}×{height}: Gohan, repair, account guard, doctor, wiki")
                browser.close()
            # The previous repair UI journey must still work with the cached-health hint.
            legacy = subprocess.run([sys.executable, "tests/e2e/wp1b_ui.py", str(data), str(OUT / "wp1b1-regression")], cwd=ROOT, env={**env, "GOHAN_TEST_URL": url}, capture_output=True, text=True, timeout=120)
            (OUT / "wp1b1-regression.log").write_text(legacy.stdout + legacy.stderr)
            assert legacy.returncode == 0, legacy.stdout + legacy.stderr
            print("PASS previous WP1b-1 repair UI journey at all three sizes")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill(); proc.wait()
print("PASS: synthetic data cleaned up; screenshots:", OUT)
