"""WP1c: the real page with real capture and turn detection, fed from an audio file through Chromium's fake microphone.
A real isolated server; only STT, the turn and TTS are stubbed, so no credentials, model or paid call. This covers the
capture code a stubbed MediaRecorder can't. It is not a real microphone, room or speaker.
  python3 tests/e2e/wp1c_fake_mic.py <out-dir>"""
import json, os, re, socket, subprocess, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wp1c_voice_chain_silence import SILENT
from sim_audio import SILENCE_JS  # macOS speech is silenced here: --mute-audio doesn't cover it (lead L21)
ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)

def run(*cmd): subprocess.run(cmd, check=True, capture_output=True, timeout=60)
with tempfile.TemporaryDirectory(prefix="gohan-fake-mic-", dir="/tmp") as tmp:
    aiff, wav = f"{tmp}/s.aiff", f"{tmp}/speech.wav"
    run("/usr/bin/say", "-v", "Tingting", "-o", aiff, "今天的日程有什么安排，请告诉我")
    # silence, speech, then a long silence so the turn detector ends the turn
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "2", "-i", "anullsrc=r=48000:cl=mono", "-i", aiff, "-f", "lavfi", "-t", "12", "-i", "anullsrc=r=48000:cl=mono",
        "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=mono[s];[0:a][s][2:a]concat=n=3:v=0:a=1", "-c:a", "pcm_s16le", wav)
    wav_late = f"{tmp}/late.wav"  # the reply is already playing when this speech arrives
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "6", "-i", "anullsrc=r=48000:cl=mono", "-i", aiff, "-f", "lavfi", "-t", "12", "-i", "anullsrc=r=48000:cl=mono",
        "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=mono[s];[0:a][s][2:a]concat=n=3:v=0:a=1", "-c:a", "pcm_s16le", wav_late)
    silence = f"{tmp}/silence.wav"
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "30", "-i", "anullsrc=r=48000:cl=mono", "-c:a", "pcm_s16le", silence)
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": f"{tmp}/data", "CLAUDE_PROJECTS_DIR": f"{tmp}/n", "REPO_PATH": f"{tmp}/m", "ANTHROPIC_API_KEY": "disabled-for-test", "OPENAI_API_KEY": "disabled-for-test", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": f"{tmp}/docs"}
    os.makedirs(f"{tmp}/data"); srv = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=open(OUT / "server.log", "w"), stderr=subprocess.STDOUT)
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
            audio_bytes = []
            def session(audio, auto=False, stream_reply=False):
                b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={audio}", "--autoplay-policy=no-user-gesture-required"])
                ctx = b.new_context(permissions=["microphone"]); page = ctx.new_page(); page.add_init_script(SILENCE_JS); page.add_init_script(SILENT)
                if auto: page.add_init_script("localStorage.setItem('sp_send_mode', 'auto')")
                errors, stt, turns, tts = [], [], [], []
                audio_bytes.clear()
                page.on("pageerror", lambda e: errors.append(str(e)))
                def api(route):
                    r = route.request; name = r.url.split("?")[0].rsplit("/", 1)[-1]
                    if name == "stt":
                        stt.append(len(r.post_data_buffer or b"")); audio_bytes.append(r.post_data_buffer or b"")
                        route.fulfill(status=200, content_type="application/json", body=json.dumps({"raw_transcript": "今天的日程有什么安排"}))
                    elif name == "turn":
                        turns.append(json.loads(r.post_data)["text"])
                        route.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "今天没有安排。", "show": None, "sessionId": "synthetic"}))
                    elif name == "tts":
                        tts.append(r.post_data)
                        if stream_reply: route.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x10\x07\xf0\xf8" * 240000)
                        else: route.fulfill(status=503, body="{}")
                    else: route.continue_()
                ctx.route("**/api/stt*", api); ctx.route("**/api/assistant/turn", api); ctx.route("**/api/tts", api)
                page.goto(url + "/?debug"); page.wait_for_timeout(1500)
                # Hard stop before anything can speak: never start the conversation unless speech is really replaced
                if "[native code]" in page.evaluate("String(window.speechSynthesis.speak)"): b.close(); raise SystemExit("ABORT: speech not silenced")
                page.click("#startBtn")
                return b, page, errors, stt, turns, tts
            # real speech: the real detector ends the turn, the real recorder produces real audio
            b, page, errors, stt, turns, tts = session(wav)
            # the default is manual send: wait until the file's speech has been heard, then press send as the author would
            for _ in range(40):
                page.wait_for_timeout(500)
                if float(page.evaluate("window.__as.meter.peak")) > 0.1: break
            page.wait_for_timeout(4000)
            page.click("#doneBtn")
            deadline = time.time() + 15
            while time.time() < deadline and not any("今天没有安排" in t for t in tts): page.wait_for_timeout(300)
            check("speech reaches STT as a real recording", bool(stt) and stt[0] > 1200, f"{stt[0] if stt else 0} bytes")
            check("the transcript becomes a turn", turns == ["今天的日程有什么安排"], str(len(turns)))
            check("the reply goes to speech", any("今天没有安排" in t for t in tts))
            # polled from here: the page's CSP refuses a string passed to wait_for_function
            for _ in range(50):
                if page.evaluate("window.__as.voiceTiming().rows.some((r) => r.source === 'voice')"): break
                page.wait_for_timeout(300)
            row = page.evaluate("window.__as.voiceTiming().rows.findLast((r) => r.source === 'voice')")
            check("the timing row is a voice turn with capture and STT", row and row["source"] == "voice" and row["captureMs"] is not None and row["sttMs"] is not None, str(row and row.get("outcome")))
            check("no page errors with speech", not errors, str(errors[:1]))
            page.screenshot(path=str(OUT / "speech.png")); b.close()
            # automatic send: the real turn detector ends the turn after the file's trailing silence
            b, page, errors, stt, turns, tts = session(wav, auto=True)
            deadline = time.time() + 45
            while time.time() < deadline and not any("今天没有安排" in t for t in tts): page.wait_for_timeout(300)
            check("auto mode: the detector ends the turn by itself", bool(stt) and stt[0] > 1200 and bool(turns), f"{stt[0] if stt else 0} bytes")
            check("no page errors in auto mode", not errors, str(errors[:1]))
            b.close()
            # barge-in: a long streaming reply, then speech arrives through the file. What goes to STT must include the
            # silence before the speech, which proves the recording began before the interruption was detected.
            b, page, errors, stt, turns, tts = session(wav_late, stream_reply=True)
            page.wait_for_timeout(13_000)
            state = page.evaluate("window.__as.state()")
            check("speech interrupts a long reply", state == "listening" or bool(stt), state)  # it sends itself after a short quiet
            for _ in range(30):
                if stt: break
                page.wait_for_timeout(300)
            check("the interruption reaches STT", bool(stt), f"{stt[0] if stt else 0} bytes")
            if audio_bytes:
                Path(f"{tmp}/barge.webm").write_bytes(audio_bytes[-1])
                probe = subprocess.run(["ffmpeg", "-hide_banner", "-i", f"{tmp}/barge.webm", "-af", "silencedetect=noise=-45dB:d=0.05", "-f", "null", "-"], capture_output=True, text=True, timeout=30).stderr
                # It must open on silence. A recording that began after the interruption opens mid-sentence, and a pause
                # later in that sentence would look like an onset, so the first silence has to start at zero.
                starts = re.findall(r"silence_start: ([0-9.]+)", probe); ends = re.findall(r"silence_end: ([0-9.]+)", probe)
                opens_silent = bool(starts) and float(starts[0]) <= 0.05 and bool(ends) and float(ends[0]) >= 0.1
                check("the start of the sentence is in the recording", opens_silent, f"first silence {starts[0] if starts else '-'} to {ends[0] if ends else '-'} s")
                # And none of the opening is lost: the first stretch of speech is as long as in the source.
                source = subprocess.run(["ffmpeg", "-hide_banner", "-i", aiff, "-af", "silencedetect=noise=-45dB:d=0.05", "-f", "null", "-"], capture_output=True, text=True, timeout=30).stderr
                source_first = float(re.findall(r"silence_start: ([0-9.]+)", source)[0])
                heard_first = float(starts[1]) - float(ends[0]) if opens_silent and len(starts) > 1 else 0.0
                check("the whole opening phrase is there", abs(heard_first - source_first) < 0.25, f"{heard_first:.2f} s, source {source_first:.2f} s")
            check("no page errors in barge-in", not errors, str(errors[:1]))
            b.close()
            # digital silence: nothing should be submitted
            b, page, errors, stt, turns, tts = session(silence)
            page.wait_for_timeout(20_000)
            page.evaluate("document.getElementById('doneBtn').click()"); page.wait_for_timeout(1500)
            check("silence never reaches STT or a turn", not stt and not turns, f"stt {len(stt)}, turns {len(turns)}")
            check("no page errors with silence", not errors, str(errors[:1]))
            b.close()
    finally:
        srv.terminate()
        try: srv.wait(5)
        except subprocess.TimeoutExpired: srv.kill()
print("ALL PASS" if not fails else f"FAILED: {fails}")
print("Evidence: a file through a fake microphone. Not a real microphone, room noise, echo or speaker.")
sys.exit(1 if fails else 0)
