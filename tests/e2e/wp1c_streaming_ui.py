"""WP1c: streaming speech in a real browser with a real AudioContext, against the real provider and player. Only /api/tts is
stubbed, and everything reaching the speakers goes through zero gain, so it is silent. Unit tests use a fake context and
fake timers, which can't catch browser-only failures such as an "Illegal invocation".
  python3 tests/e2e/wp1c_streaming_ui.py <out-dir>"""
import functools, http.server, json, sys, threading, time
from pathlib import Path
from playwright.sync_api import sync_playwright
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/e2e"))
from wp1c_voice_chain_silence import SILENT

PAGE = b"""<!doctype html><meta charset=utf-8><script type=module>
import { CloudTtsProvider } from '/voice.js';
window.spoken = [];
window.tts = new CloudTtsProvider({ speak: async (t) => { window.spoken.push(t); }, cancel() {} });
window.events = [];
window.onAudio = 0;
window.tts.onAudio = (a) => { window.onAudio++; window.player = a; };
window.run = (text) => { window.events = []; window.spoken = []; window.finished = false; window.t0 = performance.now(); window.first = null;
  return window.tts.speakAll([text], (e) => { window.events.push(e); if (e === 'cloud_start') window.first = performance.now() - window.t0; }).then(() => { window.finished = true; }); };
window.ready = true;
</script>"""
PCM = (b"\x10\x27\xf0\xd8" * 36000)  # a square wave's bytes: three seconds of 24 kHz samples, inaudible through zero gain
FIRST = 48000  # one second: enough to begin playing and for its clock to move

class Handler(http.server.SimpleHTTPRequestHandler):
    mode = "ok"
    requests = []
    def log_message(self, *a): pass
    def do_GET(self):
        if self.path == "/": self.send_response(200); self.send_header("content-type", "text/html"); self.end_headers(); self.wfile.write(PAGE); return
        super().do_GET()
    def do_POST(self):
        Handler.requests.append(json.loads(self.rfile.read(int(self.headers["content-length"]))))
        m = Handler.mode
        if m == "refused": self.send_response(502); self.end_headers(); self.wfile.write(b"{}"); return
        self.send_response(200); self.send_header("content-type", "audio/pcm;rate=24000"); self.end_headers()
        try:
            if m == "die-early": self.connection.close(); return
            self.wfile.write(PCM[:FIRST]); self.wfile.flush()
            if m == "die-late": time.sleep(0.5); self.connection.close(); return
            if m == "slow": time.sleep(1.2)  # the download is far from over when the sound should begin
            self.wfile.write(PCM[FIRST:]); self.wfile.flush()
        except OSError: pass

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler, directory=str(ROOT / "src/web")))
threading.Thread(target=server.serve_forever, daemon=True).start()
url = f"http://127.0.0.1:{server.server_port}/"
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""), flush=True)
    if not ok: fails.append(name)
try:
    with sync_playwright() as pw:
        b = pw.chromium.launch(args=["--mute-audio", "--autoplay-policy=no-user-gesture-required"])
        page = b.new_page(); errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.add_init_script(SILENT)
        page.goto(url); page.wait_for_function("window.ready === true")
        assert page.evaluate("window.__silentReady === true"), "not silenced: refusing to play anything"

        def start(mode):
            Handler.mode = mode; Handler.requests.clear()
            page.evaluate("() => { window.run('你好'); }")
        def finished(ms=8000):
            page.wait_for_function("window.finished === true", timeout=ms)

        start("slow")
        page.wait_for_function("window.first !== null", timeout=5000)
        first = page.evaluate("window.first")
        check("sound starts while the download is still going", first < 1000 and "cloud_fetch_end" not in page.evaluate("window.events"), f"{first:.0f} ms, download takes over 1200 ms")
        check("the request asks for a stream", Handler.requests[0].get("stream") is True)
        check("the caption clock gets an audio-like object", page.evaluate("window.onAudio") >= 1 and page.evaluate("typeof window.player.currentTime === 'number'"))
        t = page.evaluate("window.player.currentTime"); page.wait_for_timeout(200)
        check("its clock moves", page.evaluate("window.player.currentTime") > t)
        check("duration is unknown while streaming", page.evaluate("window.player.duration === Infinity"))
        finished()
        ev = page.evaluate("window.events")
        check("events in order", ev == ["cloud_fetch_start", "cloud_start", "cloud_fetch_end", "cloud_end"], str(ev))
        check("no second voice", page.evaluate("window.spoken.length") == 0)
        check("really through zero gain", page.evaluate("(window.__muted || 0) > 0"))

        start("refused"); finished()
        check("a refused request falls back", page.evaluate("window.spoken") == ["你好"])
        start("die-early"); finished()
        check("dying before any audio falls back", page.evaluate("window.spoken") == ["你好"], str(page.evaluate("window.events")))
        start("die-late"); finished()
        check("dying after sound began doesn't say it twice", page.evaluate("window.spoken.length") == 0, str(page.evaluate("window.events")))

        start("slow")
        page.wait_for_function("window.first !== null", timeout=5000)
        page.evaluate("window.tts.cancel()")
        finished(2000)
        check("Stop ends it at once and doesn't fall back", page.evaluate("window.spoken.length") == 0)
        check("no page errors", not errors, str(errors[:2]))
        b.close()
finally:
    server.shutdown(); server.server_close()
print("ALL PASS" if not fails else f"FAILED: {fails}")
print("Evidence: real Web Audio timing, through zero gain. Not a real speaker, nor the real TTS service.")
sys.exit(1 if fails else 0)
