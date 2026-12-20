"""docs/gohan/67 A2: one spoken practice turn on the real /practice page leaves a turn trace with numbers and no words.
Isolated server on a free port (never 4321), temp HOME and data, the invented project from tests/e2e/fixture_practice.ts,
keys replaced, agents / Google / mail off. Muted Chromium + SILENCE_JS (aborts if system speech is still native), a tone
into a fake microphone, a fake browser recognizer that "hears" a known sentence, speech and transcription stubbed.
PROVES: with 实时字幕 turned on, the page shows the live draft but sends none of it (nor the transcript) to /api/vadlog, and the file on disk has
the trace, the draft's length and whether it ended mid-sentence.
DOES NOT PROVE: a real microphone or the real browser recognizer.
  python3 tests/e2e/practice_vadlog_ui.py
"""
import base64, io, json, math, os, signal, socket, struct, subprocess, sys, tempfile, time, urllib.request, wave
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/e2e"))
from sim_audio import INIT_JS  # SILENCE_JS + the fake microphone

def _alarm(*_): raise TimeoutError("practice_vadlog_ui ran over 2 minutes")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(120)
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"), flush=True)
    if not ok: fails.append(name)

DRAFT = "the purple lighthouse turns recipes into plans because"
TRANSCRIPT = "The crimson windmill turns recipes into plans."
FAKE_SR = """(() => { const SR = class { start() { this.t = setTimeout(() => this.onresult && this.onresult({ resultIndex: 0, results: [Object.assign([{ transcript: %s }], { isFinal: false })] }), 300); }
  stop() { clearTimeout(this.t); } }; window.SpeechRecognition = SR; window.webkitSpeechRecognition = SR; })();""" % json.dumps(DRAFT)

def wav(samples, rate=24000):
    b = io.BytesIO()
    with wave.open(b, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(b"".join(struct.pack("<h", int(s)) for s in samples))
    return b.getvalue()
TONE = wav([9000 * (math.sin(2 * math.pi * 220 * i / 24000) + .6 * math.sin(2 * math.pi * 880 * i / 24000)) for i in range(24000 * 2)])
QUIET = wav([0] * 2400)

with tempfile.TemporaryDirectory(prefix="gohan-vadlog-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve(); srv = None
    try:
        subprocess.run(["npx", "tsx", "tests/e2e/fixture_practice.ts", str(tmp)], cwd=ROOT, check=True, capture_output=True)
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
            p = b.new_context().new_page(); errors, sent = [], []
            p.on("pageerror", lambda e: errors.append(str(e)))
            p.on("request", lambda r: r.url.endswith("/api/vadlog") and sent.append(r.post_data))
            p.add_init_script(INIT_JS); p.add_init_script(FAKE_SR)
            p.route("**/api/tts", lambda r: r.fulfill(status=200, content_type="audio/wav", body=QUIET))
            p.route("**/api/stt*", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"raw_transcript": TRANSCRIPT})))
            p.route("**/api/session/turn", lambda r: r.abort())  # the trace is sent before this; no model call
            p.goto(url + "/practice?conv=0"); p.wait_for_selector("#begin")
            if "[native code]" in p.evaluate("String(window.speechSynthesis.speak)"): raise SystemExit("ABORT: speech not silenced")
            p.click("#begin"); p.wait_for_selector("body[data-state=idle] #primaryBtn:enabled", timeout=30000)
            p.click("#capbtn"); p.click("#capyes")  # 实时字幕 is off by default (67 1a); without it there is no draft to leak
            check("实时字幕 is on", p.text_content("#capbtn") == "实时字幕：开", p.text_content("#capbtn"))
            p.evaluate("document.querySelector('#primaryBtn').click()")  # 开始说
            p.evaluate("b => window.__simSay(b)", base64.b64encode(TONE).decode()); p.wait_for_timeout(400)
            lit = p.evaluate("document.querySelectorAll('#sayline .w.lit').length") or (DRAFT in p.text_content("#interim"))
            check("the fake recognizer's draft reached the page (so there was something to leak)", bool(lit))
            p.evaluate("document.querySelector('#primaryBtn').click()")  # 说完了
            files = []
            for _ in range(50):
                files = list((tmp / "data/vad-logs").glob("*.jsonl"))
                if files: break
                p.wait_for_timeout(100)
            p.wait_for_timeout(500)
            check("one trace was sent", len(sent) == 1, len(sent))
            WORDS = [w for w in (DRAFT + " " + TRANSCRIPT).lower().strip(".").split() if len(w) > 5]
            check("the page sends none of the words", sent and not any(w in sent[0].lower() for w in WORDS), (sent or ["nothing"])[0][:300])
            raw = files[0].read_text() if files else ""
            check("the file holds none of the words", raw and not any(w in raw.lower() for w in WORDS), raw[:300])
            row = json.loads(raw.splitlines()[0]) if raw else {}
            check("the file is named after the session", files and files[0].stem == row.get("sessionId") and files[0].stem.startswith("ses_"), files)
            check("numbers for diagnosis are kept", len(row.get("trace", [])) >= 10 and row.get("draftChars") == len(DRAFT) and row.get("draftMidClause") is True, {k: v for k, v in row.items() if k != "trace"})
            body = {k for k, v in json.loads(sent[0]).items() if v is not None} if sent else set()
            check("the server's list covers every field the page sends", body and body <= set(row), body - set(row))
            check("no page errors", not errors, errors[:2])
            b.close()
    finally:
        if srv:
            srv.terminate()
            try: srv.wait(10)
            except subprocess.TimeoutExpired: srv.kill()
print("FAILED: " + ", ".join(fails) if fails else "ALL PASS"); sys.exit(1 if fails else 0)
