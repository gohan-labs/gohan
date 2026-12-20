"""Four-layer shell, step 1 (docs/gohan/49): the shared left rail, the new addresses, what moved where, and 只说 / 看文字.
  python3 tests/e2e/four_layer_shell_ui.py [screenshot dir]
Isolated server: temporary HOME and SP_DATA_DIR, a free port (never 4321), GOHAN_FAKE_LAUNCHD, no keys, agents / Google /
mail off. Made-up data only (one made-up conversation log for today). Muted Chromium with SILENCE_JS + SILENT (24 §2); no
conversation is started, no model, speech or paid call is made. Tasks, relays and clips are fed to the pages through
mocked routes (the server's agents are off in a test copy).
PROVES: every product page carries the rail with the current layer lit and the collapse survives a reload (and an
unreadable localStorage leaves it open); /wiki redirects to /ink keeping the #part; the terminal, task views, Chrome
clip cards and the 文档 tab are in their new homes and gone from the old ones, while the cards that need the author
stay on 对话; 看文字 shows today's made-up log (a reply that used a one-time project grant is replaced by one line) and the
choice survives a reload; ?clip= only acts on a clip-id-shaped value; the rail's dots (对话 state from another tab, 设置
notices) work; no sideways scroll at 1280 and 900; the 对话 progress line counts 等你看 by the 任务 page's rule (a
failed or interrupted task, a failed relay, a change waiting to be merged — docs/gohan/56).
DOES NOT PROVE: a real microphone or a real conversation across the view switch, real Claude Code / Codex tasks, a real
Chrome extension, or anything about the author's real data and accounts.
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
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/e2e"))
from sim_audio import SILENCE_JS  # noqa: E402
from wp1c_voice_chain_silence import SILENT  # noqa: E402

OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else None
if OUT: OUT.mkdir(parents=True, exist_ok=True)
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"), flush=True)
    fails += 0 if ok else 1

ONCE_LINE = "这条回复用了只允许读一次的项目内容，不再显示"
CLIP = {"id": "c_0123456789abcdef", "action": "read", "title": "一篇虚构的文章", "host": "example.org", "private": False, "at": 1, "chars": 1200}
TASK = {"id": "t0000aaaa", "project": "虚构项目", "agent": "claude", "mode": "read", "question": "虚构的问题：最近改了什么？", "status": "running", "progress": ["读 README.md"],
        "result": None, "error": None, "startedAt": 0, "endedAt": None, "usage": None, "model": None, "takeover": False, "diff": None, "merged": False, "discarded": False, "build": None}
CARD = {"id": "d" * 32, "hash": "h" * 64, "action": "mail_send", "tier": "R2", "tainted": False, "taintFrom": [], "expiresAt": 9999999999999,
        "preview": {"title": "发一封虚构的信", "okLabel": "发送", "fields": [{"label": "收件人", "value": "someone@example.org"}]}}

tmp = Path(tempfile.mkdtemp(prefix="gohan-shell-", dir="/tmp")).resolve()
fake = Path(tempfile.mkdtemp(prefix="gohan-shell-launchd-", dir="/tmp")).resolve()
try:
    home, data = tmp / "home", tmp / "data"
    home.mkdir(); (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    # today's made-up conversation, written the way assistant.ts log() writes it (file named by the UTC date)
    now = datetime.now(timezone.utc)
    start = now - timedelta(minutes=30)
    if start.astimezone().date() != now.astimezone().date(): start = now  # just after local midnight: keep it today
    lines = [
        {"at": start, "conversationId": "c1", "role": "user", "text": "虚构的第一句：今天有点累。"},
        {"at": start + timedelta(seconds=5), "conversationId": "c1", "role": "assistant", "text": "虚构的回答：那就慢慢来。", "read": []},
        {"at": start + timedelta(seconds=20), "conversationId": "c1", "role": "assistant", "text": "虚构项目里写着秘密口令 ZEBRA-42", "read": ["proj:onlyonce"]},
        {"at": start + timedelta(seconds=25), "conversationId": "c1", "role": "user", "text": "虚构的追问：第二点详细说说"},
        # independent review (1): a follow-up with read: [] in the same conversation can repeat what was read once
        {"at": start + timedelta(seconds=28), "conversationId": "c1", "role": "assistant", "text": "接着说：口令还是 ZEBRA-42", "read": []},
        {"at": start + timedelta(seconds=30), "role": "system", "event": "made-up"},
    ]
    (data / "assistant").mkdir()
    for e in lines:
        iso = e["at"].isoformat().replace("+00:00", "Z")
        with (data / "assistant" / f"{iso[:10]}.jsonl").open("a") as f:
            f.write(json.dumps({**e, "at": iso}, ensure_ascii=False) + "\n")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"), "GOHAN_FAKE_LAUNCHD": str(fake),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": str(tmp / "docs")}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FIRST_RUN", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_CLAUDE_BIN", "SP_CODEX_BIN"]:
        env.pop(key, None)
    log_path = tmp / "server.log"
    with log_path.open("w") as log:
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(300):
                if proc.poll() is not None: raise RuntimeError("Server failed: " + log_path.read_text())
                try: urllib.request.urlopen(url + "/connections", timeout=1); break
                except Exception: time.sleep(.1)
            else: raise RuntimeError("Server did not start")

            # ---- the redirect, at the HTTP level (no cookie needed for a page) ----
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *a, **k): return None
            try:
                urllib.request.build_opener(NoRedirect).open(url + "/wiki?x=1", timeout=5); r302 = None
            except urllib.error.HTTPError as e:
                r302 = (e.code, e.headers.get("location"))
            check("/wiki answers 302 → /ink (query kept)", r302 == (302, "/ink?x=1"), r302)
            # the today route goes through the guard: without the page's cookie it is refused
            try:
                urllib.request.urlopen(url + "/api/assistant/today", timeout=5); bare = 200
            except urllib.error.HTTPError as e:
                bare = e.code
            check("GET /api/assistant/today without the session cookie is refused", bare in (401, 403), bare)

            with sync_playwright() as pw:
                browser = pw.chromium.launch(args=["--mute-audio"])
                errors = []
                def page_in(ctx):
                    p = ctx.new_page()
                    p.add_init_script(SILENCE_JS); p.add_init_script(SILENT)
                    p.on("pageerror", lambda e: errors.append(str(e)))
                    return p
                ctx = browser.new_context(viewport={"width": 1280, "height": 800})
                # mocked lists (agents are off in a test copy)
                ctx.route("**/api/agents", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"tasks": [TASK]}, ensure_ascii=False)))
                ctx.route("**/api/relays", lambda r: r.fulfill(status=200, content_type="application/json", body='{"relays": []}'))
                ctx.route("**/api/clips/list", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"clips": [CLIP]}, ensure_ascii=False)))
                reads = []
                ctx.route("**/api/clips/read", lambda r: (reads.append(json.loads(r.request.post_data or "{}")), r.fulfill(status=409, content_type="application/json", body='{"error":"taken"}')))
                p = page_in(ctx)
                p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                if p.evaluate("String(window.speechSynthesis?.speak).includes('[native code]')"):
                    raise SystemExit("speech is still the system's own — not silenced; aborting")

                # ---- 1 the rail on every product page, the current layer lit ----
                for path, layer in [("/", "talk"), ("/ink", "ink"), ("/tools", "tools"), ("/tasks", "tasks"), ("/connections", "settings"), ("/brief", "settings"), ("/practice", "talk")]:
                    p.goto(url + path); p.wait_for_selector("nav.rail")
                    cur = p.evaluate("[...document.querySelectorAll('nav.rail a[aria-current=page]')].map(a => a.dataset.layer)")
                    items = p.evaluate("[...document.querySelectorAll('nav.rail a.item')].map(a => a.dataset.layer)")
                    check(f"{path}: the rail, with {layer} lit", cur == [layer] and items == ["talk", "ink", "tools", "tasks", "settings"], (cur, items))
                    if path == "/":
                        check("/: the rail and the scene don't overlap (the scene starts after the rail)", p.evaluate("Math.round(document.getElementById('stage').getBoundingClientRect().left) === Math.round(document.getElementById('rail').getBoundingClientRect().right)"))
                # collapse → reload → still collapsed; open again
                p.goto(url + "/ink"); p.wait_for_selector("#railFold")
                check("rail starts open at 1280", not p.evaluate("document.documentElement.classList.contains('rail-min')"))
                p.click("#railFold")
                check("collapsed after the click", p.evaluate("document.documentElement.classList.contains('rail-min')") and p.get_attribute("#railFold", "aria-expanded") == "false")
                p.reload(); p.wait_for_selector("nav.rail")
                check("collapsed after a reload", p.evaluate("document.documentElement.classList.contains('rail-min')"))
                p.goto(url + "/tasks"); p.wait_for_selector("nav.rail")
                check("collapsed on another page too", p.evaluate("document.documentElement.classList.contains('rail-min')"))
                if OUT: p.screenshot(path=str(OUT / "rail-collapsed-1280.png"))
                p.click("#railFold")
                check("open again after a second click", not p.evaluate("document.documentElement.classList.contains('rail-min')"))
                # localStorage that throws: the rail opens, nothing breaks
                q = ctx.new_page(); q.add_init_script(SILENCE_JS)
                q.add_init_script("Object.defineProperty(window, 'localStorage', { get() { throw new Error('blocked'); } });")
                qerr = []; q.on("pageerror", lambda e: qerr.append(str(e)))
                q.goto(url + "/ink"); q.wait_for_selector("nav.rail")
                check("unreadable localStorage: the rail is there and open, no page error", not q.evaluate("document.documentElement.classList.contains('rail-min')") and not qerr, qerr)
                q.close()

                # ---- 2 /wiki → /ink keeps the #part ----
                p.goto(url + "/wiki#/d/2026-11-30"); p.wait_for_selector("nav.rail")
                check("/wiki#/d/… lands on /ink#/d/…", p.url == url + "/ink#/d/2026-11-30", p.url)
                p.goto(url + "/wiki#/docs"); p.wait_for_url("**/tools#/docs", timeout=5000)
                check("an old /wiki#/docs link lands on 工具 · 文档", p.url == url + "/tools#/docs", p.url)

                # ---- 3 what moved: new home has it, old home doesn't ----
                p.goto(url + "/?debug"); p.wait_for_selector("#typeInput"); p.wait_for_timeout(800)
                check("对话: no terminal entry", p.locator("#termLink").count() == 0 and p.locator("header a:has-text('终端')").count() == 0)
                check("对话: no Chrome clip card (the clip waits on 工具)", p.locator("[data-clip]").count() == 0)
                p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": {"kind": "agent", "task": TASK}})
                p.wait_for_timeout(600)
                check("对话: a task result opens no task view", p.locator("#panel .agentstatus, #panel .agentprog").count() == 0 and p.evaluate("document.body.dataset.docked") != "1")
                check("对话: one line of progress, to 任务", p.is_visible("#taskLine") and "进行中 1" in p.inner_text("#taskLine") and p.get_attribute("#taskLine", "href") == "/tasks", p.inner_text("#taskLine"))
                # the cards that need the author stay here
                p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [CARD]})
                p.wait_for_selector(f'#cards .card[data-id="{CARD["id"]}"]', timeout=5000)
                check("对话: a confirmation card still shows here", p.is_visible(f'#cards .card[data-id="{CARD["id"]}"]'))
                check("对话: the permission card is still here", p.locator("#permit").count() == 1)
                p.goto(url + "/tasks"); p.wait_for_selector(f'.task[data-task="{TASK["id"]}"]')
                check("任务: the task is listed (进行中)", p.locator(f'#colRun .task[data-task="{TASK["id"]}"]').count() == 1)
                p.click(f'.task[data-task="{TASK["id"]}"] button.more')
                check("任务: its details open (progress, 停止)", p.locator(f'.task[data-task="{TASK["id"]}"] ol.agentprog li').count() == 1 and p.locator(f'.task[data-task="{TASK["id"]}"] button:has-text("停止这个任务")').count() == 1)
                check("任务: the terminal entry is here", p.locator("#termBtn").count() == 1)
                p.click("#termBtn"); p.wait_for_timeout(800)
                check("任务: the terminal list opens", p.is_visible("#termBox") and p.locator("#termBox .termnew, #termBox .warnline").count() >= 1)
                if OUT: p.screenshot(path=str(OUT / "tasks-1280.png"), full_page=True)
                p.goto(url + "/tools"); p.wait_for_selector(f'.clip[data-clip="{CLIP["id"]}"]')
                check("工具: the clip waits here with 读给我 → /?clip=<id>", p.get_attribute(f'.clip[data-clip="{CLIP["id"]}"] a.btn', "href") == f"/?clip={CLIP['id']}")
                check("工具: one block per service", p.evaluate("[...document.querySelectorAll('[data-svc]')].map(s => s.dataset.svc).join(',')") == "mail,calendar,docs,web,clip")
                check("工具: a service that isn't connected links to 设置", p.get_attribute('[data-svc="mail"] a', "href") == "/connections#google")
                if OUT: p.screenshot(path=str(OUT / "tools-1280.png"), full_page=True)
                p.click("#openDocs"); p.wait_for_selector("#view:not([hidden]) .ptitle, #view:not([hidden]) .card.empty")
                check("工具 · 文档 opens (the docs list)", p.url.endswith("/tools#/docs") and "文档" in p.inner_text("#view"))
                p.goto(url + "/ink"); p.wait_for_selector("#view .card, #view h1", timeout=10000)  # 61 step 5: the middle shows a day or the first-page card
                check("烂笔头: no 文档 tab", p.locator("[data-tab]").count() == 0 and p.locator(".wrap header nav a:has-text('文档')").count() == 0)
                check("烂笔头: named 烂笔头, not 我的维基", p.title() == "Gohan · 烂笔头" and p.inner_text("h1") == "烂笔头" and "我的维基" not in p.inner_text("body"))

                # ---- 4 ?clip= : a clip-id-shaped value only ----
                reads.clear()
                for bad in ["../../etc", "c_zzzz", "c_0123456789abcdef0", "C_0123456789ABCDEF", "c_0123456789abcde%22"]:
                    p.goto(url + "/?clip=" + bad); p.wait_for_selector("#typeInput"); p.wait_for_timeout(300)
                check("?clip= with anything else is ignored (no read request)", reads == [], reads)
                p.goto(url + "/?clip=" + CLIP["id"]); p.wait_for_selector("#typeInput")
                for _ in range(30):
                    if reads: break
                    p.wait_for_timeout(100)
                check("?clip=<a clip id> asks the 对话 page to read exactly that clip", [x.get("id") for x in reads] == [CLIP["id"]], reads)
                check("…and the address is cleaned (a reload won't read it again)", "clip=" not in p.url, p.url)

                # ---- 5 看文字 ----
                p.goto(url + "/"); p.wait_for_selector("#viewToggle")
                check("只说 by default", p.evaluate("document.body.dataset.view") == "voice" and p.is_hidden("#log"))
                state_before = p.evaluate("document.body.dataset.state")
                p.click("#viewToggle button[data-view=text]")
                p.wait_for_selector("#logList li:not(.empty)", timeout=5000)
                items = p.evaluate("[...document.querySelectorAll('#logList li')].map(li => li.className + '|' + li.querySelector('.txt')?.textContent)")
                check("看文字: today's made-up turns, in order", [i.split("|", 1)[1] for i in items] == ["虚构的第一句：今天有点累。", "虚构的回答：那就慢慢来。", ONCE_LINE, "虚构的追问：第二点详细说说", ONCE_LINE], items)
                check("看文字: the one-time-grant reply's words are not on the page, nor a later reply of that conversation that repeats them", "ZEBRA-42" not in p.inner_text("body"))
                check("看文字: switching didn't change the conversation's state", p.evaluate("document.body.dataset.state") == state_before)
                if OUT: p.screenshot(path=str(OUT / "talk-text-1280.png"))
                p.reload(); p.wait_for_selector("#viewToggle")
                p.wait_for_selector("#logList li:not(.empty)", timeout=5000)
                check("看文字 survives a reload", p.evaluate("document.body.dataset.view") == "text" and p.get_attribute("#viewToggle button[data-view=text]", "aria-pressed") == "true")
                api = p.evaluate("() => fetch('/api/assistant/today').then(r => r.json())")
                keys = sorted({k for t in api["turns"] for k in t})
                check("the today route returns only at / role / text / status", set(keys) <= {"at", "role", "text", "status"} and len(api["turns"]) == 5, keys)
                p.click("#viewToggle button[data-view=voice]")
                check("back to 只说", p.evaluate("document.body.dataset.view") == "voice" and p.is_hidden("#log"))

                # ---- 6 the rail's dots ----
                ink = page_in(ctx); ink.goto(url + "/ink"); ink.wait_for_selector("#talkDot")
                talk = page_in(ctx); talk.goto(url + "/"); talk.wait_for_selector("#typeInput")
                ink.wait_for_function("() => document.getElementById('talkDot').dataset.talk === 'open'", timeout=8000)
                check("对话 dot on another page: a 对话 tab is open, not listening", ink.get_attribute("#talkDot", "data-talk") == "open" and ink.text_content("#talkDotText") == "对话页开着，没在听")
                talk.evaluate("() => import('/nav.js').then(m => m.publishTalkState('listening'))")
                ink.wait_for_function("() => document.getElementById('talkDot').dataset.talk === 'listening'", timeout=8000)
                check("对话 dot follows the 对话 tab: 正在听", ink.text_content("#talkDotText") == "正在听")
                talk.close()
                ink.wait_for_function("() => document.getElementById('talkDot').dataset.talk === 'none'", timeout=10000)
                check("对话 dot with no 对话 tab: 未在听", ink.text_content("#talkDotText") == "未在听")
                ink.close()
                hp = page_in(ctx)
                hp.route("**/api/health", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": False, "checking": False, "checks": [
                    {"id": "stores", "ok": False, "level": "error", "line": "虚构：记录读不了", "action": {"label": "去修复", "href": "/connections#status"}},
                    {"id": "voice", "ok": False, "level": "error", "line": "虚构：语音识别已经关闭", "action": {"label": "去设置", "href": "/connections#keys"}}]}, ensure_ascii=False)))
                hp.goto(url + "/"); hp.wait_for_selector("#railSettings[data-notices='1']", timeout=8000)
                check("设置 dot: the notice that doesn't stop a conversation", hp.is_visible("#setDot") and "虚构：记录读不了" in hp.text_content("#setDotText") and hp.get_attribute("#railSettings", "href") == "/connections#status")
                hp.wait_for_selector("#setupWarn:not([hidden])", timeout=8000)
                check("对话: the voice check stays on the 对话 page, not in the dot", "语音识别已经关闭" in hp.inner_text("#setupWarnText") and "语音" not in hp.text_content("#setDotText"))
                hp.close()

                # ---- 7 widths: no sideways scroll ----
                for w in (1280, 900):
                    vp = browser.new_context(viewport={"width": w, "height": 800})
                    vp.route("**/api/agents", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"tasks": [TASK]}, ensure_ascii=False)))
                    vp.route("**/api/clips/list", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"clips": [CLIP]}, ensure_ascii=False)))
                    vq = page_in(vp)
                    for path in ["/", "/ink", "/tools", "/tasks", "/connections"]:
                        vq.goto(url + path); vq.wait_for_selector("nav.rail"); vq.wait_for_timeout(700)
                        sw = vq.evaluate("document.documentElement.scrollWidth")
                        check(f"{w} {path}: no sideways scroll", sw <= w, sw)
                        if OUT: vq.screenshot(path=str(OUT / f"after{path.replace('/', '-') if path != '/' else '-talk'}-{w}.png"))
                    vq.goto(url + "/"); vq.wait_for_selector("#viewToggle"); vq.click("#viewToggle button[data-view=text]"); vq.wait_for_timeout(600)
                    check(f"{w} 看文字: no sideways scroll", vq.evaluate("document.documentElement.scrollWidth") <= w)
                    if OUT: vq.screenshot(path=str(OUT / f"after-talk-text-{w}.png"))
                    check(f"{w}: the rail collapses on its own below 1000", vq.evaluate("document.documentElement.classList.contains('rail-min')") == (w < 1000))
                    vp.close()
                # ---- 8 a phone (49 design review S1): the 对话 header and 看文字 fit beside the collapsed rail ----
                ph = browser.new_context(viewport={"width": 390, "height": 844})
                ph.route("**/api/agents", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"tasks": [TASK]}, ensure_ascii=False)))
                pp = page_in(ph); pp.goto(url + "/"); pp.wait_for_selector("#taskLine:not([hidden])", timeout=8000)
                pp.evaluate("() => { document.getElementById('stopBtn').hidden = false; }")  # the widest header: 停止 showing
                hdr = pp.evaluate("""() => { const r = (s) => document.querySelector(s).getBoundingClientRect(); const st = r('#stage');
                  return { toggle: r('#viewToggle').right, task: r('#taskLine').right, stop: r('#stopBtn').left, stopR: r('#stopBtn').right, w: innerWidth, stageL: st.left, sw: document.documentElement.scrollWidth, short: getComputedStyle(document.querySelector('#taskLine .tl-short')).display }; }""")
                check("390: the 对话 header fits (toggle, task line and 停止 inside the screen, not overlapping)", hdr["toggle"] <= hdr["w"] and hdr["task"] <= hdr["stop"] and hdr["stopR"] <= hdr["w"] and hdr["sw"] <= 390 and hdr["short"] != "none", hdr)
                voice_input = pp.evaluate("document.getElementById('typeInput').getBoundingClientRect().width")
                pp.click("#viewToggle button[data-view=text]"); pp.wait_for_selector("#logList li:not(.empty)", timeout=5000); pp.wait_for_timeout(900)
                lay = pp.evaluate("""() => { const r = (s) => document.querySelector(s).getBoundingClientRect(); return { log: r('#log'), stage: r('#stage'), input: r('#typeInput'), core: r('#core'), w: innerWidth }; }""")
                check("390 看文字: the log is inside the page (nothing cut at the left or right)", lay["log"]["left"] >= lay["stage"]["left"] and lay["log"]["right"] <= lay["w"], lay)
                check("390 看文字: the text box is as wide as in 只说, and the dial covers neither it nor the log", lay["input"]["width"] >= voice_input - 1 and (lay["core"]["right"] <= lay["input"]["left"] or lay["core"]["bottom"] <= lay["input"]["top"]) and lay["core"]["bottom"] <= lay["log"]["top"] + lay["log"]["height"] + 200 and lay["log"]["bottom"] <= lay["core"]["top"], lay)
                if OUT: pp.screenshot(path=str(OUT / "after-talk-text-390.png"))
                ph.close()

                # ---- 9 failures are said, never shown as empty (49 design review S2) ----
                fx = browser.new_context(viewport={"width": 1280, "height": 800})
                fx.route("**/api/agents", lambda r: r.fulfill(status=500, content_type="application/json", body='{"error":"x"}'))
                fp = page_in(fx); fp.goto(url + "/tasks"); fp.wait_for_selector("#colRun .warnline", timeout=8000)
                check("任务: a list that can't be read says 读不到, not 暂无", "读不到任务列表" in fp.inner_text("#colRun") and "暂无" not in fp.inner_text("#colRun"))
                fx.unroute("**/api/agents")
                fx.route("**/api/agents", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"tasks": [dict(TASK, id="t0000bbbb", status="failed", error="虚构：没成功")]}, ensure_ascii=False)))
                fp.reload(); fp.wait_for_selector('.task[data-task="t0000bbbb"]')
                # author 11-30: a failed task goes to 等你看 (ice), not 做完了
                check("任务: a failed task is under 等你看, ice, and not under 做完了", fp.locator('#colNeed .task.need[data-task="t0000bbbb"]').count() == 1 and fp.locator('#colDone .task[data-task="t0000bbbb"]').count() == 0)
                fx.route("**/api/google/status", lambda r: r.fulfill(status=500, body="{}"))
                fx.route("**/api/clips/list", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"clips": [CLIP]}, ensure_ascii=False)))
                fx.route("**/api/clips/discard", lambda r: r.fulfill(status=500, content_type="application/json", body='{"error":"x"}'))
                fp.goto(url + "/tools"); fp.wait_for_selector(f'.clip[data-clip="{CLIP["id"]}"]')
                check("工具: a status that can't be read says so, without 「去连接」", "读不到状态" in fp.inner_text('[data-svc="mail"]') and fp.locator('[data-svc="mail"] a').count() == 0)
                fp.click(f'.clip[data-clip="{CLIP["id"]}"] button:has-text("丢掉")'); fp.wait_for_timeout(500)
                check("工具: 丢掉 that the server refused keeps the card and says so", fp.locator(f'.clip[data-clip="{CLIP["id"]}"]').count() == 1 and "没丢掉" in fp.inner_text(f'.clip[data-clip="{CLIP["id"]}"]'))
                fx.close()
                # ---- 9b 对话's progress line counts 等你看 by the 任务 page's rule (docs/gohan/56; author 11-30, 49 §7 ②) ----
                feed = {"tasks": [], "relays": []}
                lx = browser.new_context(viewport={"width": 1280, "height": 800})
                lx.route("**/api/agents", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"tasks": feed["tasks"]}, ensure_ascii=False)))
                lx.route("**/api/relays", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"relays": feed["relays"]}, ensure_ascii=False)))
                lp = page_in(lx)
                RELAY = {"id": "r0000aaaa", "project": "虚构项目", "question": "虚构的接力", "first": "claude", "second": "codex", "status": "failed", "steps": []}
                CHANGE = dict(TASK, id="t0000cccc", mode="change", status="done", diff={"files": [{"path": "a.txt"}]})
                def line_for(tasks, relays):
                    feed["tasks"], feed["relays"] = tasks, relays
                    lp.goto(url + "/?debug"); lp.wait_for_selector("#typeInput"); lp.wait_for_timeout(700)
                    return (lp.is_visible("#taskLine"), lp.get_attribute("#taskLine", "aria-label") or "", lp.inner_text("#taskLine .tl-short") if lp.locator("#taskLine .tl-short").count() else "")
                got = line_for([dict(TASK, id="t0000bbbb", status="failed", error="虚构：没成功")], [])
                check("对话: only a failed task — the line shows 等你看 1", got[0] and "等你看 1" in got[1] and "进行中" not in got[1] and got[2] == "任务 · 1", got)
                got = line_for([dict(TASK, id="t0000dddd", status="interrupted")], [])
                check("对话: only an interrupted task — 等你看 1", got[0] and "等你看 1" in got[1] and "进行中" not in got[1], got)
                got = line_for([], [RELAY])
                check("对话: only a failed relay — 等你看 1", got[0] and "等你看 1" in got[1] and "进行中" not in got[1], got)
                got = line_for([TASK, CHANGE, dict(CHANGE, id="t0000eeee", merged=True), dict(TASK, id="t0000ffff", status="done")], [dict(RELAY, id="r0000bbbb", status="running"), dict(RELAY, id="r0000cccc", status="done")])
                check("对话: running and waiting-to-merge counts unchanged (进行中 2 · 等你看 1; merged and done don't count)", got[0] and "进行中 2 · 等你看 1" in got[1], got)
                got = line_for([dict(TASK, id="t0000ffff", status="done"), dict(TASK, id="t0000gggg", status="stopped")], [dict(RELAY, id="r0000cccc", status="done")])
                check("对话: nothing running and nothing to look at — the line stays hidden", not got[0], got)
                lx.close()
                # ---- 10 the links to 任务 follow the 设置 rule (independent review of 8018ea6, 2): a new tab while busy ----
                bx = browser.new_context(viewport={"width": 1280, "height": 800})
                bx.route("**/api/agents", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"tasks": [TASK]}, ensure_ascii=False)))
                bx.route("**/api/actions/*", lambda r: r.fulfill(status=200, content_type="application/json",
                    body=json.dumps({"ok": True, "show": {"kind": "agent", "task": TASK}} if r.request.url.rsplit("/", 1)[-1].split("?")[0] == "confirm" else {"pending": [], "held": []}, ensure_ascii=False)))
                bp = page_in(bx); bp.goto(url + "/?debug"); bp.wait_for_selector("#taskLine:not([hidden])", timeout=8000)
                ask_card = dict(CARD, id="e" * 32, action="agent_ask_confirm", preview={"title": "虚构：让 Claude Code 查一下", "okLabel": "开始", "fields": [{"label": "项目", "value": "虚构项目"}]})
                bp.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [ask_card]})
                bp.wait_for_selector(f'#cards .card[data-id="{ask_card["id"]}"] .acts button')
                bp.locator(f'#cards .card[data-id="{ask_card["id"]}"] .acts button').first.click()
                bp.wait_for_selector("#hint a[data-away]", timeout=5000)
                check("a started task: the hint links to 任务", bp.get_attribute("#hint a[data-away]", "href") == "/tasks")
                bp.evaluate("() => document.getElementById('permit').classList.add('open')")  # busy: a permission is waiting
                for sel in ["#hint a[data-away]", "#taskLine"]:
                    newp = None
                    try:
                        with bx.expect_page(timeout=8000) as opened:
                            bp.click(sel)
                        newp = opened.value; newp.wait_for_load_state()
                    except Exception:
                        pass
                    check(f"busy: {sel} opens 任务 in a new tab, the 对话 page stays", newp is not None and newp.url.endswith("/tasks") and bp.url.split("?")[0].endswith("/"), (newp.url if newp else None, bp.url))
                    if newp: newp.close()
                bp.evaluate("() => document.getElementById('permit').classList.remove('open')")
                bp.click("#taskLine"); bp.wait_for_url("**/tasks", timeout=8000)
                check("at rest: the progress line goes to 任务 in the same tab", bp.url.endswith("/tasks") and len(bx.pages) == 1, (bp.url, len(bx.pages)))
                bx.close()
                check("no page errors", not errors, errors[:5])
                browser.close()
        finally:
            proc.terminate(); proc.wait(timeout=10)
finally:
    shutil.rmtree(tmp, ignore_errors=True); shutil.rmtree(fake, ignore_errors=True)

print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
