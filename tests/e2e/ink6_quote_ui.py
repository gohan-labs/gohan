"""docs/gohan/61 step 6 (6b, B3) — the 「原话」 card, its panel, 「去烂笔头看」 and the draft, in a real (muted) browser.
  python3 tests/e2e/ink6_quote_ui.py [screenshot dir]
Isolated server: temporary HOME and SP_DATA_DIR holding one FICTIONAL day (yesterday: 30 lines of hers with Gohan's replies in
between, its day page with one item backed by her 22nd line), a free port (never 4321), GOHAN_FAKE_LAUNCHD, agents / Google /
mail off, no real keys: ANTHROPIC_API_KEY is a placeholder and ANTHROPIC_BASE_URL points at a fake Messages server in this
script (nothing leaves the machine, nothing is paid). The turn goes through the REAL server chain (quote_own_words, the quote
check, TurnResult.quotes / show). Muted Chromium with SILENCE_JS + SILENT (24 §2); /api/tts answers silent PCM and /api/stt an
empty transcript in the browser; the microphone is Chromium's fake device playing silence (ffmpeg anullsrc). A 6-minute
watchdog; the server and temp folders are removed on exit.
PROVES:
  - the fake model fetches her words and quotes them (with a changed word too: the server puts the approved line back) → a
    card 「原话 · M月D日」 / 「周X HH:MM」 / 「<the approved line>」, the same words as TurnResult.quotes and the spoken reply;
  - 打开详情 (button) opens the panel while the state stays 「listening」; focus on ×; the meta 「烂笔头 · 原话」 / 「… · 共 30 句」;
    her quoted line is marked (aria-current, neutral) and inside the panel's visible area; Esc closes it, focus back on
    打开详情, the unsent words are still in the box, and Enter sends them at once; a typed 「打开详情」 opens with the focus left in
    the box, a typed 「关掉」 closes;
  - 「去烂笔头看」 (the note 「离开对话页，回来要重新点麦克风」 shown while listening) opens /ink#/d/<day>/at/<anchor> in the same tab, the
    line marked on the day page; Back → the talk page: today's conversation is read back from disk (看文字) and the draft is
    back (not focused, caret at the end); sending it clears the draft. Whether the old server session still answers is
    recorded separately (same sessionId or not);
  - quote fetched but not said → no card;
  - 1440 and 390: no sideways scroll with the card and with the panel; at 390 the quote is folded to at most 3 lines.
  B4 (61-ink-step6-postreview, design F1/F2/F5/F7/F8, S3-15):
  - fixed dates (2026-12-11 周五 and 2026-12-10), never the real today / yesterday (no failure across midnight);
  - 1280×720 and 390×844 while listening: her words show on at least 2 lines and the whole card fits (F2: no empty caption
    line above it); the reply above keeps one line (F6);
  - the note beside 「去烂笔头看」 shows exactly when the link leaves in this tab with the mic on: listening, no undo, no
    permission waiting — with an undo counting down the note is gone and the link opens a new tab (F5); the panel's
    「去烂笔头看 →」 has the same note while listening (F2);
  - 390 panel: her words take the panel's whole content width, at least 250 px (F7: the time above each line; B3 left them
    212 px beside a 52 px time column);
  - a reply quoting two days: the card says 「还有 1 句（12 月 10 日）」 and the panel's foot links to that other day (F8);
  - the quoted line gone from the log by the time the panel opens: 「这一句不在了：…」, nothing marked (F1 / F4);
  - the day page after 「去烂笔头看」: the line marked and focused without the orange focus ring (F3).
DOES NOT PROVE: a real model, a real microphone or speech-to-text of 「打开详情」, the browser's back-forward cache (Playwright's
Chromium runs without it), a screen reader, or the author's data.
"""
import json
import os
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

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
def note(name, detail):
    print(f"NOTE {name}: {detail}", flush=True)
def shot(p, name):
    if OUT: p.screenshot(path=str(OUT / f"{name}.png"))
def wait_more(p, n, t=30):
    """until a new /api/assistant/turn response came (wait_for_timeout lets Playwright deliver the response events)"""
    end = time.time() + t
    while time.time() < end and len(results) <= n: p.wait_for_timeout(100)
    return len(results) > n
def until(p, js, t=15):
    end = time.time() + t
    while time.time() < end:
        if p.evaluate(js): return True
        time.sleep(0.1)
    return False

