"""① 说 2c (docs/gohan/59 §7): 「英文陪练中」 next to the reply-language label while English chat practice is on.
  python3 tests/e2e/say2c_chat_practice_ui.py [screenshot dir]
Isolated server: temporary HOME and SP_DATA_DIR, a free port (never 4321), GOHAN_FAKE_LAUNCHD, no keys, agents / Google /
mail off. Muted Chromium with SILENCE_JS + SILENT (24 §2); /api/assistant/turn and /api/tts are mocked in the browser, so no
model, speech or paid call is made; nothing uses the mic.
PROVES: a fresh page shows no practice tag; a turn result with chatPractice: true shows 「英文陪练中」 at once, the reply label
itself stays 「回复：跟着我」; a later result without it hides the tag; after a reload the page asks /api/reply-language with
its session and shows the tag when the answer says so (the answer is mocked here — the server side is
tests/sayChatPractice.test.ts); the label + tag stay inside the window and clear of the dial and the controls at 1280×720,
900×700 and 390×844, in 只说 and 看文字; no page errors. Follow-up (coordinator 12-08): while practice is on the system
voice is en-US, after it ends back to unset (跟着我), and the page's /api/tts requests carry its
session (the server looks practice up from it — tests/sayChatPractice.test.ts).
DOES NOT PROVE: that a real model starts / ends practice at the right words, how the replies sound, or a real microphone.
"""
import json
import os
from pathlib import Path
import shutil
import signal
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
from wp1c_voice_chain_silence import SILENT  # noqa: E402

OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else None
if OUT: OUT.mkdir(parents=True, exist_ok=True)
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"), flush=True)
    fails += 0 if ok else 1
def until(p, js, t=10):
    end = time.time() + t
    while time.time() < end:
        if p.evaluate(js): return True
        time.sleep(0.1)
    return False

