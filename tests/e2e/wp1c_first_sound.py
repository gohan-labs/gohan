"""WP1c (docs/gohan/15 §9): "author stopped talking → first sound" on the real page, fed from an audio file through
Chromium's fake microphone. A real isolated server (temporary HOME data, no keys, SP_* off, a free port); STT, the turn
and TTS are stubbed, so no model or paid call. Silent: --mute-audio, SILENCE_JS and SILENT; aborts before starting if
speech is still the system's own.
PROVES: the page passes the detector's last voiced frame (auto) or the key press (manual) into the voice row, and the
row reaching /api/voice-diag carries endBy, endWaitMs and speechEndToFirstSoundMs that add up.
DOES NOT PROVE: a real microphone, room, speaker or Bluetooth delay, or any real latency (every service is stubbed).
  python3 tests/e2e/wp1c_first_sound.py <out-dir>"""
import json, os, socket, subprocess, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wp1c_voice_chain_silence import SILENT
from sim_audio import SILENCE_JS
ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)

def run(*cmd): subprocess.run(cmd, check=True, capture_output=True, timeout=60)
with tempfile.TemporaryDirectory(prefix="gohan-first-sound-", dir="/tmp") as tmp:
    aiff, wav = f"{tmp}/s.aiff", f"{tmp}/speech.wav"
    run("/usr/bin/say", "-v", "Tingting", "-o", aiff, "今天的日程有什么安排，请告诉我")
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "2", "-i", "anullsrc=r=48000:cl=mono", "-i", aiff, "-f", "lavfi", "-t", "12", "-i", "anullsrc=r=48000:cl=mono",
        "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=mono[s];[0:a][s][2:a]concat=n=3:v=0:a=1", "-c:a", "pcm_s16le", wav)
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {k: v for k, v in os.environ.items() if not k.startswith("SP_") and not k.endswith("_API_KEY")}
    env.update({"HOME": f"{tmp}/home", "PORT": str(port), "SP_DATA_DIR": f"{tmp}/data", "CLAUDE_PROJECTS_DIR": f"{tmp}/n", "REPO_PATH": f"{tmp}/m", "ANTHROPIC_API_KEY": "disabled-for-test", "OPENAI_API_KEY": "disabled-for-test", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": f"{tmp}/docs"})
    os.makedirs(f"{tmp}/data"); os.makedirs(f"{tmp}/home")
    srv = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=open(OUT / "server.log", "w"), stderr=subprocess.STDOUT)
    fails = []
    def check(name, ok, detail=""):
        print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""), flush=True)
        if not ok: fails.append(name)
    try:
        for _ in range(40):
            try:
                with socket.create_connection(("127.0.0.1", port), 0.5): break
            except OSError: time.sleep(0.5)
        with sync_playwright() as pw:
            def session(auto):
                b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={wav}", "--autoplay-policy=no-user-gesture-required"])
                ctx = b.new_context(permissions=["microphone"]); page = ctx.new_page(); page.add_init_script(SILENCE_JS); page.add_init_script(SILENT)
                page.add_init_script(f"localStorage.setItem('sp_send_mode', '{'auto' if auto else 'manual'}')")
                errors, diag, tts = [], [], []
                page.on("pageerror", lambda e: errors.append(str(e)))
                def api(route):
                    r = route.request; name = r.url.split("?")[0].rsplit("/", 1)[-1]
                    if name == "stt": route.fulfill(status=200, content_type="application/json", body=json.dumps({"raw_transcript": "今天的日程有什么安排"}))
                    elif name == "turn": route.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "今天没有安排。", "show": None, "sessionId": "synthetic"}))
                    elif name == "tts": tts.append(1); route.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x10\x07\xf0\xf8" * 12000)
                    elif name == "voice-diag": diag.append(json.loads(r.post_data or "{}")); route.fulfill(status=200, content_type="application/json", body="{}")
                    else: route.continue_()
                for p in ["**/api/stt*", "**/api/assistant/turn", "**/api/tts", "**/api/voice-diag"]: ctx.route(p, api)
                page.goto(url + "/?debug"); page.wait_for_timeout(1500)
                if "[native code]" in page.evaluate("String(window.speechSynthesis.speak)"): b.close(); raise SystemExit("ABORT: speech not silenced")
                page.click("#startBtn")
                return b, page, errors, diag, tts
            def first_voice_row(diag, page, secs=45):
                deadline = time.time() + secs
                while time.time() < deadline:
                    rows = [d for d in diag if d.get("source") == "voice"]
                    if rows: return rows[0]
                    page.wait_for_timeout(300)
                return None
            # auto: the real detector ends the turn after the file's trailing silence
            b, page, errors, diag, tts = session(auto=True)
            r = first_voice_row(diag, page)
            check("auto: a voice row reaches /api/voice-diag", r is not None)
            if r:
                print("  row:", json.dumps({k: r.get(k) for k in ["outcome", "endBy", "endWaitMs", "sendToFirstSoundMs", "speechEndToFirstSoundMs"]}))
                check("auto: the turn ended by the detector", r.get("endBy") == "auto" and r.get("outcome") == "ok", f"{r.get('endBy')} {r.get('outcome')}")
                w = r.get("endWaitMs")
                check("auto: the wait is the detector's silence window (2500–4500 ms + frame slack)", isinstance(w, (int, float)) and 2500 <= w <= 4700, str(w))
                tot, send = r.get("speechEndToFirstSoundMs"), r.get("sendToFirstSoundMs")
                check("auto: speech end → first sound = wait + submission → first sound", isinstance(tot, (int, float)) and isinstance(send, (int, float)) and abs(tot - (w + send)) <= 2, f"{tot} vs {w}+{send}")
            check("auto: no page errors", not errors, str(errors[:1]))
            b.close()
            # manual: the author presses send after speaking; the start is the press
            b, page, errors, diag, tts = session(auto=False)
            for _ in range(40):
                page.wait_for_timeout(500)
                if float(page.evaluate("window.__as.meter.peak")) > 0.1: break
            page.wait_for_timeout(4000)
            page.click("#doneBtn")
            r = first_voice_row(diag, page, 20)
            check("manual: a voice row reaches /api/voice-diag", r is not None)
            if r:
                print("  row:", json.dumps({k: r.get(k) for k in ["outcome", "endBy", "endWaitMs", "sendToFirstSoundMs", "speechEndToFirstSoundMs"]}))
                check("manual: ended by the key, counted from the press", r.get("endBy") == "key" and isinstance(r.get("endWaitMs"), (int, float)) and r["endWaitMs"] <= 50, f"{r.get('endBy')} {r.get('endWaitMs')}")
            check("manual: no page errors", not errors, str(errors[:1]))
            b.close()
    finally:
        srv.terminate()
        try: srv.wait(5)
        except subprocess.TimeoutExpired: srv.kill()
print("ALL PASS" if not fails else f"FAILED: {fails}")
print("Evidence: a file through a fake microphone, stubbed services. Not a real microphone, room or speaker.")
sys.exit(1 if fails else 0)
