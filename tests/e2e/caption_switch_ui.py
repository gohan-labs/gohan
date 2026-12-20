"""docs/gohan/67 1a + 2a: the conversation page never starts the browser's speech recognition; the practice page only after
「实时字幕」 is turned on there. Isolated server on a free port (never 4321), temp HOME and data, the invented project from
tests/e2e/fixture_practice.ts, fake keys, agents / Google / mail off. Muted Chromium + SILENCE_JS (aborts if system speech is
still native); `say` writes a file that is fed into a fake microphone, never played; a fake browser recognizer counts its
starts; transcription, speech and the model are stubbed, so no paid call.
PROVES: conversation page: no recognizer is even created, in automatic send, through a spoken turn and the long-silence stop;
when that last recording can't be transcribed the page says the words are gone. Practice page: off by default with the line
shown plainly; the click shows the Google note before anything starts; on starts it mid-turn; off stops it for good; the
choice survives a reload; off in one tab is off in the other; a recognizer that keeps failing is given up after three tries,
said on screen; 「还在吗」 stays away while someone talks for over 20 s (also after a pause long enough to end the
shadow detector) and still comes after 20 s of quiet; conversation mode waits 1 s longer with captions off.
DOES NOT PROVE: a real microphone, the real recognizer, or what a browser sends to its vendor.
  python3 tests/e2e/caption_switch_ui.py [screenshot-dir]
"""
import base64, io, json, os, signal, socket, subprocess, sys, tempfile, time, urllib.request, wave
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/e2e"))
from sim_audio import INIT_JS, RATE, synth  # SILENCE_JS + the fake microphone; synth writes a file
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else None
if OUT: OUT.mkdir(parents=True, exist_ok=True)

def _alarm(*_): raise TimeoutError("caption_switch_ui ran over 5 minutes")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(300)
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"), flush=True)
    if not ok: fails.append(name)

# like the real one: stop() ends it a little later, and ending is announced (the page restarts it while recording)
FAKE_SR = """(() => { window.__sr = { made: 0, starts: 0, running: 0 };
  const SR = class { constructor() { __sr.made++; }
    start() { __sr.starts++; __sr.running++; this.on = true; this.t = setTimeout(() => this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: %s }], { isFinal: false })] }), 300); }
    stop() { if (!this.on) return; this.on = false; __sr.running--; clearTimeout(this.t); setTimeout(() => this.onend?.(), 150); } };
  window.SpeechRecognition = SR; window.webkitSpeechRecognition = SR; })();"""
FINISHED = "the blue kettle turns recipes into plans."  # a draft that doesn't stretch the wait

def clip(pcm):
    b = io.BytesIO()
    with wave.open(b, "wb") as w: w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(pcm)
    return base64.b64encode(b.getvalue()).decode()
quiet = lambda s: b"\0\0" * int(RATE * s)

