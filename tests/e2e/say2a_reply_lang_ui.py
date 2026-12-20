"""① 说 2a (docs/gohan/59 §5.1): the reply-language label at the bottom left of the conversation page.
  python3 tests/e2e/say2a_reply_lang_ui.py [screenshot dir]
Isolated server: temporary HOME and SP_DATA_DIR (holding a made-up saved 英文, as an earlier run would leave it), a free
port (never 4321), GOHAN_FAKE_LAUNCHD, no keys, agents / Google / mail off. Muted Chromium with SILENCE_JS + SILENT (24 §2);
/api/assistant/turn and /api/tts are mocked in the browser, so no model, speech or paid call is made; nothing uses the mic.
PROVES: after a (fresh) start the page shows 「回复：英文」 from the saved setting and the system voice is set to en-US; a
turn whose result says replyLang "zh" changes the label to 「回复：中文」 right away and the system voice back to unset, then
"follow" → 「回复：跟着我」; the label stays inside the window and clear of the dial and the controls at 1280×720, 900×700
and 390×844, in 只说 and 看文字.
DOES NOT PROVE: that a real model calls set_reply_language (tests/sayReplyLang.test.ts covers the server side with a fake
model; the real model is the paid evaluation at the end of step 2), how the system voice sounds, or a real microphone.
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
def _alarm(*_): raise Watchdog("say2a_reply_lang_ui ran over 5 minutes — stopped (the server is cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(300)

OVERLAP = """() => {
  const r = document.getElementById('replyLang').getBoundingClientRect();
  const hit = (b) => b.width && b.height && r.left < b.right && b.left < r.right && r.top < b.bottom && b.top < r.bottom;
  const boxes = [document.getElementById('core'), ...[...document.querySelectorAll('#controls > *')].filter((e) => !e.hidden && getComputedStyle(e).visibility !== 'hidden')];
  return { inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.width > 0,
           hits: boxes.filter((b) => hit(b.getBoundingClientRect())).map((b) => b.id || b.className), text: document.getElementById('replyLang').textContent };
}"""

tmp = Path(tempfile.mkdtemp(prefix="gohan-say2a-"))
fake = Path(tempfile.mkdtemp(prefix="gohan-say2a-launchd-"))
try:
    home, data = tmp / "home", tmp / "data"
    home.mkdir(); data.mkdir()
    (data / "reply-language.json").write_text(json.dumps({"mode": "en", "at": "2030-01-01T00:00:00.000Z"}))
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
                errors, turns, next_lang = [], [], ["zh", "follow"]
                def on_turn(r):
                    turns.append(json.loads(r.request.post_data or "{}").get("text"))
                    r.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "好的。", "show": None, "sessionId": "s1", "replyLang": next_lang.pop(0)}))
                def page(w, h):
                    ctx = browser.new_context(viewport={"width": w, "height": h})
                    ctx.route("**/api/assistant/turn", on_turn)
                    ctx.route("**/api/tts", lambda r: r.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x00" * int(24000 * 2 * 0.2)))
                    p = ctx.new_page()
                    p.add_init_script(SILENCE_JS); p.add_init_script(SILENT)
                    p.on("pageerror", lambda e: errors.append(str(e)))
                    p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
                    if p.evaluate("String(window.speechSynthesis?.speak).includes('[native code]')"):
                        raise SystemExit("speech is still the system's own — not silenced; aborting")
                    return ctx, p

                ctx, p = page(1280, 720)
                check("after a start the saved 英文 shows", until(p, "document.getElementById('replyLang').textContent === '回复：英文'"), p.evaluate("document.getElementById('replyLang').textContent"))
                check("the system voice is set to en-US", p.evaluate("window.__as.replyLang().systemVoiceLang") == "en-US", str(p.evaluate("window.__as.replyLang()")))
                if OUT: p.screenshot(path=str(OUT / "1280-en.png"))
                p.fill("#typeInput", "说中文吧"); p.press("#typeInput", "Enter")
                check("a switch in the result shows at once: 回复：中文", until(p, "document.getElementById('replyLang').textContent === '回复：中文'"), p.evaluate("document.getElementById('replyLang').textContent"))
                check("the system voice is unset again (as before 2a)", p.evaluate("window.__as.replyLang().systemVoiceLang") == "", str(p.evaluate("window.__as.replyLang()")))
                until(p, "window.__as.state() !== 'speaking' && window.__as.state() !== 'thinking'", 8)
                p.fill("#typeInput", "跟着我说"); p.press("#typeInput", "Enter")
                check("follow → 回复：跟着我", until(p, "document.getElementById('replyLang').textContent === '回复：跟着我'"), p.evaluate("document.getElementById('replyLang').textContent"))
                check("two turns went to the (mocked) model", turns == ["说中文吧", "跟着我说"], str(turns))
                ctx.close()

                for (w, h) in [(1280, 720), (900, 700), (390, 844)]:
                    for view in ["voice", "text"]:
                        ctx, p = page(w, h)
                        until(p, "document.getElementById('replyLang').textContent === '回复：英文'")
                        if view == "text": p.click(f"#viewToggle button[data-view='text']"); p.wait_for_timeout(900)
                        o = p.evaluate(OVERLAP)
                        check(f"{w}×{h} {view}: the label is in the window and clear of the dial and the controls", o["inside"] and not o["hits"], str(o))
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
