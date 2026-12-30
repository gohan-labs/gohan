"""The first-time setup checklist on 设置 (docs/gohan/21 §5.1, §21): isolated server, a fresh data copy with no keys, one
synthetic project, agents off (a data copy doesn't use them), fake providers (a key containing "good-key" is accepted), no
Google, no model, muted.
python3 tests/e2e/setup_checklist_ui.py
What it proves: the steps' state comes from the server, each step jumps to its own section (focus + highlight), the
controls stay in their sections (one key form, not two), 以后再说 stores no grant, 需要处理 doesn't repeat the checklist,
the home line counts the steps left, and the checklist goes away once setup is finished. Not covered: agents that are
missing or logged out (pinned in tests/setupSteps.test.ts), a real Keychain.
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

with tempfile.TemporaryDirectory(prefix="gohan-setup-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data, cc = tmp / "home", tmp / "data", tmp / "cc"
    app = home / "code" / "app"
    (app / ".git").mkdir(parents=True)
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":true}')
    # 47 §3: the test-only fake launchd (launchdHost.ts) — the nightly job counts as set up (its plist is there, as if the
    # terminal had installed it); no real launchctl, nothing under ~/Library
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
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0",
           "SP_FIRST_RUN": "1", "GOHAN_FAKE_LAUNCHD": str(fake_launchd)}  # this copy stands in for a first run: the home page's 「还差 N 步」 and its redirect to 设置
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
                step = lambda sid: f'#setupSteps li[data-step="{sid}"]'

                page.goto(url + "/connections")
                page.wait_for_selector("#setup:not([hidden]) #setupSteps li")
                check("a fresh install: the checklist and its TOC entry are shown", page.is_visible("#setup") and page.is_visible("#tocSetup"))
                order = page.eval_on_selector_all("#setupSteps li", "els => els.map(e => e.dataset.step)")
                # 47 §1.1, 70 A10: the two required steps, the optional nightly diary and mood choice (30 U8), then 工具 and 任务 (all optional)
                check("the required two, then the diary and mood, then the optional layers", order == ["keys", "talk", "nightly", "memory", "google", "agents", "projects"], str(order))
                check("还差 2 步 (keys, the first sentence; the rest optional)", "还差 2 步" in page.inner_text("#setupLeft"), page.inner_text("#setupLeft"))
                kt = page.inner_text(step("keys"))
                check("step 1 names the missing keys and that a subscription doesn't replace them", "Anthropic" in kt and "OpenAI" in kt and "会员不能代替" in kt, kt)
                check("step 2 done and folded; it points to the subscription tick in #agents", "done" in page.get_attribute(step("agents"), "class") and page.locator(f'{step("agents")} a[href="#agents"]').count() == 1 and "勾选同意" in page.inner_text(step("agents")))
                check("step 3 says optional", "可选" in page.inner_text(step("google")))
                col = lambda sid: page.eval_on_selector(f"{step(sid)} b", "e => getComputedStyle(e).color")
                check("ice only for what she must do: step 3's title isn't the colour of an open required step (21 §23.3 S2-3)", col("google") != col("keys"), (col("google"), col("keys")))
                check("step 4 offers 以后再说", page.locator(f"{step('projects')} button.later").count() == 1)
                check("the controls stay in their sections: one key form per provider, none in the checklist",
                      page.locator("#setup input").count() == 0 and page.locator('[data-provider="anthropic"] input[type=password]').count() == 1)

                # 5.8: a step's button moves focus to its section and lights it; keyboard reaches it
                page.click(f'{step("keys")} a.go')
                page.wait_for_timeout(200)
                check("「去连接」 moves focus to the keys section and highlights it", page.evaluate("document.activeElement && document.activeElement.id") == "keys" and page.eval_on_selector("#keys", "e => e.classList.contains('flash')"))
                page.focus(f'{step("projects")} a.go')
                page.keyboard.press("Enter")
                page.wait_for_timeout(200)
                check("the jump works from the keyboard too (Enter on 「去选」)", page.evaluate("document.activeElement && document.activeElement.id") == "projects")

                # 需要处理 doesn't repeat a required step that isn't done: a problem whose fix is in #keys is listed only in the checklist
                health = {"ok": False, "checking": False, "checks": [
                    {"id": "fake-proj", "ok": False, "level": "warning", "line": "示例：密钥还没连", "action": {"label": "去连接", "href": "/connections#keys"}},
                    {"id": "fake-other", "ok": False, "level": "warning", "line": "示例：别的问题", "action": {"label": "查看", "href": "/connections#memory"}}]}
                page.route("**/api/health", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(health)))
                page.reload()
                page.wait_for_selector("#healthBox .row[data-check]")
                page.wait_for_timeout(300)
                checks = page.eval_on_selector_all("#healthBox .row[data-check]", "els => els.map(e => e.dataset.check)")
                check("需要处理: the problem the checklist covers isn't listed again; the other one is", checks == ["fake-other"], checks)
                health["checks"] = health["checks"][:1]
                page.reload()
                page.wait_for_selector("#setup:not([hidden])")
                page.wait_for_timeout(800)
                check("needing nothing else: 需要处理 says it will list problems once setup is done", "设置完成后，这里会显示需要你处理的问题" in page.inner_text("#healthBox"), page.inner_text("#healthBox"))
                page.unroute("**/api/health")

                # keys connected in their own section → step 1 done, the count drops without a reload
                page.goto(url + "/connections")
                page.wait_for_selector("#setup:not([hidden])")
                for pid in ["anthropic", "openai"]:
                    page.fill(f'[data-provider="{pid}"] input[type=password]', GOOD)
                    page.click(f'[data-provider="{pid}"] button[type=submit]')
                    page.wait_for_selector(f'[data-provider="{pid}"].on')
                page.wait_for_function("() => document.querySelector('#setupLeft').innerText.includes('还差 1 步')", timeout=5000)
                check("both keys: step 1 done, 还差 1 步", "done" in page.get_attribute(step("keys"), "class"))

                # the home line (no redirect now that the keys are there) counts the steps left and goes to the checklist;
                # the hint row is placed above it, not under it
                # 49 §5 ②: it is the shared rail's 设置 dot now (every page), not a line on the 对话 page
                page.goto(url + "/")
                page.wait_for_function("() => (document.getElementById('setDotText')?.textContent || '').includes('还差')", timeout=15000)
                check("home: 还差 1 步设置完成 first → the rail's 设置 dot → /connections#setup", "项需要处理：还差 1 步设置完成" in page.text_content("#setDotText") and page.get_attribute("#railSettings", "href") == "/connections#setup" and page.is_visible("#setDot"), page.text_content("#setDotText"))
                check("home: …and no longer on the 对话 page's setup line", page.is_hidden("#setupWarn"))
                # order (21 §21): unfinished setup goes ahead of a health problem on the shared line
                page.route("**/api/health", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": False, "checking": False, "checks": [{"id": "fake-health", "ok": False, "level": "warning", "line": "示例：记录文件读不了", "action": {"label": "去修复", "href": "/connections#status"}}]})))
                page.goto(url + "/")
                try:
                    page.wait_for_selector("#railSettings[data-notices='2']", timeout=15000)
                except Exception:
                    pass
                wt = page.text_content("#setDotText") or ""
                check("home: unfinished setup first, the health problem counted after it (rail dot)", wt.startswith("有 2 项需要处理：还差 1 步设置完成") and page.text_content("#setCount") == "2", wt)
                page.unroute("**/api/health")
                # with a hint button too (an expired Google grant, faked): the hint is above the setup line, its button on top
                page.route("**/api/google/status", lambda r: r.fulfill(status=200, content_type="application/json", body='{"linked":true,"linking":false,"ageDays":7,"expiresInDays":0,"items":["calendar"]}'))
                page.goto(url + "/")
                page.locator("#hint button", has_text="去连接").wait_for(timeout=10000)
                page.wait_for_timeout(300)
                on_top = page.evaluate("""() => { const b = [...document.querySelectorAll('#hint button')].find(x => x.textContent.includes('去连接')); const r = b.getBoundingClientRect(); const e = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!e && (e === b || b.contains(e)); }""")
                check("the hint's 「去连接」 is not under the setup line (it can be clicked)", on_top)
                page.unroute("**/api/google/status")
                page.goto(url + "/connections")
                page.wait_for_selector("#setup:not([hidden])")

                # 以后再说: no grant, the projects stay undecided — and (47 §1.1) it no longer finishes setup: the projects are optional
                page.click(f"{step('projects')} button.later")
                page.wait_for_selector(f'{step("projects")}.later', timeout=5000)
                check("以后再说: the checklist stays (the first sentence is still to do)", page.is_visible("#setup") and "还差 1 步" in page.inner_text("#setupLeft"), page.inner_text("#setupLeft"))
                rec = json.loads((data / "setup.json").read_text())
                check("以后再说 is stored as a time, nothing else", list(rec) == ["projectsLater"], rec)
                src = page.request.get(url + "/api/sources").json()
                check("…and the projects stay undecided (no 授权方式, no grant)", src.get("policy") is None and all(s["decision"] == "undecided" for s in src["sources"]) and len(src["sources"]) >= 1, src.get("policy"))
                bad = page.request.post(url + "/api/setup", data={"later": True, "policy": "all"})
                check("POST /api/setup accepts {later} only", bad.status == 400, bad.status)
                # the first sentence on record (a user turn, as Assistant.log writes it) → setup is finished
                talk_log = data / "assistant" / (time.strftime("%Y-%m-%d", time.gmtime()) + ".jsonl")
                talk_log.parent.mkdir(parents=True, exist_ok=True)
                talk_log.write_text(json.dumps({"at": "x", "conversationId": "c1", "role": "user", "text": "今天有点累"}, ensure_ascii=False) + "\n")
                page.reload()
                try:
                    page.wait_for_selector("#setup", state="hidden", timeout=5000)
                except Exception:
                    pass  # the check below says what went wrong
                check("first sentence said: the checklist and its TOC entry go away", not page.is_visible("#setup") and not page.is_visible("#tocSetup"))
                st = page.request.get(url + "/api/setup").json()
                check("the server says: complete, the projects put off", st["complete"] and [s for s in st["steps"] if s["id"] == "projects"][0].get("later") is True, st)
                page.goto(url + "/")
                # the rail's notices have loaded (independent review of 8018ea6, 4) — an absent 「还差」 means something only then
                page.wait_for_selector("#railSettings[data-notices]", state="attached", timeout=15000)
                page.wait_for_timeout(500)
                check("home: no 还差 N 步 any more", "还差" not in (page.text_content("#setDotText") or "") and "还差" not in (page.inner_text("#setupWarnText") if page.is_visible("#setupWarn") else ""))

                talk_log.unlink()  # unfinished again, so the checklist is drawn for the width checks
                for w, h in [(1280, 720), (390, 844)]:
                    page.set_viewport_size({"width": w, "height": h})
                    page.request.post(url + "/api/setup", data={"later": False})
                    page.goto(url + "/connections")
                    page.wait_for_selector("#setup:not([hidden]) #setupSteps li")
                    over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                    check(f"{w}×{h}: no horizontal scroll with the checklist shown", over <= 0, over)
                check("no script errors", not errors, "; ".join(errors))
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
