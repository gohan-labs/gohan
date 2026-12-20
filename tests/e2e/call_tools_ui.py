"""Four-layer step 2, 「叫来工具」 (docs/gohan/52): a tool result is a small card, 「打开详情」 opens the panel, and a few
fixed sentences are understood on the page itself.
  python3 tests/e2e/call_tools_ui.py [screenshot dir]
Isolated server: temporary HOME and SP_DATA_DIR, a free port (never 4321), GOHAN_FAKE_LAUNCHD, no keys, agents / Google /
mail off. Made-up results only, fed through the page's debug hook (__as.apply). Muted Chromium with SILENCE_JS + SILENT
(24 §2). /api/assistant/turn and /api/stt are mocked in the browser (every request is recorded), so no model, speech or
paid call is made; the microphone is Chromium's fake device playing a short made-up clip (macOS `say`, local).
PROVES: each of the ten result kinds is a card and does not open the panel, practice still does; the card (or its
「打开详情」) opens the panel, and ×, Esc and Back put it away with the card still there; relink's card reconnects and has no
details, and arriving while the details are open it puts the panel away so the card can be seen and used (56 item 2); the fixed sentences open / close without any /api/assistant/turn request and leave no line in 看文字, typed and
spoken (a mocked transcript); a sentence that isn't one of them, 「关掉」 with no card, 「打开详情」 with the panel already
open, and anything typed while Gohan is speaking all go to the model as before; in 看文字 the card follows its reply and an
older one stays as a line that no longer opens; no sideways scroll and the card clear of the dial and the input row at
1280, 900 and 390.
DOES NOT PROVE: a real microphone, real speech-to-text of these phrases, a spoken sentence said OVER Gohan's voice (the
barge-in path is unchanged and only reasoned about), or anything about real results from Google / the web / the wiki.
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
import signal
import urllib.request
from datetime import date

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
def shot(p, name):
    if OUT: p.screenshot(path=str(OUT / f"{name}.png"))
def until(p, js, t=10):
    end = time.time() + t
    while time.time() < end:
        if p.evaluate(js): return True
        time.sleep(0.1)
    return False

class Watchdog(Exception): pass
def _alarm(*_): raise Watchdog("call_tools_ui ran over 15 minutes — stopped (the server is cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(900)

CARD = {"id": "d" * 32, "hash": "h" * 64, "action": "mail_send", "tier": "R2", "tainted": False, "taintFrom": [], "expiresAt": 9999999999999,
        "preview": {"title": "发一封虚构的信", "okLabel": "发送", "fields": [{"label": "收件人", "value": "someone@example.org"}]}}
TODAY = date.today().isoformat()
RESULTS = {
    "wiki": ({"kind": "wiki", "page": {"slug": "gohan", "title": "虚构项目", "type": "project", "summary": "一个虚构的项目摘要", "updated_at": TODAY, "timeline": [{"id": "e1", "date": TODAY, "text": "虚构的进展", "sources": []}], "links": []}}, "烂笔头 · 项目"),
    "note": ({"kind": "note", "title": "虚构的要点", "points": ["第一点", "第二点"]}, "助理整理"),
    "sources": ({"kind": "sources", "query": "虚构的搜索", "findings": "虚构的结论", "queries": ["made up"], "sources": [{"id": "s1", "url": "https://example.org/a", "title": "A", "page_age": None, "quotes": []}]}, "网页搜索"),
    "place": ({"kind": "place", "place": "虚构的地方", "mode": "search", "links": [{"label": "在 Apple 地图里看", "url": "https://maps.apple.com/?q=x"}]}, "地图"),
    "agenda": ({"kind": "agenda", "date": "2030-01-02", "items": [{"time": "14:00–15:00", "title": "虚构的周会", "location": "", "attendees": 3, "meet": False, "mine": False}]}, "日程 · 1月2日"),
    "mails": ({"kind": "mails", "query": "虚构", "items": [{"handle": "m1", "from": "虚构的人", "fromAddr": "a@example.org", "subject": "虚构的主题", "date": "11-30", "snippet": "", "unverified": False}]}, "邮件"),
    "mail": ({"kind": "mail", "handle": "m2", "from": "虚构的人", "fromAddr": "a@example.org", "to": "b@example.org", "cc": "", "date": "11-30 09:12", "subject": "虚构的信", "body": "虚构的正文", "folded": False, "unverified": False, "replyToDiffers": False}, "邮件"),
    "web": ({"kind": "web", "handle": "w1", "title": "虚构的网页", "site": "example.org", "url": "https://example.org/p", "host": "example.org", "byline": "", "readAt": "2030-01-02T10:00:00Z", "text": "虚构的正文", "truncated": False}, "网页 · example.org"),
    "cloudhits": ({"kind": "cloudhits", "hits": [{"handle": "n1", "service": "notion", "title": "虚构的文档", "edited": "2030-01-01", "owner": "你", "others": False}], "notes": []}, "Notion / Google 文档"),
    "relink": ({"kind": "relink", "service": "calendar"}, "Google 需要重新连接"),
}
def apply(p, show, reply="", wait=True, pending=None):
    """__as.apply resolves only when the reply has been spoken — never awaited inside evaluate (independent review 1:
    an awaited apply hung a run for 70+ minutes); `wait` polls for it with a bound instead."""
    p.evaluate("r => { window.__applied = false; window.__as.apply(r).finally(() => { window.__applied = true; }); }", {"reply": reply, "show": show, **({"pending": pending} if pending else {})})
    return until(p, "window.__applied === true", 30) if wait else True
docked = lambda p: p.evaluate("document.body.dataset.docked") == "1"
card_title = lambda p: p.evaluate("document.querySelector('#tcardSlot .tcard .tc-k')?.textContent || ''")
LONG = "这是一段虚构的很长的回答，" * 30

tmp = Path(tempfile.mkdtemp(prefix="gohan-tools-", dir="/tmp")).resolve()
fake = Path(tempfile.mkdtemp(prefix="gohan-tools-launchd-", dir="/tmp")).resolve()
try:
    home, data = tmp / "home", tmp / "data"
    home.mkdir(); (data / "nightly").mkdir(parents=True); (data / "assistant").mkdir()
    (data / "nightly/config.json").write_text('{"enabled":false}')
    # the fake microphone: a made-up sentence over and over (any words — the transcript is mocked), so there is always
    # speech to send whenever 发送 is pressed (Gohan's voice: 12 s of silent PCM, a predictable 「speaking」 window)
    aiff, wav = tmp / "s.aiff", tmp / "mic.wav"
    subprocess.run(["/usr/bin/say", "-v", "Tingting", "-o", str(aiff), "这是一句虚构的话，用来让麦克风有声音。" * 12], check=True)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(aiff), "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", str(wav)], check=True)
    hush = tmp / "hush.wav"  # a quiet microphone, so nothing talks over Gohan's voice (the 「speaking」 check)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-t", "40", "-i", "anullsrc=r=48000:cl=mono", "-c:a", "pcm_s16le", str(hush)], check=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"), "GOHAN_FAKE_LAUNCHD": str(fake),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": str(tmp / "docs")}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FIRST_RUN", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_CLAUDE_BIN", "SP_CODEX_BIN", "REPLY_STREAM"]:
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

            with sync_playwright() as pw:
                launch = lambda clip: pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={clip}", "--autoplay-policy=no-user-gesture-required"])
                browser, quiet_browser = launch(wav), launch(hush)
                errors, turns, stt_next, held = [], [], [], []
                hold, long_voice = [False], [False]
                def on_turn(r):
                    turns.append(json.loads(r.request.post_data or "{}").get("text"))
                    if hold[0]: held.append(r)  # answered later: the page stays 「thinking」 meanwhile
                    else: r.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "好的。", "show": None, "sessionId": "s1"}))
                def release():
                    hold[0] = False
                    while held: held.pop(0).fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "好的。", "show": None, "sessionId": "s1"}))
                def context(w, h, br=None):
                    ctx = (br or browser).new_context(viewport={"width": w, "height": h}, permissions=["microphone"])
                    ctx.route("**/api/assistant/turn", on_turn)
                    # Gohan's voice: silent PCM (muted by SILENT) — 0.2 s, or 12 s for the 「speaking」 check
                    ctx.route("**/api/tts", lambda r: r.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x00" * int(24000 * 2 * (12 if long_voice[0] else 0.2))))
                    ctx.route("**/api/stt*", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"raw_transcript": stt_next.pop(0) if stt_next else ""}, ensure_ascii=False)))
                    p = ctx.new_page()
                    p.add_init_script(SILENCE_JS); p.add_init_script(SILENT)
                    p.on("pageerror", lambda e: errors.append(str(e)))
                    p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                    if p.evaluate("String(window.speechSynthesis?.speak).includes('[native code]')"):
                        raise SystemExit("speech is still the system's own — not silenced; aborting")
                    return ctx, p
                def typed(p, text):
                    n = len(turns)
                    p.fill("#typeInput", text); p.press("#typeInput", "Enter"); p.wait_for_timeout(800)  # (lets the route handlers run)
                    return len(turns) > n
                idle = lambda p: until(p, "document.body.dataset.state!=='thinking' && document.body.dataset.state!=='speaking'", 15)

                ctx, p = context(1280, 800)
                shot(p, "after-1280-empty")
                # ---- 1 every result kind is a card; none opens the panel ----
                for kind, (show, title) in RESULTS.items():
                    apply(p, show, "虚构的回答。")
                    check(f"{kind}: a card titled 「{title}」, the panel stays closed", card_title(p) == title and not docked(p), f"title={card_title(p)!r} docked={docked(p)}")
                    if kind in ("agenda", "mails"): shot(p, f"after-1280-card-{kind}")
                check("relink: the card is ice (it needs you)", p.evaluate("document.querySelector('#tcardSlot .tcard').classList.contains('need')"))
                acts = p.evaluate("[...document.querySelectorAll('#tcardSlot .tcard button')].map(b => b.textContent)")
                check("relink: the card's one button is 去重新连接 (no 打开详情)", acts == ["去重新连接"], acts)
                p.click("#tcardSlot .tcard .tc-k"); p.wait_for_timeout(400)
                check("relink: clicking the card opens nothing", not docked(p))
                # the relink card runs the same flow as the hint's 去连接 (statuses stubbed: nothing on record → 设置)
                p.route("**/api/google/status", lambda r: r.fulfill(status=200, content_type="application/json", body='{"linked":false,"linking":false,"items":[],"needs":[]}'))
                p.click("#tcardSlot .tcard button:has-text('去重新连接')"); p.wait_for_url("**/connections#google", timeout=5000)
                check("relink: 去重新连接 goes where the hint's 去连接 went (nothing to renew → 设置 · Google)", p.url.endswith("/connections#google"), p.url)
                p.unroute("**/api/google/status")
                p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                # 56 item 2: details open, then a relink result — the old panel goes, the relink card is seen and usable
                apply(p, RESULTS["mail"][0], "虚构的回答。")
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                check("(start: the mail's details are open)", docked(p) and "虚构的正文" in (p.text_content("#panel .mailbody") or ""))
                long_voice[0] = True  # a 12 s silent reply: where its caption goes is read while it is being said
                # typeOut re-picks its place each tick (side only while docked or in its first 400 ms): watch the side caption for the whole turn
                # fastCaption: the caption starts at once (as when the voice starts quickly) — the first 400 ms are the ones that matter
                p.evaluate("() => { window.__as.fastCaption(true); window.__sideSaw = ''; const s = document.getElementById('sText'); new MutationObserver(() => { if (s.textContent.includes('虚')) window.__sideSaw = s.textContent; }).observe(s, { childList: true, subtree: true, characterData: true }); }")
                apply(p, RESULTS["relink"][0], "虚构：日历需要重新连接。", wait=False)
                # the caption is typed out as it is said: its start is enough to know where it went
                said = until(p, "(document.getElementById('cText')?.textContent || '').includes('虚构：日历')", 8)
                p.wait_for_timeout(600)
                cap = p.evaluate("({ c: document.getElementById('cText')?.textContent || '', sideSaw: window.__sideSaw })")
                check("relink while the details are open: the reply is said in the centre, with its card (never at the side)", said and not cap["sideSaw"], cap)
                p.evaluate("() => window.__as.stopAll()")
                until(p, "window.__applied === true", 30); long_voice[0] = False; p.evaluate("() => window.__as.fastCaption(false)")
                until(p, "document.body.dataset.docked==='0'", 5); p.wait_for_timeout(600)
                shot(p, "after-1280-relink-over-open-panel")
                check("relink while the details are open: the panel is put away (the old mail is not left on screen)", not docked(p), p.evaluate("document.body.dataset.docked"))
                vis = p.evaluate("""() => { const b = document.querySelector('#tcardSlot .tcard button'); if (!b) return null; const r = b.getBoundingClientRect();
                  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                  return { text: b.textContent, hit: b === top || b.contains(top), op: getComputedStyle(document.getElementById('center')).opacity, pe: getComputedStyle(document.getElementById('center')).pointerEvents, title: document.querySelector('#tcardSlot .tc-k')?.textContent }; }""")
                check("relink while the details are open: the relink card is visible and 去重新连接 can be clicked", bool(vis) and vis["title"] == "Google 需要重新连接" and vis["text"] == "去重新连接" and vis["hit"] and vis["op"] == "1" and vis["pe"] != "none", vis)
                # 56 review 4: relink puts the panel away (a history.back() in flight), another card's details at once, then Back —
                # the Back closes the details and the page stays (the 52 §4 race)
                p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                apply(p, RESULTS["mail"][0], "虚构的回答。")
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                raced = p.evaluate("""async ([relink, mail]) => {
                  const tick = () => new Promise((r) => requestAnimationFrame(r));
                  const wait = async (f) => { for (let i = 0; i < 120 && !f(); i++) await tick(); return f(); };
                  window.__as.apply({ reply: "", show: relink });
                  const closed = await wait(() => document.body.dataset.docked === "0");
                  window.__as.apply({ reply: "", show: mail });
                  const carded = await wait(() => document.querySelector('#tcardSlot .tc-k')?.textContent === "邮件");
                  document.querySelector('#tcardSlot .tc-act').click();
                  const opened = await wait(() => document.body.dataset.docked === "1");
                  return { closed, carded, opened, hist: window.__as.hist() };
                }""", [RESULTS["relink"][0], RESULTS["mail"][0]])
                p.wait_for_timeout(500)
                p.go_back(); until(p, "document.body.dataset.docked==='0'", 5); p.wait_for_timeout(500)
                check("relink closed the panel, another card's details opened at once, Back: the details close and the page stays",
                      raced["closed"] and raced["carded"] and raced["opened"] and not docked(p) and "/?debug" in p.url and card_title(p) == "邮件", (raced, p.url, docked(p)))
                # 56 review 1: in practice a relink result does not put the panel away (that would end the practice)
                p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                apply(p, {"kind": "practice", "topic": "small-talk"}, "")
                until(p, "document.body.dataset.docked==='1' && !!document.querySelector('#panel.practice iframe')")
                apply(p, RESULTS["relink"][0], "虚构：日历需要重新连接。"); p.wait_for_timeout(500)
                check("relink during practice: the practice panel stays open", docked(p) and p.locator("#panel.practice iframe").count() == 1, p.evaluate("document.body.dataset.docked"))
                p.keyboard.press("Escape"); until(p, "document.body.dataset.docked==='0'")
                # 56 review 3: a streamed turn (REPLY_STREAM) — the first sentence is read while the details are open, the final brings
                # relink and the rest of the reply: the panel goes and the rest is shown in the centre with the card (1 s of voice per
                # sentence: in a real turn the final comes well after the first sentence)
                p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                apply(p, RESULTS["mail"][0], "虚构的回答。")
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                p.evaluate("""() => { window.__capSaw = { c: '', s: '' }; for (const [k, id] of [['c', 'cText'], ['s', 'sText']]) { const el = document.getElementById(id);
                  new MutationObserver(() => { if (el.textContent.includes('虚构：日历')) window.__capSaw[k] = el.textContent; }).observe(el, { childList: true, subtree: true, characterData: true }); } }""")
                nd = "\n".join(json.dumps(x, ensure_ascii=False) for x in [{"t": "sentence", "text": "我看一下日历。"},
                     {"t": "final", "reply": "我看一下日历。虚构：日历需要重新连接。", "show": RESULTS["relink"][0], "early": {"spoken": "我看一下日历。", "rest": "虚构：日历需要重新连接。"}, "sessionId": "s1"}]) + "\n"
                p.route("**/api/assistant/turn", lambda r: (turns.append("streamed"), r.fulfill(status=200, headers={"content-type": "application/x-ndjson; charset=utf-8"}, body=nd)))
                p.route("**/api/tts", lambda r: r.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x00" * (24000 * 2)))
                p.fill("#typeInput", "虚构：看看日历"); p.press("#typeInput", "Enter")
                until(p, "document.body.dataset.docked==='0'", 10); idle(p); p.wait_for_timeout(500)
                saw = p.evaluate("window.__capSaw")
                check("streamed relink: the panel goes, the rest of the reply is shown in the centre (not left at the hidden side)", not docked(p) and "虚构：日历" in saw["c"] and not saw["s"] and card_title(p) == "Google 需要重新连接", (docked(p), saw, card_title(p)))
                p.unroute("**/api/assistant/turn"); p.unroute("**/api/tts")
                p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                # practice still opens at once
                apply(p, {"kind": "practice", "topic": "small-talk"}, "")
                check("practice: opens the panel at once (as before)", until(p, "document.body.dataset.docked==='1' && !!document.querySelector('#panel.practice iframe')"))
                p.keyboard.press("Escape"); until(p, "document.body.dataset.docked==='0'")
                check("practice: Esc puts it away", not docked(p))

                # ---- 2 open and close ----
                apply(p, RESULTS["agenda"][0], "虚构的日程回答。")
                p.click("#tcardSlot .tcard .tc-k"); until(p, "document.body.dataset.docked==='1'")
                check("clicking the card opens the details (the same 日程 panel as before)", docked(p) and p.locator("#panel ol.agenda li").count() == 1)
                p.wait_for_selector("#panel .pclose", state="visible"); p.wait_for_timeout(1200)  # after the arrival animation (design review 4)
                check("the panel's × has the focus (the card's button is hidden now)", p.evaluate("document.activeElement?.classList.contains('pclose')"))
                shot(p, "after-1280-panel")
                p.click("#panel .pclose"); until(p, "document.body.dataset.docked==='0'")
                check("× closes it; the card is still there", not docked(p) and card_title(p) == "日程 · 1月2日")
                check("after ×, the focus is back on the card's 打开详情", p.evaluate("document.activeElement?.classList.contains('tc-act') && !!document.activeElement.closest('#tcardSlot')"))
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                check("打开详情 (44 px) opens it", docked(p) and p.evaluate("Math.round(document.querySelector('#tcardSlot .tc-act').getBoundingClientRect().height)") >= 44)
                p.keyboard.press("Escape"); until(p, "document.body.dataset.docked==='0'")
                check("Esc closes it; the card is still there", not docked(p) and card_title(p) == "日程 · 1月2日")
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                p.go_back(); until(p, "document.body.dataset.docked==='0'")
                check("Back closes it; the card is still there, the page is still 对话", not docked(p) and card_title(p) == "日程 · 1月2日" and "/?debug" in p.url, p.url)
                # independent review 3: closed and opened again at once (×, Esc, a local 「关掉」) — it stays open, and Back still closes it
                REOPEN = {
                    "×": "document.querySelector('#panel .pclose').click()",
                    "Esc": "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
                    "a local 「关掉」": "(() => { const i = document.getElementById('typeInput'); i.value = '关掉'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()",
                }
                for how, js in REOPEN.items():
                    p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'"); p.wait_for_timeout(300)
                    n = len(turns)
                    p.evaluate(f"() => {{ {js}; document.querySelector('#tcardSlot .tc-act').click(); }}")
                    p.wait_for_timeout(1500)
                    check(f"closed with {how} and opened again at once: it stays open (no request)", docked(p) and len(turns) == n, f"docked={docked(p)} turns={turns[n:]}")
                    p.go_back(); until(p, "document.body.dataset.docked==='0'", 5)
                    check(f"…and after that, Back still closes it (no Back swallowed) — {how}", not docked(p) and "/?debug" in p.url, p.url)
                # author 12-01 ②: the details open + a new result → the panel switches to it, the card too
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                apply(p, RESULTS["mails"][0], "虚构的邮件回答。")
                check("②: the mail list's details were open → a new result switches the panel to it", docked(p) and p.locator("#panel ol.mails li").count() == 1 and card_title(p) == "邮件")
                apply(p, RESULTS["mail"][0], "第二封是这样写的。")  # 「读第二封」
                check("②: …「读第二封」 → the panel shows that mail, the card follows", docked(p) and "虚构的正文" in (p.text_content("#panel .mailbody") or "") and p.evaluate("document.querySelector('#tcardSlot .tc-l')?.textContent") == "虚构的信")
                p.click("#panel .pclose"); until(p, "document.body.dataset.docked==='0'")

                # ---- 3 the fixed sentences, typed (each check first states where it starts) ----
                apply(p, RESULTS["mails"][0], "虚构的邮件回答。")
                n = len(turns)
                check("(start: a card, the panel closed)", card_title(p) == "邮件" and not docked(p))
                check("typed 「打开详情。」 opens, no request to the model", not typed(p, "打开详情。") and docked(p), f"turns={turns[n:]} {p.evaluate('window.__as.hist()')}")
                check("…and the text field keeps the focus (an Enter there never lands on ×)", p.evaluate("document.activeElement?.id") == "typeInput")
                check("typed 「好，关掉」 closes, no request to the model", not typed(p, "好，关掉") and not docked(p), f"turns={turns[n:]}")
                check("typed 「展开吧」 opens, no request", not typed(p, "展开吧") and docked(p))
                # author 12-01 ⑤: 「不用了」 and a bare 「关了」 are answers — they go to the model
                check("typed 「不用了」 with the panel open → sent to the model", typed(p, "不用了") and turns[-1] == "不用了"); idle(p)
                check("(the panel is still open)", docked(p))
                check("typed 「关了吧」 with the panel open → sent to the model", typed(p, "关了吧") and turns[-1] == "关了吧"); idle(p)
                check("typed 「收起来」 closes, no request", docked(p) and not typed(p, "收起来") and not docked(p))
                # author 12-01 ④: those replies brought no new result — the card has gone, and 「打开详情」 is the model's again
                check("④: a reply with no new result takes the card away (只说)", p.locator("#tcardSlot .tcard").count() == 0)
                check("④: …then 「打开详情」 → sent to the model", typed(p, "打开详情") and turns[-1] == "打开详情"); idle(p)
                check("typed 「打开详情然后发给小王」 → sent to the model", typed(p, "打开详情然后发给小王") and turns[-1] == "打开详情然后发给小王"); idle(p)
                check("typed 「好」 alone → sent to the model (never an empty match)", typed(p, "好") and turns[-1] == "好"); idle(p)
                apply(p, RESULTS["agenda"][0], "虚构的日程回答。")
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                check("typed 「打开详情」 with the panel already open → sent to the model", docked(p) and typed(p, "打开详情") and turns[-1] == "打开详情"); idle(p)
                # ④: confirmation cards are not touched by a reply without a result
                apply(p, RESULTS["note"][0], "整理好了。")
                apply(p, None, "要发这封信吗？", pending=[CARD])
                check("④: a confirmation card stays; the result card went", p.locator("#cards .card").count() >= 1 and p.locator("#tcardSlot .tcard").count() == 0)
                p.evaluate("() => document.querySelectorAll('#cards .card').forEach(c => c.remove())")
                # independent review 6: while Gohan is thinking, typed words go the usual way
                p.keyboard.press("Escape"); until(p, "document.body.dataset.docked==='0'")
                apply(p, RESULTS["agenda"][0], "虚构的日程回答。")
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                hold[0] = True
                typed(p, "随便问一句")
                check("(Gohan is thinking now, the panel open)", p.evaluate("document.body.dataset.state") == "thinking" and docked(p), p.evaluate("document.body.dataset.state"))
                check("typed 「关掉」 while Gohan is thinking → sent to the model", typed(p, "关掉") and turns[-1] == "关掉")
                release(); idle(p)
                # while Gohan is speaking: the usual way (「关掉」 may mean 「stop talking」) — in a conversation, a quiet mic
                ctx.close()
                ctx, p = context(1280, 800, quiet_browser)
                p.click("#startBtn"); until(p, "document.body.dataset.state==='listening'", 30)
                apply(p, RESULTS["agenda"][0], ""); until(p, "document.body.dataset.state==='listening'", 10)
                p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked==='1'")
                long_voice[0] = True
                apply(p, None, LONG, wait=False)
                until(p, "document.body.dataset.state==='speaking'", 10); p.wait_for_timeout(1000)
                check("(Gohan is speaking now, the panel open)", p.evaluate("document.body.dataset.state") == "speaking" and docked(p), p.evaluate("document.body.dataset.state"))
                check("typed 「关掉」 while Gohan is speaking → sent to the model (the interruption logic, not the page)", typed(p, "关掉") and turns[-1] == "关掉")
                long_voice[0] = False; idle(p)
                # no card: 「关掉」 is the model's
                ctx.close()
                ctx, p = context(1280, 800)
                check("no card on screen: typed 「关掉」 → sent to the model", typed(p, "关掉") and turns[-1] == "关掉")

                # ---- 4 the fixed sentences, spoken (fake microphone, mocked transcript) ----
                ctx.close()
                ctx, p = context(1280, 800)
                p.click("#startBtn"); until(p, "document.body.dataset.state==='listening'", 30)
                apply(p, RESULTS["note"][0], ""); until(p, "document.body.dataset.state==='listening'", 10)
                def spoken(text):
                    """independent review 1: wait until the page has really heard the clip (the meter's peak over the page's
                    own VAD_MIN 0.06) before 发送, and until the mocked transcript was taken — no fixed sleep."""
                    n = len(turns)
                    stt_next[:] = [text]
                    ready = until(p, "document.body.dataset.state==='listening' && !document.getElementById('doneBtn').hidden", 15)
                    heard = until(p, "(window.__as.meter.peak || 0) >= 0.12", 20)
                    # …and enough of it recorded: the page drops a clip under 1200 bytes as 「没听到声音」 (assistant.js
                    # submitCapture) — pressing 发送 the moment the level rose sent next to nothing (the reviewer's failure)
                    p.wait_for_timeout(1500)
                    p.click("#doneBtn"); p.wait_for_timeout(150)
                    said = p.text_content("#hint") or ""
                    end = time.time() + 20
                    while stt_next and time.time() < end: p.wait_for_timeout(100)  # (pumps the route handler)
                    until(p, "document.body.dataset.state==='listening'", 20); p.wait_for_timeout(600)
                    return {"sent": len(turns) > n, "ready": ready, "heard": heard, "taken": not stt_next, "hint": said}
                check("(start: a card, the panel closed, listening)", card_title(p) == "助理整理" and not docked(p) and p.evaluate("document.body.dataset.state") == "listening")
                r = spoken("打开详情")
                check("spoken 「打开详情」 (mocked transcript) opens, no request, listening again", r["heard"] and r["taken"] and not r["sent"] and docked(p) and p.evaluate("document.body.dataset.state") == "listening", r)
                check("(start: the panel open)", docked(p))
                r = spoken("关掉吧。")
                check("spoken 「关掉吧。」 closes, no request", r["heard"] and r["taken"] and not r["sent"] and not docked(p), r)
                check("(start: a card, the panel closed)", card_title(p) == "助理整理" and not docked(p))
                r = spoken("关掉日历提醒")
                check("spoken 「关掉日历提醒」 → sent to the model", r["heard"] and r["taken"] and r["sent"] and turns[-1] == "关掉日历提醒", r)
                ctx.close()

                # ---- 5 看文字: the card after its reply; an older one stays as a line ----
                ctx, p = context(1280, 800)
                p.click("#viewToggle button[data-view=text]"); until(p, "!!document.querySelector('#logList li')", 10)
                apply(p, RESULTS["agenda"][0], "虚构的日程回答。")
                order = p.evaluate("[...document.querySelectorAll('#logList > li')].slice(-2).map(li => li.className)")
                check("看文字: the card follows the reply it came with", order == ["assistant", "cardrow"], order)
                apply(p, RESULTS["web"][0], "虚构的网页回答。")
                rows = p.evaluate("[...document.querySelectorAll('#logList > li')].map(li => li.className + (li.querySelector('button') ? '+btn' : '') + (li.querySelector('.stale') ? '+stale' : ''))")
                check("看文字: the older card stays where it was, as a line that no longer opens; the new one after its reply", rows[-4:] == ["assistant", "cardrow+stale", "assistant", "cardrow+btn"], rows)
                p.click("#logList li.cardrow .tc-act"); until(p, "document.body.dataset.docked==='1'")
                check("看文字: its 打开详情 opens the details", docked(p) and "虚构的网页" in (p.text_content("#panel") or ""))
                shot(p, "after-1280-text")
                p.keyboard.press("Escape"); until(p, "document.body.dataset.docked==='0'")
                n_user = p.evaluate("document.querySelectorAll('#logList li.user').length")
                check("看文字: a local sentence leaves no line and sends nothing", not typed(p, "打开详情") and p.evaluate("document.querySelectorAll('#logList li.user').length") == n_user)
                p.keyboard.press("Escape"); until(p, "document.body.dataset.docked==='0'")
                apply(p, None, "这句没有新结果。")
                rows = p.evaluate("[...document.querySelectorAll('#logList > li')].map(li => li.className + (li.querySelector('button') ? '+btn' : '') + (li.querySelector('.stale') ? '+stale' : ''))")
                check("④ 看文字: after a reply with no result the card's line stays as a record (no longer opens)", rows[-3:] == ["cardrow+stale", "user", "assistant"] or rows[-2:] == ["cardrow+stale", "assistant"], rows)
                ctx.close()

                # ---- 6 widths: no sideways scroll; the card clear of the dial and the input row ----
                for w, h in ((1280, 800), (900, 800), (390, 844)):
                    for view in ("voice", "text"):
                        ctx, p = context(w, h)
                        if view == "text": p.click("#viewToggle button[data-view=text]"); p.wait_for_timeout(400)
                        apply(p, RESULTS["mails"][0], "虚构的回答，有两封邮件。"); p.wait_for_timeout(500)
                        g = p.evaluate("""() => { const r = (e) => e && e.getBoundingClientRect(); const card = [...document.querySelectorAll('.tcard')].map(r).find(x => x.width > 0);
                          const core = r(document.getElementById('core')), ctl = r(document.getElementById('controls')), input = r(document.getElementById('typeInput'));
                          const hit = (a, b) => a && b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
                          const box = r(document.getElementById(document.body.dataset.view === 'text' ? 'log' : 'center'));
                          const whole = !!card && card.top >= box.top - 1 && card.bottom <= box.bottom + 1 && card.left >= box.left - 1 && card.right <= box.right + 1;
                          return { card: !!card, whole, overDial: hit(card, core), overInput: hit(card, ctl) || hit(card, input), scrollX: document.documentElement.scrollWidth > innerWidth + 1 }; }""")
                        check(f"{w}×{h} {view}: the whole card shows (not clipped), no sideways scroll, clear of the dial and the input row", g["card"] and g["whole"] and not g["scrollX"] and not g["overDial"] and not g["overInput"], g)
                        shot(p, f"after-{w}-{view}")
                        ctx.close()

                check("no page errors", not errors, errors[:3])
                browser.close(); quiet_browser.close()
        finally:
            proc.terminate(); proc.wait(timeout=10)
finally:
    shutil.rmtree(tmp, ignore_errors=True); shutil.rmtree(fake, ignore_errors=True)
print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