with tempfile.TemporaryDirectory(prefix="gohan-caption-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve(); srv = None
    try:
        synth("The blue kettle turns every recipe into a small plan and then the plan becomes a list of steps and each step has a timer so nobody forgets the soup while the bread is in the oven", str(tmp / "s"))
        voice = (tmp / "s.pcm").read_bytes()
        voice = voice[: len(voice) - len(voice) % 2]
        talk = lambda s: (voice * (int(s * RATE * 2 / len(voice)) + 1))[: int(s * RATE) * 2]
        subprocess.run(["npx", "tsx", "tests/e2e/fixture_practice.ts", str(tmp)], cwd=ROOT, check=True, capture_output=True, timeout=60)
        with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
        assert port != 4321
        (tmp / "home").mkdir()
        env = {"PATH": os.environ["PATH"], "HOME": str(tmp / "home"), "PORT": str(port), "SP_DATA_DIR": str(tmp / "data"), "REPO_PATH": str(tmp / "repo"), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"),
               "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "ANTHROPIC_API_KEY": "sk-fake", "ANTHROPIC_BASE_URL": "http://127.0.0.1:9"}
        log = (tmp / "server.log").open("w")
        srv = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        url = f"http://127.0.0.1:{port}"
        for _ in range(300):
            if srv.poll() is not None: raise RuntimeError("server failed: " + (tmp / "server.log").read_text())
            try: urllib.request.urlopen(url + "/practice", timeout=1); break
            except Exception: time.sleep(.1)
        with sync_playwright() as pw:
            b = pw.chromium.launch(args=["--mute-audio", "--autoplay-policy=no-user-gesture-required"])
            errors = []
            def page(init="", vp=(1280, 800), ctx=None):
                p = (ctx or b.new_context(viewport={"width": vp[0], "height": vp[1]})).new_page(); p.on("pageerror", lambda e: errors.append(str(e)))
                p.add_init_script(INIT_JS); p.add_init_script(FAKE_SR % json.dumps(FINISHED))
                if init: p.add_init_script(init)
                p.route("**/api/tts", lambda r: r.fulfill(status=200, content_type="audio/wav", body=base64.b64decode(clip(quiet(.1)))))
                p.route("**/api/stt*", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"raw_transcript": "蓝色的水壶"})))
                p.route("**/api/assistant/turn", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "好的。", "show": None, "sessionId": "s1"})))
                p.route("**/api/session/turn", lambda r: r.abort())
                return p
            def silenced(p):
                if "[native code]" in p.evaluate("String(window.speechSynthesis.speak)"): raise SystemExit("ABORT: speech not silenced")
            def until(p, js, seconds):  # polled from here: the page's CSP refuses strings in wait_for_function
                end = time.time() + seconds
                while time.time() < end:
                    if p.evaluate(js): return True
                    p.wait_for_timeout(50)
                return False
            say = lambda p, pcm: p.evaluate("b => { window.__said = window.__simSay(b); }", clip(pcm))  # returns at once
            sr = lambda p: p.evaluate("window.__sr")
            hint = lambda p: (p.text_content("#hint") or "").strip()

            # ---- the conversation page ----
            p = page("localStorage.setItem('sp_send_mode', 'auto'); localStorage.setItem('sp_live_caption', '1');")  # even with the practice switch on
            turns = []; p.on("request", lambda r: r.url.endswith("/api/assistant/turn") and turns.append(1))
            p.goto(url + "/?debug"); p.wait_for_selector("#startBtn"); silenced(p); p.click("#startBtn")
            check("chat: it is listening", until(p, "window.__as.state() === 'listening'", 20))
            say(p, talk(4))
            end = time.time() + 15
            while time.time() < end and not turns: p.wait_for_timeout(100)
            check("chat: automatic send still ends the turn by itself", len(turns) == 1, len(turns))
            check("chat: it listens again", until(p, "window.__as.state() === 'listening'", 10))
            check("chat: the browser's recognizer was never created", sr(p) == {"made": 0, "starts": 0, "running": 0}, sr(p))
            p.context.close()
            for case, reply in [("no connection", None), ("the server says it failed", {"error": "stt failed", "fallback": True}), ("it works", {"raw_transcript": "蓝色的水壶"})]:
                p = page("localStorage.setItem('sp_send_mode', 'manual');"); lines = []
                p.on("request", lambda r: "/voice-lines/close" in r.url and lines.append(r.url.rsplit("/", 1)[-1]))
                p.unroute("**/api/stt*")
                p.route("**/api/stt*", lambda r: r.abort() if reply is None else r.fulfill(status=502 if "error" in reply else 200, content_type="application/json", body=json.dumps(reply)))
                p.goto(url + "/?debug"); p.wait_for_selector("#startBtn"); silenced(p); p.click("#startBtn")
                until(p, "window.__as.state() === 'listening'", 20)
                say(p, talk(2)); p.wait_for_timeout(2600)
                heard = "听到了" in p.text_content("#cLabel")
                p.evaluate("window.__as.silence(300, 600, 900)")  # the two-minute stop, shortened
                until(p, "document.getElementById('startBtn').textContent === '继续说' && !document.getElementById('startBtn').hidden", 20); p.wait_for_timeout(500)
                typed = p.input_value("#typeInput")
                if reply and "raw_transcript" in reply:
                    check(f"chat, long silence, {case}: the words wait in the box", heard and typed == "蓝色的水壶" and lines and lines[0].startswith("closeKept"), (heard, typed, hint(p), lines))
                else:
                    check(f"chat, long silence, {case}: it says the words are gone", heard and typed == "" and hint(p).startswith("没能转写，刚才的话没有保留"), (heard, typed, hint(p)))
                    check(f"chat, long silence, {case}: no spoken 「没听到你说话」", not lines, lines)
                    if OUT and reply is None: p.screenshot(path=str(OUT / "chat-not-transcribed.png"))
                check(f"chat, long silence, {case}: no recognizer", sr(p)["made"] == 0, sr(p))
                p.context.close()

            # ---- the practice page: the switch ----
            def begin(p, conv=0):
                p.goto(url + f"/practice?conv={conv}&debug"); p.wait_for_selector("#begin"); silenced(p); p.click("#begin")
                state = "listening" if conv else "idle"
                assert until(p, f"document.body.dataset.state === '{state}' && !!document.querySelector('#primaryBtn:enabled')", 30), "practice didn't start"
            press = lambda p: p.evaluate("document.querySelector('#primaryBtn').click()")
            label = lambda p: p.text_content("#capbtn")
            lit = lambda p: p.evaluate("[document.querySelectorAll('#sayline .w').length, document.querySelectorAll('#sayline .w.lit').length]")
            p = page(); begin(p)
            check("practice: 实时字幕 is off by default, in the microphone row", label(p) == "实时字幕：关" and p.evaluate("!!document.querySelector('#micinfo #convbtn ~ #capbtn')"), label(p))
            press(p); p.wait_for_timeout(700)
            check("practice, off: recording starts no recognizer", p.evaluate("document.body.dataset.state") == "listening" and sr(p)["starts"] == 0, sr(p))
            check("practice, off: the line to repeat is shown plainly", lit(p)[0] == 0 and len(p.text_content("#sayline")) > 10, lit(p))
            p.click("#capbtn"); note = p.text_content("#capnote") if p.is_visible("#capnote") else ""
            check("practice: the click explains first, and nothing has started", "浏览器自带的语音识别" in note and "发给 Google" in note and sr(p)["starts"] == 0 and label(p) == "实时字幕：关", (note, sr(p)))
            if OUT: p.screenshot(path=str(OUT / "practice-note.png"))
            p.click("#capno"); p.wait_for_timeout(300)
            check("practice: 不用 leaves it off", not p.is_visible("#capnote") and sr(p)["starts"] == 0 and label(p) == "实时字幕：关")
            p.click("#capbtn"); p.click("#capyes"); p.wait_for_timeout(600)
            check("practice, on: the recognizer starts in the same turn", label(p) == "实时字幕：开" and sr(p)["running"] == 1, (label(p), sr(p)))
            check("practice, on: the words light up", lit(p)[1] > 0, lit(p))
            n = sr(p)["starts"]; p.click("#capbtn"); now = sr(p); p.wait_for_timeout(1000)
            check("practice, off again: it stops at once", now["running"] == 0 and label(p) == "实时字幕：关", now)
            check("practice, off again: it doesn't come back while still recording", sr(p)["starts"] == n and sr(p)["running"] == 0 and p.evaluate("document.body.dataset.state") == "listening", sr(p))
            check("practice, off again: the line is plain", lit(p)[0] == 0, lit(p))
            p.click("#capbtn"); p.click("#capyes"); p.click("#capbtn"); p.click("#capbtn"); p.click("#capyes"); p.wait_for_timeout(1000)
            check("practice: quick off and on leaves exactly one running", sr(p)["running"] == 1, sr(p))
            begin(p)  # a reload
            check("practice, reloaded: it remembers 开", label(p) == "实时字幕：开", label(p))
            press(p); p.wait_for_timeout(600)
            check("practice, reloaded: the recognizer starts with the recording", sr(p)["running"] == 1, sr(p))
            p.click("#capbtn"); begin(p); press(p); p.wait_for_timeout(600)
            check("practice, reloaded: it remembers 关", label(p) == "实时字幕：关" and sr(p)["starts"] == 0, (label(p), sr(p)))
            p.context.close()
            # two tabs of one browser: off in one is off in the other, also while it is listening
            p = page(); begin(p); p.click("#capbtn"); p.click("#capyes"); press(p); p.wait_for_timeout(600)
            q = page(ctx=p.context); begin(q); before = (label(p), sr(p)["running"], label(q))
            q.click("#capbtn"); p.wait_for_timeout(700)
            check("practice, two tabs: both were on", before == ("实时字幕：开", 1, "实时字幕：开"), before)
            check("practice, two tabs: off in one stops the other", label(p) == "实时字幕：关" and sr(p)["running"] == 0 and p.evaluate("document.body.dataset.state") == "listening", (label(p), sr(p)))
            p.context.close()
            # a recognizer that always fails: a few spaced tries, then off with a word about it; the recording goes on
            p = page("(() => { const P = window.SpeechRecognition.prototype; P.start = function () { __sr.starts++; setTimeout(() => { this.onerror?.({ error: 'network' }); this.onend?.(); }, 5); }; P.stop = function () {}; })();")
            begin(p); p.click("#capbtn"); p.click("#capyes"); press(p); p.wait_for_timeout(2500)
            check("practice, recognition keeps failing: three tries, not a loop", sr(p)["starts"] == 3, sr(p))
            check("practice, recognition keeps failing: it turns off, says so, and keeps recording", label(p) == "实时字幕：关" and "实时字幕现在用不了" in hint(p) and p.evaluate("document.body.dataset.state") == "listening", (label(p), hint(p)))
            p.context.close()
            p = page(vp=(390, 844)); begin(p); p.click("#capbtn")
            check("practice, phone: the note fits", p.evaluate("(() => { const r = document.getElementById('capnote').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth; })()"))
            if OUT: p.screenshot(path=str(OUT / "practice-note-phone.png"), full_page=True)
            p.context.close()

            # ---- practice, captions off: 「还在吗」 follows the voice ----
            p = page(); begin(p); press(p)
            say(p, talk(2) + quiet(6) + talk(18)); p.wait_for_timeout(25_500)
            check("还在吗: not while talking, button mode, 25 s with a 6 s pause", "还在吗" not in hint(p) and p.evaluate("document.body.dataset.state") == "listening", hint(p))
            came = until(p, "document.getElementById('hint').textContent.includes('还在吗')", 26)  # quiet since ~26 s; room noise only
            check("还在吗: it still comes after 20 s of quiet", came, hint(p))
            p.context.close()

            # ---- practice, conversation mode: how long the quiet lasts before a turn ends (from the page's own trace) ----
            def ended(p):
                rows = []; p.on("request", lambda r: r.url.endswith("/api/vadlog") and rows.append(json.loads(r.post_data)))
                begin(p, conv=1); assert until(p, "window.__sp.signal() === 'ml'", 20), "the speech model didn't load"
                p.wait_for_timeout(300); say(p, talk(22))
                p.wait_for_timeout(21_500); seen = (hint(p), p.evaluate("document.body.dataset.state"), len(rows))
                end = time.time() + 12
                while time.time() < end and not rows: p.wait_for_timeout(50)
                return seen, rows[0]["reason"] if rows else None, rows[0]["trace"][-1][4] if rows else None
            p = page(); seen, why, off_ms = ended(p); p.context.close()
            check("还在吗: not while talking for over 20 s, conversation mode", "还在吗" not in seen[0] and seen[1:] == ("listening", 0), seen)
            check("wait, captions off: 3.5 s", why == "auto" and 3300 <= off_ms <= 3600, (why, off_ms))
            p = page("localStorage.setItem('sp_live_caption', '1');"); seen, why, on_ms = ended(p); p.context.close()
            check("wait, captions on and the draft finished: 2.5 s as before", why == "auto" and 2300 <= on_ms <= 2600, (why, on_ms))
            check("no page errors", not errors, errors[:2])
            b.close()
    finally:
        if srv:
            srv.terminate()
            try: srv.wait(10)
            except subprocess.TimeoutExpired: srv.kill()
print("FAILED: " + ", ".join(fails) if fails else "ALL PASS"); sys.exit(1 if fails else 0)