class Watchdog(Exception): pass
def _alarm(*_): raise Watchdog("ink6_quote_ui ran over 6 minutes — stopped (the servers are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(360)

# B4 (post-review S3-15): fixed days, not the real today / yesterday — a run across midnight gives the same dates
Y = "2026-12-11"   # 周五
YW = "周五"
D2 = "2026-12-10"  # 周四: the second quote of a two-day reply (F8)
OWN2 = "前一天也加了需求，算了先放一放"
ANCHOR2 = "090500"
REF2 = f"{D2}#i_00000000b2"
CONV = "conv-e2e-SECRET"
OWN = "今天又被临时加需求，有点烦，原来说好周三交的东西又往后推，下午开会的时候大家都没说话，我也不知道该怎么跟小林解释这件事，只好先把手上的活放一放"
WRONG = OWN.replace("有点烦", "特别生气")
HIT = 21  # her 22nd line (09:21:00)
ANCHOR = "092100"
REF = f"{Y}#i_00000000a1"
def iso(day, hh, mm=0, ss=0):  # local wall clock of `day` → UTC ISO with milliseconds (as assistant.ts logs it)
    return datetime.strptime(f"{day} {hh:02d}:{mm:02d}:{ss:02d}", "%Y-%m-%d %H:%M:%S").astimezone().astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
def write(p: Path, obj):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=2))

def fill(data: Path):
    write(data / "consent.json", {})
    write(data / "nightly" / "config.json", {"enabled": False})
    by_file = {}
    for i in range(30):
        u_at, a_at = iso(Y, 9, i), iso(Y, 9, i, 20)
        text = OWN if i == HIT else f"第 {i + 1} 句：虚构的一句话"
        for line in ({"at": u_at, "conversationId": CONV, "role": "user", "text": text}, {"at": a_at, "conversationId": CONV, "role": "assistant", "text": f"GOHAN-REPLY-{i + 1} 好的", "read": []}):
            by_file.setdefault(line["at"][:10], []).append(json.dumps(line, ensure_ascii=False))
    (data / "assistant").mkdir(parents=True, exist_ok=True)
    for f, ls in by_file.items(): (data / "assistant" / f"{f}.jsonl").write_text("\n".join(ls) + "\n")
    hit_at = iso(Y, 9, HIT)
    write(data / "wiki" / "traces" / f"{Y}.json", {"date": Y, "collectedAt": "", "sources": [], "traces": [
        {"id": f"chat:{CONV}:{hit_at}", "source": "assistant", "at": hit_at, "text": f"author said: {OWN}", "untrusted": False, "meta": {"session": CONV}}]})
    write(data / "wiki" / "days" / f"{Y}.json", {"date": Y, "summary": "虚构的一天", "summarySources": [], "items": [
        {"id": "i_00000000a1", "kind": "felt", "text": "对临时加需求感到烦躁", "sources": [f"chat:{CONV}:{hit_at}"], "verbatim": False}],
        "observed": [], "questions": [], "answers": [], "status": "done", "created_at": f"{Y}T22:00:00Z"})
    # the day before (F8): one line of hers behind one item
    d2_at = iso(D2, 9, 5)
    line2 = json.dumps({"at": d2_at, "conversationId": CONV, "role": "user", "text": OWN2}, ensure_ascii=False)
    with (data / "assistant" / f"{d2_at[:10]}.jsonl").open("a") as f: f.write(line2 + "\n")
    write(data / "wiki" / "traces" / f"{D2}.json", {"date": D2, "collectedAt": "", "sources": [], "traces": [
        {"id": f"chat:{CONV}:{d2_at}", "source": "assistant", "at": d2_at, "text": f"author said: {OWN2}", "untrusted": False, "meta": {"session": CONV}}]})
    write(data / "wiki" / "days" / f"{D2}.json", {"date": D2, "summary": "虚构的前一天", "summarySources": [], "items": [
        {"id": "i_00000000b2", "kind": "felt", "text": "前一天也加需求", "sources": [f"chat:{CONV}:{d2_at}"], "verbatim": False}],
        "observed": [], "questions": [], "answers": [], "status": "done", "created_at": f"{D2}T22:00:00Z"})

# ---- the fake Messages server (the model) ----
bodies = []
results = []  # every /api/assistant/turn response the page got
def user_text(msgs):
    """the author's latest sentence (not a tool_result turn)"""
    for m in reversed(msgs):
        if m.get("role") != "user": continue
        c = m.get("content")
        if isinstance(c, str): return c
        if isinstance(c, list) and not any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c):
            return "".join(b.get("text", "") for b in c if isinstance(b, dict))
    return ""
