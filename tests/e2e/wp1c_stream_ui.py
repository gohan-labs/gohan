"""WP1c speak-while-writing (docs/gohan/15 §3, §6 step 3) on the real page and the real server, silently.
A fake Messages API on localhost streams the model's text slowly (ANTHROPIC_BASE_URL points the server at it: no key, no
cost); the isolated server runs with REPLY_STREAM=1 (temporary HOME and data, keys removed, SP_* off, a free port, never
4321); /api/tts is stubbed in the browser. Silent: --mute-audio, SILENCE_JS and SILENT; it aborts before any turn if the
system's own speech is still in place.
PROVES: the first sentence is sent to speech before the model has finished; later sentences go merged; the caption ends
on the whole reply; a refusal after a sentence strikes it through and says the refusal; Stop silences a streamed turn;
a speech failure falls back without hanging; with the switch off the page gets the plain JSON reply as before.
Screenshots at three sizes. DOES NOT PROVE: how it sounds (gaps, intonation), a real model's timing, a real speaker.
  python3 tests/e2e/wp1c_stream_ui.py <out-dir>"""
import json, os, socket, subprocess, sys, tempfile, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wp1c_voice_chain_silence import SILENT
from sim_audio import SILENCE_JS
ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)

LONG = ["长城很长。", "它建了两千多年。", "最东边在山海关。", "最西边在嘉峪关。"]
CHUNKS = ["长城很长。", "它建了两千多年。最东边在山海关。", "最西边在嘉峪关。"]  # two sentences arrive together
SENT_GAP = 0.8  # seconds between the fake model's chunks
MODEL_DONE = []  # when the fake model wrote its last word (time.time())

class FakeModel(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def handle(self):
        try: super().handle()
        except (BrokenPipeError, ConnectionResetError): pass  # Stop: the server hung up on the stream, as it should
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        if not self.path.startswith("/v1/messages") or self.path.startswith("/v1/messages/count"):
            self.send_response(404); self.end_headers(); return
        last = body["messages"][-1]["content"]
        said = last if isinstance(last, str) else "".join(b.get("text", "") for b in last if b.get("type") == "text")
        refuse = "拒绝" in said
        parts = ["好的。", "不过"] if refuse else CHUNKS
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("connection", "close"); self.end_headers()
        def ev(t, d):
            self.wfile.write(f"event: {t}\ndata: {json.dumps({'type': t, **d}, ensure_ascii=False)}\n\n".encode()); self.wfile.flush()
        ev("message_start", {"message": {"id": "msg_fake", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 10, "output_tokens": 1}}})
        ev("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
        for i, p in enumerate(parts):
            if i: time.sleep(SENT_GAP)
            ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": p}})
        ev("content_block_stop", {"index": 0})
        ev("message_delta", {"delta": {"stop_reason": "refusal" if refuse else "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 40}})
        ev("message_stop", {})
        MODEL_DONE.append(time.time())

def free_port():
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); return s.getsockname()[1]

fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""), flush=True)
    if not ok: fails.append(name)

def server(tmp, stream_on, model_port):
    port = free_port(); assert port != 4321
    env = {k: v for k, v in os.environ.items() if not k.startswith("SP_") and not k.endswith("_API_KEY") and k not in ("REPLY_STREAM", "ANTHROPIC_BASE_URL")}
    env.update({"HOME": f"{tmp}/home", "PORT": str(port), "SP_DATA_DIR": f"{tmp}/data", "CLAUDE_PROJECTS_DIR": f"{tmp}/n", "REPO_PATH": f"{tmp}/m",
                "ANTHROPIC_API_KEY": "fake-key-for-test", "OPENAI_API_KEY": "disabled-for-test", "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{model_port}",
                "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": f"{tmp}/docs", "MODEL_HEDGE_MS": "30000"})
    if stream_on: env["REPLY_STREAM"] = "1"
    os.makedirs(f"{tmp}/data", exist_ok=True); os.makedirs(f"{tmp}/home", exist_ok=True)
    p = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=open(OUT / f"server-{'on' if stream_on else 'off'}.log", "w"), stderr=subprocess.STDOUT)
    for _ in range(60):
        try:
            with socket.create_connection(("127.0.0.1", port), 0.5): break
        except OSError: time.sleep(0.5)
    return p, f"http://127.0.0.1:{port}"

