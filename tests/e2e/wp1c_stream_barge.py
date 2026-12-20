"""WP1c speak-while-writing (docs/gohan/15 §4, first row): the author speaks over a streamed turn while the model is still
writing. Real page, real server (REPLY_STREAM=1), real barge-in detection through Chromium's fake microphone; the model is
a fake streaming API on localhost (ANTHROPIC_BASE_URL) that holds its last words until the barge-in has happened, so the
old turn's final arrives WHILE the author is still talking. STT and speech are stubbed. No key, no cost. Silent:
--mute-audio, SILENCE_JS and SILENT; aborts before any turn if the system's own speech is still in place.
PROVES: listening starts at the barge-in (not when the old turn ends); the old turn's late final neither speaks nor
restarts the recording, so the interruption reaches STT and goes out as the next turn, which is answered.
DOES NOT PROVE: a real room, echo, speaker or model.
  python3 tests/e2e/wp1c_stream_barge.py <out-dir>"""
import json, os, socket, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wp1c_voice_chain_silence import SILENT
from sim_audio import SILENCE_JS
ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
WORDS = "等一下等一下，我们先不讲这个了"
BARGED = threading.Event()   # set by the test once the page has detected the barge-in
MODEL = {"done": [], "requests": []}
PCM_LONG = b"\x10\x07\xf0\xf8" * (12000 * 80)
PCM_SHORT = b"\x10\x07\xf0\xf8" * 1200

class FakeModel(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def handle(self):
        try: super().handle()
        except (BrokenPipeError, ConnectionResetError): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        if not self.path.startswith("/v1/messages") or "count_tokens" in self.path: self.send_response(404); self.end_headers(); return
        last = body["messages"][-1]["content"]
        said = last if isinstance(last, str) else "".join(b.get("text", "") for b in last if b.get("type") == "text")
        MODEL["requests"].append(said)
        story = "故事" in said
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        def ev(t, d): self.wfile.write(f"event: {t}\ndata: {json.dumps({'type': t, **d}, ensure_ascii=False)}\n\n".encode()); self.wfile.flush()
        ev("message_start", {"message": {"id": "msg_fake", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 1}}})
        ev("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
        if story:
            ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "从前有个小镇。"}})
            time.sleep(0.3)
            ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "镇口有一家钟表铺。"}})
            BARGED.wait(60); time.sleep(0.5)  # the author is still talking when this turn ends
            ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "店主是位老人。"}})
        else:
            ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "好的，先不讲了。"}})
        ev("content_block_stop", {"index": 0})
        ev("message_delta", {"delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 20}})
        ev("message_stop", {})
        MODEL["done"].append((said, time.time()))

fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""), flush=True)
    if not ok: fails.append(name)
def run(*c): subprocess.run(c, check=True, capture_output=True, timeout=60)
def free_port():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]