def sse(body):
    msgs = body.get("messages", [])
    last = msgs[-1] if msgs else {}
    after = isinstance(last.get("content"), list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in last["content"])
    said = user_text(msgs)
    ev = lambda t, d: f"event: {t}\ndata: {json.dumps({'type': t, **d}, ensure_ascii=False)}\n\n"
    s = ev("message_start", {"message": {"id": "msg_fake", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}})
    wants = "怎么说的" in said or "只要概括" in said
    if wants and not after:
        s += ev("content_block_start", {"index": 0, "content_block": {"type": "tool_use", "id": f"toolu_fake_{len(bodies)}", "name": "quote_own_words", "input": {}}})
        s += ev("content_block_delta", {"index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"refs": [REF, REF2] if "两天" in said else [REF]})}})
        stop = "tool_use"
    else:
        # 「怎么说的」: quote her words — with one word changed (the server must put the approved line back); 「只要概括」: no quote
        text = f"你昨天说「{OWN}」⟦q1⟧，前一天说「{OWN2}」⟦q2⟧。" if "两天" in said else f"你昨天说「{WRONG}」⟦q1⟧。" if "怎么说的" in said else "我只查到概括：你那天对临时加需求有点烦躁。" if "只要概括" in said else "好的。"
        s += ev("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
        s += ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": text}})
        stop = "end_turn"
    s += ev("content_block_stop", {"index": 0})
    s += ev("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 5}})
    s += ev("message_stop", {})
    return s
class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        if not self.path.startswith("/v1/messages"): self.send_response(404); self.end_headers(); return
        bodies.append(body)
        out = sse(body).encode()
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("content-length", str(len(out))); self.end_headers()
        self.wfile.write(out)

tmp = Path(tempfile.mkdtemp(prefix="gohan-ink6q-"))
fake = Path(tempfile.mkdtemp(prefix="gohan-ink6q-launchd-"))
model = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=model.serve_forever, daemon=True).start()
proc = None
try:
    home, data = tmp / "home", tmp / "data"
    home.mkdir(); data.mkdir()
    fill(data)
    hush = tmp / "hush.wav"  # a quiet microphone: nothing is ever heard as speech
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-t", "60", "-i", "anullsrc=r=48000:cl=mono", "-c:a", "pcm_s16le", str(hush)], check=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"), "GOHAN_FAKE_LAUNCHD": str(fake),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": str(tmp / "docs"),
           "ANTHROPIC_API_KEY": "dry-placeholder-not-a-key", "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{model.server_address[1]}", "MODEL_HEDGE_MS": "600000"}
    for key in ["OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FIRST_RUN", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_CLAUDE_BIN", "SP_CODEX_BIN", "REPLY_STREAM", "MODEL_HEDGE_FALLBACK"]:
        env.pop(key, None)
    log_path = tmp / "server.log"
    log = log_path.open("w")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
    for _ in range(300):
        if proc.poll() is not None: raise RuntimeError("Server failed: " + log_path.read_text())
        try: urllib.request.urlopen(url + "/connections", timeout=1); break
        except Exception: time.sleep(.1)
    else: raise RuntimeError("Server did not start")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={hush}", "--autoplay-policy=no-user-gesture-required"])
        errors = []
        def on_response(r):
            if "/api/assistant/turn" in r.url and r.request.method == "POST":
                try: results.append(r.json())
                except Exception: results.append({})
        def context(w, h):
            ctx = browser.new_context(viewport={"width": w, "height": h}, permissions=["microphone"])
            ctx.route("**/api/tts", lambda r: r.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x00" * int(24000 * 2 * 0.2)))
            ctx.route("**/api/stt*", lambda r: r.fulfill(status=200, content_type="application/json", body='{"raw_transcript": ""}'))
            p = ctx.new_page()
            p.add_init_script(SILENCE_JS); p.add_init_script(SILENT)
            p.on("pageerror", lambda e: errors.append(str(e)))
            p.on("response", on_response)
            talk(p)
            return ctx, p
        def talk(p):
            p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
            if p.evaluate("String(window.speechSynthesis?.speak).includes('[native code]')"):
                raise SystemExit("speech is still the system's own — not silenced; aborting")
            p.evaluate("window.__as.silence(600000, 600000, 600000)")  # no silence reminders during the test; the fake mic is ignored
        state = lambda p: p.evaluate("document.body.dataset.state")
        listening = lambda p, t=20: until(p, "document.body.dataset.state === 'listening'", t)
        def start_mic(p):
            p.click("#startBtn")
            return listening(p)
        def send(p, text):
            n = len(results)
            p.fill("#typeInput", text); p.press("#typeInput", "Enter")
            wait_more(p, n)
            listening(p)
            return results[-1] if len(results) > n else None
        card = lambda p: p.evaluate("""() => { const c = document.querySelector('#tcardSlot .tcard'); if (!c) return null;
            return { title: c.querySelector('.tc-k')?.textContent, lines: [c.querySelector('.tc-when')?.textContent, ...[...c.querySelectorAll('.tc-l')].map((l) => l.textContent)].filter(Boolean),
              q: c.querySelector('.tc-q')?.textContent, qTitle: c.querySelector('.tc-q')?.title, link: c.querySelector('a.tc-ink')?.getAttribute('href'),
              note: (() => { const n = c.querySelector('.tc-note'); return n ? getComputedStyle(n).display !== 'none' && n.textContent : null; })() }; }""")
        qlines = lambda p: p.evaluate("(() => { const q = document.querySelector('#tcardSlot .tc-q'); return Math.round(q.clientHeight / parseFloat(getComputedStyle(q).lineHeight)); })()")
        def fits(p, detail=False):
            r = p.evaluate("""() => { const c = document.getElementById('center').getBoundingClientRect(), k = document.querySelector('#tcardSlot .tcard').getBoundingClientRect(),
                a = document.querySelector('#tcardSlot a.tc-ink').getBoundingClientRect(), b = document.querySelector('#tcardSlot .tc-act').getBoundingClientRect();
                const kids = [...document.getElementById('center').children].map((e) => e.id + ':' + Math.round(e.getBoundingClientRect().height));
                return { ok: k.top >= c.top - 1 && k.bottom <= c.bottom + 1 && a.bottom <= c.bottom && b.bottom <= c.bottom, center: [Math.round(c.top), Math.round(c.bottom)], card: [Math.round(k.top), Math.round(k.bottom)], kids }; }""")
            return r if detail else r["ok"]
        docked = lambda p: p.evaluate("document.body.dataset.docked") == "1"
        shown_note = lambda p, sel: p.evaluate(f"(() => {{ const n = document.querySelector({json.dumps(sel)}); return !!n && getComputedStyle(n).display !== 'none'; }})()")
        def opens_new_tab(p, sel):
            """click the link with window.open stubbed: True = it asked for a new tab (and did not leave), False = it would leave in this tab"""
            # a listener on the link itself runs after the page's own onclick (same element: stopPropagation doesn't stop it)
            p.evaluate("(sel) => { window.__opened = []; window.__realOpen = window.__realOpen || window.open; window.open = (u, t) => { window.__opened.push([u, t]); return null; }; window.__leaving = false; window.__stayEl = document.querySelector(sel); window.__stay = (e) => { if (!e.defaultPrevented) { window.__leaving = true; e.preventDefault(); } }; window.__stayEl.addEventListener('click', window.__stay); }", sel)
            p.click(sel)
            r = p.evaluate("(() => { window.__stayEl.removeEventListener('click', window.__stay); window.open = window.__realOpen; return { opened: window.__opened, leaving: window.__leaving }; })()")
            return r
        def measure(p):
            return p.evaluate("""() => { const q = document.querySelector('#tcardSlot .tc-q'), lh = parseFloat(getComputedStyle(q).lineHeight), t = document.getElementById('cText'), pv = document.getElementById('cPrev');
                return { lines: Math.round(q.clientHeight / lh), cText: Math.round(t.getBoundingClientRect().height), cTextShown: getComputedStyle(t).display !== 'none', prev: Math.round(pv.getBoundingClientRect().height),
                  note: (() => { const n = document.querySelector('#tcardSlot .tc-note'); return !!n && getComputedStyle(n).display !== 'none'; })() }; }""")
        overflow = lambda p: p.evaluate("document.scrollingElement.scrollWidth - window.innerWidth")
        draft_saved = lambda p: p.evaluate("sessionStorage.getItem('gohan.draft')")
        hit_in_view = lambda p: p.evaluate("""() => { const h = document.querySelector('#panel .qwords .e.qhit'); if (!h) return null; const p = document.getElementById('panel').getBoundingClientRect(), r = h.getBoundingClientRect();
            return { inside: r.top >= p.top - 1 && r.bottom <= p.bottom + 1, current: h.getAttribute('aria-current'), text: h.textContent, bg: getComputedStyle(h).backgroundColor }; }""")

        # ============ 1440 ============
        ctx, p = context(1440, 900)
        check("1440: the mic starts — 「listening」", start_mic(p), state(p))
        res = send(p, "我昨天怎么说的？")
        quotes = (res or {}).get("quotes") or []
        check("the server's result: quotes = [the approved line] and show is the quote card (the changed word put back)",
              quotes == [{"date": Y, "anchor": ANCHOR, "text": OWN}] and (res or {}).get("show", {}).get("kind") == "quote" and "特别生气" not in (res or {}).get("reply", ""), json.dumps(res, ensure_ascii=False)[:400])
        check("the spoken reply is the approved line", (res or {}).get("reply") == f"你昨天说「{OWN}」。", (res or {}).get("reply"))
        c = card(p) or {}
        check("card: title 「原话 · 12 月 11 日」 (F8: one way to write a date)", c.get("title") == "原话 · 12 月 11 日", c)
        check("card: second line 「周X 09:21」", (c.get("lines") or [None])[0] == f"{YW} 09:21", c)
        check("card: her words in 「」 are the approved quote, uncut (the whole line also in its title)", c.get("q") == f"「{OWN}」" and c.get("qTitle") == f"「{OWN}」", c)
        check("card: 「去烂笔头看」 leads to /ink#/d/<day>/at/<anchor>", c.get("link") == f"/ink#/d/{Y}/at/{ANCHOR}", c)
        check("card: while listening the note 「离开对话页，回来要重新点麦克风」 shows", c.get("note") == "离开对话页，回来要重新点麦克风", c)
        # F5: the note says the link leaves this tab — so it shows exactly when it does
        r = opens_new_tab(p, "#tcardSlot a.tc-ink")
        check("F5: listening, nothing waiting → the note shows and the link leaves in this tab (no new tab)", shown_note(p, "#tcardSlot .tc-note") and r["opened"] == [] and r["leaving"], r)
        p.evaluate("document.getElementById('undoBar').hidden = false")
        note_undo = shown_note(p, "#tcardSlot .tc-note")
        r = opens_new_tab(p, "#tcardSlot a.tc-ink")
        check("F5: an undo counting down → no note, and the link opens a new tab", not note_undo and len(r["opened"]) == 1 and r["opened"][0][1] == "_blank" and not r["leaving"], (note_undo, r))
        p.evaluate("document.getElementById('undoBar').hidden = true")
        check("F5: the undo gone → the note is back", shown_note(p, "#tcardSlot .tc-note"))
        border = p.evaluate("getComputedStyle(document.querySelector('#tcardSlot .tcard')).borderTopColor")
        check("card: neutral (not the ice 「needs you」 card)", not p.evaluate("document.querySelector('#tcardSlot .tcard').classList.contains('need')"), border)
        check("1440 with the card: no sideways scroll", overflow(p) <= 0, overflow(p))
        check("1440: the whole card (her words and 去烂笔头看) is inside the caption block, not cut off", fits(p), fits(p, True))
        note("1440×900: her words are folded to", f"{qlines(p)} line(s) on the card")
        shot(p, "quote-card-1440")

        # typed 「打开详情」 / 「关掉」 (52 §1.3): the focus stays in the box
        p.fill("#typeInput", "打开详情"); p.press("#typeInput", "Enter"); until(p, "document.body.dataset.docked === '1'", 5)
        check("typed 打开详情: the panel opens, focus stays in the box, still listening", docked(p) and p.evaluate("document.activeElement?.id") == "typeInput" and state(p) == "listening", (p.evaluate("window.__as.hist()"), p.evaluate("document.getElementById('panel').innerHTML.slice(0,300)"), errors[:2]))
        p.fill("#typeInput", "关掉"); p.press("#typeInput", "Enter"); until(p, "document.body.dataset.docked === '0'", 5)
        check("typed 关掉: the panel closes, still listening", not docked(p) and state(p) == "listening", state(p))

        # the draft, then the panel from the card's button
        p.click("#typeInput"); p.keyboard.type("这句还没发")
        check("the unsent words are kept for this tab", draft_saved(p) == "这句还没发", draft_saved(p))
        p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked === '1'", 5)
        check("打开详情: the panel opens and the state is still 「listening」", docked(p) and state(p) == "listening" and p.evaluate("window.__as.state()") == "listening", state(p))
        until(p, "!!document.querySelector('#panel .qwords .e.qhit')", 10)
        p.wait_for_timeout(1200)  # after the arrival animation
        meta = p.evaluate("[...document.querySelectorAll('#panel .meta span')].map((s) => s.textContent)")
        check("panel: meta 「烂笔头 · 原话」 / 「M 月 D 日 周X · 共 30 句」, h2 the date",
              meta == ["烂笔头 · 原话", f"{int(Y[5:7])} 月 {int(Y[8:10])} 日 {YW} · 共 30 句"] and p.text_content("#panel h2") == f"{int(Y[5:7])} 月 {int(Y[8:10])} 日", (meta, p.text_content("#panel h2")))
        h = hit_in_view(p) or {}
        check("panel: her quoted line is marked (aria-current) and inside the panel's visible area", h.get("current") == "true" and OWN in (h.get("text") or "") and h.get("inside"), h)
        check("panel: the mark is neutral (#131a24), not orange", h.get("bg") == "rgb(19, 26, 36)", h.get("bg"))
        n_lines = p.evaluate("document.querySelectorAll('#panel .qwords .e').length")
        check("panel: her 30 lines, no Gohan reply", n_lines == 30 and "GOHAN-REPLY" not in p.text_content("#panel"), n_lines)
        foot = p.evaluate("[...document.querySelectorAll('#panel .foot a, #panel .foot > span:last-child')].map((x) => [x.tagName, x.textContent, x.getAttribute('href')])")
        check("panel: foot 「去烂笔头看 →」 (same link) and 「说「关掉」收起」", foot == [["A", "去烂笔头看 →", f"/ink#/d/{Y}/at/{ANCHOR}"], ["SPAN", "说「关掉」收起", None]], foot)
        check("panel (F2): while listening the foot's link has the same note", shown_note(p, "#panel .qgo .tc-note") and p.text_content("#panel .qgo .tc-note") == "离开对话页，回来要重新点麦克风")
        check("panel: focus on ×", p.evaluate("document.activeElement?.classList.contains('pclose')"))
        check("1440 with the panel: no sideways scroll", overflow(p) <= 0, overflow(p))
        shot(p, "quote-panel-1440")
        p.keyboard.press("Escape"); until(p, "document.body.dataset.docked === '0'", 5)
        check("Esc closes it; focus back on 打开详情; still listening", not docked(p) and p.evaluate("document.activeElement?.classList.contains('tc-act')") and state(p) == "listening", (docked(p), state(p)))
        check("after closing: the unsent words are still in the box", p.input_value("#typeInput") == "这句还没发", p.input_value("#typeInput"))
        n = len(results)
        p.focus("#typeInput"); p.press("#typeInput", "Enter")
        wait_more(p, n)
        listening(p)
        sent = [m for b in bodies for m in b.get("messages", []) if m.get("role") == "user" and "这句还没发" in json.dumps(m, ensure_ascii=False)]
        check("Enter sends them at once (the model got 「这句还没发」); the box and the saved draft are empty", len(results) > n and bool(sent) and p.input_value("#typeInput") == "" and draft_saved(p) is None, (len(results) - n, p.input_value("#typeInput"), draft_saved(p)))
        sid1 = (results[-1] or {}).get("sessionId") or p.evaluate("sessionStorage.getItem('sp_session')")

        # 去烂笔头看 and back
        res = send(p, "我昨天怎么说的？")
        check("(again: the card is back)", (card(p) or {}).get("q") == f"「{OWN}」", card(p))
        p.click("#typeInput"); p.keyboard.type("回来再说这句")
        check("(the second draft is kept)", draft_saved(p) == "回来再说这句", draft_saved(p))
        pages_before = len(ctx.pages)
        p.click("#tcardSlot a.tc-ink")
        p.wait_for_url(f"**/ink#/d/{Y}/at/{ANCHOR}", timeout=10000)
        check("「去烂笔头看」: the same tab, /ink#/d/<day>/at/<anchor>", len(ctx.pages) == pages_before and p.url.endswith(f"/ink#/d/{Y}/at/{ANCHOR}"), (len(ctx.pages), p.url))
        got = until(p, "!!document.querySelector('.wordlist li.wordhit')", 15)
        hit = p.evaluate("document.querySelector('.wordlist li.wordhit')?.textContent || ''")
        check("烂笔头: that line is marked on the day page", got and OWN in hit, hit)
        p.wait_for_timeout(1000)
        rg = p.evaluate("(() => { const e = document.querySelector('.wordlist li.wordhit'); return { focused: document.activeElement === e, fv: e.matches(':focus-visible'), outline: getComputedStyle(e).outlineStyle, w: getComputedStyle(e).outlineWidth }; })()")
        check("烂笔头 (F3): the marked line is focused from code with no orange focus ring", rg["focused"] and (rg["outline"] == "none" or rg["w"] == "0px"), rg)
        note("F3 the marked line on arrival", str(rg))
        shot(p, "quote-ink-1440")
        p.go_back(); p.wait_for_selector("#typeInput")
        until(p, "location.pathname === '/'", 5)
        back = p.evaluate("() => { const i = document.getElementById('typeInput'); return { v: i.value, focused: document.activeElement === i, caret: i.selectionStart, len: i.value.length }; }")
        check("back on 对话: the draft is back in the box (not focused, caret at the end)", back["v"] == "回来再说这句" and not back["focused"] and back["caret"] == back["len"], back)
        note("back on 对话: the state", f"{state(p)} (the mic has to be started again — the page was left)")
        p.evaluate("window.__as.silence(600000, 600000, 600000)")
        p.click("#viewToggle button[data-view='text']")
        until(p, "!document.querySelector('#logList li.empty') && document.querySelectorAll('#logList li.user').length >= 3", 10)
        log_text = p.text_content("#logList") or ""
        check("看得见今天的对话: 看文字 reads today's words back from disk (both questions, the draft sent, the reply with her words)",
              log_text.count("我昨天怎么说的？") >= 2 and "这句还没发" in log_text and f"你昨天说「{OWN}」。" in log_text, log_text[:300])
        p.click("#viewToggle button[data-view='voice']")
        n = len(results)
        p.focus("#typeInput"); p.press("#typeInput", "Enter")
        wait_more(p, n)
        until(p, "document.body.dataset.state !== 'thinking' && document.body.dataset.state !== 'speaking'", 15)
        check("sending the restored draft: it is sent, the box and the saved draft are empty", len(results) > n and p.input_value("#typeInput") == "" and draft_saved(p) is None, (len(results) - n, p.input_value("#typeInput"), draft_saved(p)))
        sid2 = (results[-1] or {}).get("sessionId") or p.evaluate("sessionStorage.getItem('sp_session')")
        note("原服务端会话还有效 (the old server session after the round trip)", f"before {sid1!r}, after {sid2!r} → {'the same session' if sid1 and sid1 == sid2 else 'a different session'}")

        # F8: two days in one reply
        res = send(p, "我两天怎么说的？")
        c = card(p) or {}
        check("F8: two quotes of two days → quotes in order, the card says 「还有 1 句（12 月 10 日）」",
              [q.get("date") for q in (res or {}).get("quotes") or []] == [Y, D2] and (c.get("lines") or [])[-1:] == ["还有 1 句（12 月 10 日）"], (json.dumps((res or {}).get("quotes"), ensure_ascii=False), c))
        p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked === '1'", 5)
        until(p, "!!document.querySelector('#panel .qwords .e.qhit')", 10)
        other = p.evaluate("[...document.querySelectorAll('#panel .foot a.qother')].map((a) => [a.textContent, a.getAttribute('href')])")
        check("F8: the panel opens 12 月 11 日 and its foot links to the other day", other == [["还有一句在 12 月 10 日 →", f"/ink#/d/{D2}/at/{ANCHOR2}"]] and p.text_content("#panel h2") == "12 月 11 日", other)
        shot(p, "quote-panel-twodays-1440")
        p.keyboard.press("Escape"); until(p, "document.body.dataset.docked === '0'", 5)

        # quote fetched but not said → no card
        res = send(p, "只要概括")
        check("fetched but not said: no quotes, no card", res is not None and not res.get("quotes") and (res.get("show") or {}).get("kind") != "quote" and card(p) is None, (json.dumps(res, ensure_ascii=False)[:200], card(p)))
        ctx.close()

        # ============ 1280×720 (F2) ============
        ctx, p = context(1280, 720)
        start_mic(p)
        res = send(p, "我昨天怎么说的？")
        listening(p); p.wait_for_timeout(400)
        m = measure(p)
        note("1280×720 listening (F2)", str(m))
        check("1280×720 listening: her words on at least 2 lines (F2), the whole card fits, the empty caption line takes no room", m["lines"] >= 2 and fits(p) and not m["cTextShown"], (m, fits(p, True)))
        check("1280×720: the reply above keeps one line (F6)", m["prev"] >= 20, m)
        shot(p, "quote-card-1280x720")
        ctx.close()

        # ============ 390 ============
        ctx, p = context(390, 844)
        start_mic(p)
        res = send(p, "我昨天怎么说的？")
        c = card(p) or {}
        check("390: the card", c.get("q") == f"「{OWN}」", c)
        fold = p.evaluate("""() => { const q = document.querySelector('#tcardSlot .tc-q'); const lh = parseFloat(getComputedStyle(q).lineHeight);
            return { lines: Math.round(q.clientHeight / lh), clipped: q.scrollHeight > q.clientHeight + 1 }; }""")
        check("390: her words fold to at most 3 lines (the rest clipped, not cut)", fold["lines"] <= 3 and fold["clipped"], fold)
        note("390×844: her words are folded to", f"{fold['lines']} line(s) on the card")
        listening(p); p.wait_for_timeout(400)
        m = measure(p)
        note("390×844 listening (F2)", str(m))
        check("390 listening: her words on at least 2 lines (F2), the empty caption line takes no room", m["lines"] >= 2 and not m["cTextShown"], m)
        check("390: the reply above keeps one line (F6)", m["prev"] >= 18, m)
        btn = p.evaluate("() => { const b = document.querySelector('#tcardSlot .tc-act').getBoundingClientRect(); return { h: Math.round(b.height), right: b.right }; }")
        check("390: 打开详情 is 44 px and on screen", btn["h"] >= 44 and btn["right"] <= 390, btn)
        check("390 with the card: no sideways scroll", overflow(p) <= 0, overflow(p))
        check("390: the whole card (her words and 去烂笔头看) is inside the caption block, not cut off", fits(p), fits(p, True))
        shot(p, "quote-card-390")
        p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked === '1'", 5)
        until(p, "!!document.querySelector('#panel .qwords .e.qhit')", 10); p.wait_for_timeout(1200)
        h = hit_in_view(p) or {}
        check("390 panel: the line is marked and inside the panel's visible area; still listening", h.get("inside") and h.get("current") == "true" and state(p) == "listening", (h, state(p)))
        x = p.evaluate("Math.round(document.querySelector('#panel .pclose').getBoundingClientRect().height)")
        check("390 panel: × is 44 px", x >= 44, x)
        # (≤ 1 px inside the panel: its decorative bottom-right corner sits at right: -1px in every panel — not the content)
        check("390 with the panel: no sideways scroll (page; panel content)", overflow(p) <= 0 and p.evaluate("(() => { const q = document.getElementById('panel'); return q.scrollWidth - q.clientWidth; })()") <= 1,
              (overflow(p), p.evaluate("(() => { const q = document.getElementById('panel'), r = q.getBoundingClientRect().right; return [q.scrollWidth, q.clientWidth, [...q.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > r - 1).map((e) => e.tagName + '.' + e.className + ':' + Math.round(e.getBoundingClientRect().right)).slice(0, 6)]; })()")))
        col = p.evaluate("Math.round(document.querySelector('#panel .qwords .e').getBoundingClientRect().width)")
        note("390 panel (F7): her words' column", f"{col} px; " + p.evaluate("(() => { const q = document.getElementById('panel'), g = q.querySelector('.qwords'), cs = getComputedStyle(q); return JSON.stringify({ rect: Math.round(q.getBoundingClientRect().width), left: Math.round(q.getBoundingClientRect().left), off: q.offsetWidth, vw: innerWidth, panel: q.clientWidth, pad: cs.paddingLeft + ' ' + cs.paddingRight, grid: getComputedStyle(g).gridTemplateColumns, gw: g.clientWidth, body: q.querySelector('.qbody').clientWidth }); })()"))
        check("390 panel (F7): her words take the panel's whole content width (≥ 250 px; the 64 px rail leaves 260)", col >= 250, col)
        shot(p, "quote-panel-390")
        p.go_back(); until(p, "document.body.dataset.docked === '0'", 5)
        check("390: Back closes the panel, the page stays", not docked(p) and "/?debug" in p.url, p.url)
        # F1 / F4: the quoted line is gone from the log by the time the panel opens
        hit_file = data / "assistant" / f"{iso(Y, 9, HIT)[:10]}.jsonl"
        kept = hit_file.read_text()
        hit_file.write_text("".join(l + "\n" for l in kept.splitlines() if OWN not in l))
        p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked === '1'", 5)
        until(p, "!!document.querySelector('#panel .qmissing')", 10); p.wait_for_timeout(600)
        msg = p.evaluate("document.querySelector('#panel .qmissing')?.textContent || ''")
        check("panel (F1/F4): the line no longer in the log → 「这一句不在了：那天的记录里已经没有它。」, nothing marked, the other lines shown",
              msg == "这一句不在了：那天的记录里已经没有它。" and not p.evaluate("!!document.querySelector('#panel .qhit')") and p.evaluate("document.querySelectorAll('#panel .qwords .e').length") == 29, msg)
        shot(p, "quote-panel-missing-390")
        hit_file.write_text(kept)
        p.go_back(); until(p, "document.body.dataset.docked === '0'", 5)
        ctx.close()

        check("no page errors", not errors, errors[:3])
        browser.close()
finally:
    if proc: proc.terminate(); proc.wait(timeout=10)
    model.shutdown()
    shutil.rmtree(tmp, ignore_errors=True); shutil.rmtree(fake, ignore_errors=True)
print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