class Watchdog(Exception): pass
def _alarm(*_): raise Watchdog("say2c_chat_practice_ui ran over 5 minutes — stopped (the server is cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(300)

OVERLAP = """() => {
  const r = document.getElementById('langBar').getBoundingClientRect();
  const hit = (b) => b.width && b.height && r.left < b.right && b.left < r.right && r.top < b.bottom && b.top < r.bottom;
  const boxes = [document.getElementById('core'), ...[...document.querySelectorAll('#controls > *')].filter((e) => !e.hidden && getComputedStyle(e).visibility !== 'hidden')];
  return { inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.width > 0,
           hits: boxes.filter((b) => hit(b.getBoundingClientRect())).map((b) => b.id || b.className), text: document.getElementById('langBar').innerText };
}"""
TAG = "(() => { const e = document.getElementById('chatPractice'); return e && !e.hidden && e.getBoundingClientRect().width > 0 ? e.textContent : ''; })()"

tmp = Path(tempfile.mkdtemp(prefix="gohan-say2c-"))
fake = Path(tempfile.mkdtemp(prefix="gohan-say2c-launchd-"))
try:
    home, data = tmp / "home", tmp / "data"
    home.mkdir(); data.mkdir()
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
                browser = pw.chromium.launch(args=["--mute-audio", "--autoplay-policy=no-user-gesture-required"])
                errors, turns, results, lang_asks, tts_bodies = [], [], [{"chatPractice": True}, {}], [], []
                def on_turn(r):
                    turns.append(json.loads(r.request.post_data or "{}").get("text"))
                    r.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "Sure.", "show": None, "sessionId": "s1", **results.pop(0)}))
                def page(w, h, practice_on_reload=False):
                    ctx = browser.new_context(viewport={"width": w, "height": h})
                    ctx.route("**/api/assistant/turn", on_turn)
                    def on_tts(r):
                        tts_bodies.append(json.loads(r.request.post_data or "{}"))
                        r.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x00" * int(24000 * 2 * 0.2))
                    ctx.route("**/api/tts", on_tts)
                    if practice_on_reload:
                        ctx.add_init_script("sessionStorage.setItem('sp_session', 's1')")
                        def on_lang(r):
                            lang_asks.append(r.request.url)
                            r.fulfill(status=200, content_type="application/json", body=json.dumps({"mode": "follow", "label": "跟着我", "speechLang": "zh-CN", "chatPractice": True}))
                        ctx.route("**/api/reply-language*", on_lang)
                    p = ctx.new_page()
                    p.add_init_script(SILENCE_JS); p.add_init_script(SILENT)
                    p.on("pageerror", lambda e: errors.append(str(e)))
                    p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                    if p.evaluate("String(window.speechSynthesis?.speak).includes('[native code]')"):
                        raise SystemExit("speech is still the system's own — not silenced; aborting")
                    return ctx, p

                ctx, p = page(1280, 720)
                until(p, "document.getElementById('replyLang').textContent === '回复：跟着我'")
                p.wait_for_timeout(300)
                check("a fresh page: no practice tag", p.evaluate(TAG) == "", p.evaluate(TAG))
                p.fill("#typeInput", "陪我练练英语"); p.press("#typeInput", "Enter")
                check("chatPractice: true → 英文陪练中 shows at once", until(p, TAG + " === '英文陪练中'"), p.evaluate(TAG))
                check("the reply label itself is unchanged", p.evaluate("document.getElementById('replyLang').textContent") == "回复：跟着我", p.evaluate("document.getElementById('replyLang').textContent"))
                check("the debug hook sees it", p.evaluate("window.__as.replyLang().chatPractice") == "英文陪练中", str(p.evaluate("window.__as.replyLang()")))
                check("during practice the system voice is en-US", p.evaluate("window.__as.replyLang().systemVoiceLang") == "en-US", str(p.evaluate("window.__as.replyLang()")))
                end = time.time() + 8
                while time.time() < end and not tts_bodies: time.sleep(0.1)
                check("the reply's /api/tts request carries the session", bool(tts_bodies) and all(b.get("session") == "s1" for b in tts_bodies) and all("lang" not in b for b in tts_bodies), str(tts_bodies))
                if OUT: p.screenshot(path=str(OUT / "1280-practice.png"))
                until(p, "window.__as.state() !== 'speaking' && window.__as.state() !== 'thinking'", 8)
                p.fill("#typeInput", "练完了"); p.press("#typeInput", "Enter")
                check("a result without it → the tag is gone", until(p, TAG + " === ''"), p.evaluate(TAG))
                check("after practice the system voice is unset again (跟着我)", p.evaluate("window.__as.replyLang().systemVoiceLang") == "", str(p.evaluate("window.__as.replyLang()")))
                check("two turns went to the (mocked) model", turns == ["陪我练练英语", "练完了"], str(turns))
                ctx.close()

                ctx, p = page(1280, 720, practice_on_reload=True)
                check("after a reload the tag comes back from /api/reply-language", until(p, TAG + " === '英文陪练中'"), p.evaluate(TAG))
                check("the page asked with its session", any("session=s1" in u for u in lang_asks), str(lang_asks))
                ctx.close()

                for (w, h) in [(1280, 720), (900, 700), (390, 844)]:
                    for view in ["voice", "text"]:
                        ctx, p = page(w, h, practice_on_reload=True)
                        until(p, TAG + " === '英文陪练中'")
                        if view == "text": p.click(f"#viewToggle button[data-view='text']"); p.wait_for_timeout(900)
                        o = p.evaluate(OVERLAP)
                        check(f"{w}×{h} {view}: label + tag in the window and clear of the dial and the controls", o["inside"] and not o["hits"] and "英文陪练中" in o["text"], str(o))
                        if OUT: p.screenshot(path=str(OUT / f"{w}x{h}-{view}.png"))
                        ctx.close()
                check("no page errors", not errors, str(errors[:3]))
                browser.close()
        finally:
            proc.terminate(); proc.wait(timeout=10)
finally:
    shutil.rmtree(tmp, ignore_errors=True); shutil.rmtree(fake, ignore_errors=True)
print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