model = ThreadingHTTPServer(("127.0.0.1", free_port()), FakeModel)
threading.Thread(target=model.serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory(prefix="gohan-stream-barge-", dir="/tmp") as tmp:
    aiff, wav = f"{tmp}/s.aiff", f"{tmp}/late.wav"
    run("/usr/bin/say", "-v", "Tingting", "-o", aiff, WORDS)  # written to a file, never played
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "8", "-i", "anullsrc=r=48000:cl=mono", "-i", aiff, "-f", "lavfi", "-t", "40", "-i", "anullsrc=r=48000:cl=mono",
        "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=mono[s];[0:a][s][2:a]concat=n=3:v=0:a=1", "-c:a", "pcm_s16le", wav)
    port = free_port(); assert port != 4321
    env = {k: v for k, v in os.environ.items() if not k.startswith("SP_") and not k.endswith("_API_KEY") and k not in ("REPLY_STREAM", "ANTHROPIC_BASE_URL")}
    env.update({"HOME": f"{tmp}/home", "PORT": str(port), "SP_DATA_DIR": f"{tmp}/data", "CLAUDE_PROJECTS_DIR": f"{tmp}/n", "REPO_PATH": f"{tmp}/m", "REPLY_STREAM": "1",
                "ANTHROPIC_API_KEY": "fake-key-for-test", "OPENAI_API_KEY": "disabled-for-test", "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{model.server_address[1]}",
                "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": f"{tmp}/docs", "MODEL_HEDGE_MS": "60000"})
    os.makedirs(f"{tmp}/data"); os.makedirs(f"{tmp}/home")
    srv = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=open(OUT / "server.log", "w"), stderr=subprocess.STDOUT)
    try:
        for _ in range(60):
            try:
                with socket.create_connection(("127.0.0.1", port), 0.5): break
            except OSError: time.sleep(0.5)
        with sync_playwright() as pw:
            b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={wav}", "--autoplay-policy=no-user-gesture-required"])
            ctx = b.new_context(permissions=["microphone"]); page = ctx.new_page()
            page.add_init_script(SILENCE_JS); page.add_init_script(SILENT)
            page.add_init_script("""(() => { class Fake { start() {} stop() { setTimeout(() => this.onend?.(), 0); } abort() { this.stop(); } } window.webkitSpeechRecognition = window.SpeechRecognition = Fake; })();""")
            seen = {"stt": [], "turns": [], "tts": [], "errors": []}
            page.on("pageerror", lambda e: seen["errors"].append(str(e)))
            def tts(route):
                text = json.loads(route.request.post_data or "{}").get("text", "")
                seen["tts"].append(text)
                route.fulfill(status=200, content_type="audio/pcm;rate=24000", body=PCM_LONG if "小镇" in text else PCM_SHORT)
            def stt(route):
                seen["stt"].append(len(route.request.post_data_buffer or b""))
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"raw_transcript": WORDS}))
            ctx.route("**/api/tts", tts); ctx.route("**/api/stt*", stt)
            page.on("request", lambda r: seen["turns"].append(json.loads(r.post_data or "{}").get("text")) if r.url.endswith("/api/assistant/turn") else None)
            page.goto(f"http://127.0.0.1:{port}/?debug"); page.wait_for_timeout(1500)
            if "[native code]" in page.evaluate("String(window.speechSynthesis.speak)"): raise SystemExit("ABORT: speech not silenced")
            page.click("#startBtn")
            for _ in range(60):
                if page.evaluate("window.__as.state()") == "listening": break
                page.wait_for_timeout(100)
            page.evaluate("t => { window.__as.ask(t); }", "讲个长故事")
            barged_at = None
            for _ in range(300):
                if page.evaluate("window.__as.voiceTiming().rows.some((r) => r.outcome === 'stopped')"): barged_at = time.time(); break
                page.wait_for_timeout(50)
            state_after = page.evaluate("window.__as.state()") if barged_at else None
            story_done_before = any("故事" in s for s, _ in MODEL["done"])
            BARGED.set()
            check("barge-in: the streamed reply was interrupted while the model was still writing", bool(barged_at) and not story_done_before)
            check("barge-in: listening at once, not when the old turn ends", state_after == "listening", str(state_after))
            for _ in range(300):
                if WORDS in seen["turns"] and any("好的，先不讲了" in t for t in seen["tts"]): break
                page.wait_for_timeout(100)
            story_end = next((t for s, t in MODEL["done"] if "故事" in s), None)
            check("barge-in: the old turn's final arrived while the author was still talking", bool(story_end and barged_at) and story_end - barged_at < 1.5, f"{(story_end or 0) - (barged_at or 0):.2f} s after the barge-in")
            check("barge-in: the interruption went to STT once and out as the next turn", len(seen["stt"]) == 1 and seen["turns"] == ["讲个长故事", WORDS], f"stt {seen['stt']} turns {seen['turns']}")
            check("barge-in: the old turn said nothing more after the interruption", not any("店主" in t for t in seen["tts"]), str(seen["tts"]))
            check("barge-in: the new turn was answered", any("好的，先不讲了" in t for t in seen["tts"]), str(seen["tts"]))
            page.screenshot(path=str(OUT / "after-barge.png"))
            check("barge-in: no page errors", not seen["errors"], str(seen["errors"][:1]))
            b.close()
    finally:
        BARGED.set()
        srv.terminate()
        try: srv.wait(5)
        except subprocess.TimeoutExpired: srv.kill()
        model.shutdown()
print("ALL PASS" if not fails else f"FAILED: {fails}")
print("Evidence: a file through a fake microphone, a fake streaming model, stubbed STT/speech; silent. Not a real room, speaker or model.")
sys.exit(1 if fails else 0)