model = ThreadingHTTPServer(("127.0.0.1", free_port()), FakeModel)
threading.Thread(target=model.serve_forever, daemon=True).start()
procs = []
with tempfile.TemporaryDirectory(prefix="gohan-stream-ui-", dir="/tmp") as tmp:
    try:
        on, url_on = server(f"{tmp}/on", True, model.server_address[1]); procs.append(on)
        off, url_off = server(f"{tmp}/off", False, model.server_address[1]); procs.append(off)
        with sync_playwright() as pw:
            b = pw.chromium.launch(args=["--mute-audio", "--autoplay-policy=no-user-gesture-required"])
            def page_at(url, vw=1440, vh=900, tts_fail=False, long_pcm=False):
                ctx = b.new_context(viewport={"width": vw, "height": vh}); page = ctx.new_page()
                page.add_init_script(SILENCE_JS); page.add_init_script(SILENT)
                # audio sources still playing (Stop must leave none, however the reply was being read)
                page.add_init_script("(() => { window.__live = 0; const st = AudioBufferSourceNode.prototype.start; AudioBufferSourceNode.prototype.start = function (...a) { window.__live++; this.addEventListener('ended', () => { if (!this.__gone) { this.__gone = true; window.__live--; } }); return st.apply(this, a); }; })();")
                # the last caption that finished (listen() without a microphone replaces the centre caption right after)
                page.add_init_script("""document.addEventListener('DOMContentLoaded', () => { window.__caps = []; const o = new MutationObserver((ms) => { for (const m of ms) { const el = m.target; if (m.type === 'childList' && (el.id === 'sText' || el.id === 'cText') && m.addedNodes.length) { const box = document.createElement('div'); for (const n of m.addedNodes) box.append(n.cloneNode(true)); window.__caps.push({ text: box.textContent, html: box.innerHTML }); } } }); o.observe(document.body, { subtree: true, childList: true }); });""")
                rec = {"tts": [], "turn_done": None, "turn_type": None, "errors": []}
                page.on("pageerror", lambda e: rec["errors"].append(str(e)))
                def tts(route):
                    rec["tts"].append((time.time(), json.loads(route.request.post_data or "{}").get("text", "")))
                    if tts_fail: route.fulfill(status=503, body="{}")
                    else: route.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x10\x07\xf0\xf8" * (12000 * 20 if long_pcm else 6000))
                ctx.route("**/api/tts", tts)
                def resp(r):
                    if r.url.endswith("/api/assistant/turn"): rec["turn_type"] = r.headers.get("content-type")
                page.on("response", resp)
                page.goto(url + "/?debug"); page.wait_for_timeout(800)
                if "[native code]" in page.evaluate("String(window.speechSynthesis.speak)"): raise SystemExit("ABORT: speech not silenced")
                return ctx, page, rec
            def caption(page, whole=None):
                caps = page.evaluate("window.__caps || []")
                if whole is not None: return next((c for c in caps if c["text"] == whole), caps[-1] if caps else {"text": "", "html": ""})
                caps = [c for c in caps if "开始对话" not in c["text"] and "正在听" not in c["text"]]
                return caps[-1] if caps else {"text": "", "html": ""}
            sr = lambda page: page.evaluate("document.getElementById('srReply').textContent")
            def wait_idle(page, rec, secs=25):
                n0 = len(MODEL_DONE)
                end = time.time() + secs
                while time.time() < end:
                    page.wait_for_timeout(200)
                    if len(MODEL_DONE) > n0 and page.evaluate("window.__as.state()") != "speaking" and sr(page):
                        rec["turn_done"] = MODEL_DONE[-1]; return True
                return False
            # 1) streamed: speech starts before the model is done
            for vw, vh, tag in [(1440, 900, "desktop"), (1024, 768, "tablet"), (390, 844, "phone")]:
                ctx, page, rec = page_at(url_on, vw, vh)
                t0 = time.time()
                page.evaluate("void window.__as.ask('讲讲长城')")
                page.wait_for_timeout(int(SENT_GAP * 1000 * 1.6))
                page.screenshot(path=str(OUT / f"stream-mid-{tag}.png"))  # the caption growing while the model still writes
                ok = wait_idle(page, rec)
                cap = caption(page, "".join(LONG))
                page.screenshot(path=str(OUT / f"stream-end-{tag}.png"))
                if tag == "desktop":
                    check("streamed: the turn finished and the page went back to listening/idle", ok, page.evaluate("window.__as.state()"))
                    check("streamed: the server answered in NDJSON", "ndjson" in (rec["turn_type"] or ""), str(rec["turn_type"]))
                    first = rec["tts"][0] if rec["tts"] else None
                    check("streamed: the first sentence went to speech alone", bool(first) and first[1] == LONG[0], str(first and first[1]))
                    lead = (rec["turn_done"] - first[0]) if first and rec["turn_done"] else -1
                    # a sentence counts as written once the next text arrives (~1 gap); the model ends ~2 gaps in
                    check("streamed: speech began while the model was still writing", lead > SENT_GAP * 0.5, f"first speech request {lead:.2f} s before the model's last word")
                    print("  speech requests:", [t for _, t in rec["tts"]], "(merging itself: tests/wp1cStreamSpeech.test.ts)")
                    check("streamed: every sentence spoken exactly once, in order", "".join(t for _, t in rec["tts"]) == "".join(LONG), "".join(t for _, t in rec["tts"]))
                check(f"streamed ({tag}): the caption reaches the whole reply; the screen-reader reply is whole", cap["text"] == "".join(LONG) and sr(page) == "".join(LONG), f"{cap['text']} / {sr(page)}")
                check(f"streamed ({tag}): no page errors", not rec["errors"], str(rec["errors"][:1]))
                ctx.close()
            # 2) a refusal after a sentence: struck through, the refusal said
            ctx, page, rec = page_at(url_on)
            page.evaluate("void window.__as.ask('拒绝这个')")
            for _ in range(60):  # screenshot while the struck-through sentence is on screen
                if page.evaluate("!!document.querySelector('#cText del.voided, #sText del.voided')"): page.wait_for_timeout(300); page.screenshot(path=str(OUT / "refusal.png")); rec["prev"] = page.evaluate("document.getElementById('cPrev').textContent"); break
                page.wait_for_timeout(100)
            wait_idle(page, rec)
            cap = caption(page)
            check("refusal: the author's line stays above it", rec.get("prev") == "你：拒绝这个", str(rec.get("prev")))
            check("refusal: the sentence already said is struck through", '<del class="voided">好的。</del>' in cap["html"], cap["html"][:120])
            check("refusal: the refusal is said and shown", "这个我没法帮你。" in cap["text"] and any("这个我没法帮你" in t for _, t in rec["tts"]), str([t for _, t in rec["tts"]]))
            check("refusal: no page errors", not rec["errors"], str(rec["errors"][:1]))
            ctx.close()
            # 3) Stop during a streamed turn: silent, no more speech requests
            ctx, page, rec = page_at(url_on, long_pcm=True)
            page.evaluate("void window.__as.ask('讲讲长城')")
            end = time.time() + 10
            while time.time() < end and not page.evaluate("window.__live > 0"): page.wait_for_timeout(100)
            check("stop: the streamed reply was playing before Stop", page.evaluate("window.__live > 0"))
            page.evaluate("window.__as.stopAll()")
            page.wait_for_timeout(500)
            check("stop: nothing is still playing", page.evaluate("window.__live") == 0, str(page.evaluate("window.__live")))
            n = len(rec["tts"]); page.wait_for_timeout(int(SENT_GAP * 4 * 1000))
            check("stop: no speech requested after Stop", len(rec["tts"]) == n, f"{n} → {len(rec['tts'])}")
            check("stop: not left speaking", page.evaluate("window.__as.state()") != "speaking", page.evaluate("window.__as.state()"))
            check("stop: no page errors", not rec["errors"], str(rec["errors"][:1]))
            ctx.close()
            # 4) speech fails before any sound: the browser voice (silenced) takes over and the turn still ends
            ctx, page, rec = page_at(url_on, tts_fail=True)
            page.evaluate("void window.__as.ask('讲讲长城')")
            ok = wait_idle(page, rec, 45)
            check("tts failure: the turn still ends, caption complete", ok and caption(page, "".join(LONG))["text"] == "".join(LONG), caption(page, "".join(LONG))["text"])
            check("tts failure: only the first segment asked the cloud", len(rec["tts"]) == 1, str(len(rec["tts"])))
            check("tts failure: no page errors", not rec["errors"], str(rec["errors"][:1]))
            ctx.close()
            # 5) switch off: the same page gets the plain JSON reply, spoken in one piece as before
            ctx, page, rec = page_at(url_off)
            page.evaluate("void window.__as.ask('讲讲长城')")
            ok = wait_idle(page, rec)
            check("switch off: JSON reply", "json" in (rec["turn_type"] or "") and "ndjson" not in (rec["turn_type"] or ""), str(rec["turn_type"]))
            check("switch off: spoken in one piece after the model finished", ok and [t for _, t in rec["tts"]] == ["".join(LONG)] and rec["tts"][0][0] >= rec["turn_done"], str([t for _, t in rec["tts"]]))
            check("switch off: the caption ends on the whole reply", caption(page, "".join(LONG))["text"] == "".join(LONG), caption(page, "".join(LONG))["text"])
            check("switch off: no page errors", not rec["errors"], str(rec["errors"][:1]))
            ctx.close()
            b.close()
    finally:
        for p in procs:
            p.terminate()
            try: p.wait(5)
            except subprocess.TimeoutExpired: p.kill()
        model.shutdown()
print("ALL PASS" if not fails else f"FAILED: {fails}")
print("Evidence: real page + real server with a fake streaming model and stubbed speech; silent. Not a real model, voice or speaker.")
sys.exit(1 if fails else 0)
