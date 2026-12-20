"""WP1c browser wiring: static source server, stubbed APIs/recorder/playback, no credentials/model/microphone.
Usage: python3 tests/e2e/wp1c_voice_ui.py /tmp/output
These synthetic browser events verify instrumentation and Stop semantics, NOT acoustic first-sound latency.
"""
import functools
import http.server
import json
from pathlib import Path
import sys
import threading
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/gohan-wp1c-voice-ui")
OUT.mkdir(parents=True, exist_ok=True)

class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(ROOT / "src/web")))
threading.Thread(target=server.serve_forever, daemon=True).start()
URL = f"http://127.0.0.1:{server.server_port}"
INIT = """() => {
  window.__played = [];
  window.__capturePending=[];
  window.Audio = class {
    constructor(src) { this.src=src; this.currentTime=0; this.duration=.08; this.paused=true; }
    play() { this.paused=false; window.__played.push(this.src);
      setTimeout(()=>{if(!this.paused)this.onplaying?.();},30);
      setTimeout(()=>{if(!this.paused){this.currentTime=.08;this.paused=true;this.onended?.();}},110);
      return Promise.resolve(); }
    pause() { this.paused=true; }
    addEventListener() {} removeEventListener() {}
  };
  window.SpeechSynthesisUtterance=class {constructor(text){this.text=text;}};
  Object.defineProperty(window,'speechSynthesis',{configurable:true,value:{
    speak(u){setTimeout(()=>u.onstart?.(),30);setTimeout(()=>u.onend?.(),110);},cancel(){}
  }});
  window.SpeechRecognition=undefined;window.webkitSpeechRecognition=undefined;
  window.MediaRecorder=class {
    static isTypeSupported(){return true;}
    constructor(){this.state='inactive';this.mimeType='audio/webm';}
    start(){this.state='recording';} pause(){this.state='paused';} resume(){this.state='recording';}
    stop(){this.state='inactive';const done=()=>{this.ondataavailable?.({data:new Blob([new Uint8Array(window.__captureBytes ?? 1600)])});this.onstop?.();};if(window.__holdCapture)window.__capturePending.push(done);else setTimeout(done,10);}
  };
} """

def wait_for(page, predicate):
    for _ in range(200):
        if predicate():
            return
        page.wait_for_timeout(10)
    raise AssertionError("expected controlled request did not enter")

results = []
try:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--mute-audio"])
        for width, height, tag in [(1440, 900, "desktop"), (1280, 720, "laptop"), (390, 844, "phone")]:
            context = browser.new_context(viewport={"width": width, "height": height})
            context.add_init_script("(" + INIT + ")()")
            page = context.new_page()
            errors = []
            page.on("pageerror", lambda error: errors.append(str(error)))
            state = {"tts": "cloud", "holdStt": False, "holdTts": False, "turns": 0, "sttCalls": 0, "rawTranscript": "PRIVATE_SYNTHETIC_INPUT", "holdClip": False}
            stt_requests, tts_requests, clip_requests, tts_bodies = [], [], [], []
            def api(route):
                endpoint = route.request.url.split("?", 1)[0].rsplit("/", 1)[-1]
                if endpoint == "turn":
                    state["turns"] += 1
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "PRIVATE_SYNTHETIC_REPLY", "show": None, "sessionId": "synthetic-only"}))
                elif endpoint == "read":
                    clip_requests.append(route)
                elif endpoint == "tts":
                    tts_bodies.append(route.request.post_data or "")
                    if state["holdTts"]:
                        tts_requests.append(route)
                    elif state["tts"] == "fallback":
                        route.fulfill(status=503, body="{}")
                    else:
                        route.fulfill(status=200, content_type="audio/mpeg", body=b"synthetic-audio")
                elif endpoint == "stt":
                    state["sttCalls"] += 1
                    if state["holdStt"]:
                        stt_requests.append(route)
                    else:
                        route.fulfill(status=200, content_type="application/json", body=json.dumps({"raw_transcript": state["rawTranscript"]}))
                else:
                    route.fulfill(status=200, content_type="application/json", body='{"ok":true,"pending":[],"held":[],"clips":[],"linked":false,"checks":[]}')
            context.route("**/*", lambda route: route.continue_() if route.request.url.startswith(URL + "/") else route.abort())
            context.route("**/api/**", api)
            page.goto(URL + "/assistant.html?debug=1")
            try:
                page.wait_for_function("!!window.__as", timeout=5000)
            except Exception:
                print("BOOT ERRORS", errors, flush=True)
                raise
            page.evaluate("window.__as.ask('PRIVATE_SYNTHETIC_INPUT')")
            first = page.evaluate("window.__as.voiceTiming().rows.at(-1)")
            assert first["outcome"] == "ok" and first["firstSoundProvider"] == "cloud", first
            assert first["replyToFirstSoundMs"] is not None and first["playbackMs"] > 0, first
            state["tts"] = "fallback"
            page.evaluate("window.__as.ask('PRIVATE_SYNTHETIC_INPUT')")
            fallback = page.evaluate("window.__as.voiceTiming().rows.at(-1)")
            assert fallback["outcome"] == "ok" and fallback["fallback"] and fallback["firstSoundProvider"] == "browser", fallback

            # Old TTS finishes AFTER a typed interruption. It must not play or overwrite the new measurement.
            state["tts"] = "cloud"
            state["holdTts"] = True
            page.evaluate("void window.__as.ask('PRIVATE_OLD')")
            wait_for(page, lambda: len(tts_requests) == 1)
            played = page.evaluate("window.__played.length")
            state["holdTts"] = False
            page.fill("#typeInput", "PRIVATE_NEW")
            page.press("#typeInput", "Enter")
            page.wait_for_function("window.__as.voiceTiming().rows.at(-1)?.outcome==='ok' && window.__as.voiceTiming().rows.length>=4")
            tts_requests.pop().fulfill(status=200, content_type="audio/mpeg", body=b"stale-audio")
            page.wait_for_timeout(100)
            assert page.evaluate("window.__played.length") == played + 1
            assert page.evaluate("window.__as.voiceTiming().rows.at(-2).outcome") == "stopped"

            # No real getUserMedia: use the real AudioRecorder with a synthetic MediaRecorder/stream. Stop gives the microphone
            # back (1695c26, 11-09), so 继续说 opens it again: reacquire hands out a synthetic stream too.
            page.evaluate("(()=>{const m=window.__as.meter,open=()=>({getTracks:()=>[],getAudioTracks:()=>[]});m.stream=open();m.reacquire=async()=>{m.stream=open();return true;};})()")
            def listen():  # reopening is asynchronous, and it resets the peak each test sets next
                page.click("#startBtn")
                page.wait_for_function("window.__as.state()==='listening'", timeout=5000)
            def stop_all():
                page.evaluate("window.__as.stopAll()")
                assert page.evaluate("window.__as.meter.stream") is None, "Stop must give the microphone back"
            # Provider silence echoes do not prove a full-product misfire: verify the actual pre-STT gates.
            gates = []
            for peak, size, outcome in [(0.059, 1600, "no_speech"), (1, 1199, "no_speech"), (1, 1600, "empty")]:
                before_stt, before_turn = state["sttCalls"], state["turns"]
                before_rows = page.evaluate("window.__as.voiceTiming().rows.length")
                state["rawTranscript"] = ""
                listen()
                page.evaluate("([peak,size])=>{window.__as.meter.peak=peak;window.__captureBytes=size}", [peak,size])
                page.click("#doneBtn")
                page.wait_for_function("([n,outcome])=>window.__as.voiceTiming().rows.length>n && window.__as.voiceTiming().rows.at(-1).outcome===outcome", arg=[before_rows,outcome])
                assert state["sttCalls"] == before_stt + (1 if outcome == "empty" else 0)
                assert state["turns"] == before_turn
                row = page.evaluate("window.__as.voiceTiming().rows.at(-1)")
                assert row["replyToFirstSoundMs"] is None and row["firstSoundTargetMet"] is None
                gates.append({"peak":peak,"captureBytes":size,"outcome":outcome,"sttCalls":state["sttCalls"]-before_stt,"assistantCalls":state["turns"]-before_turn})
                stop_all()
            state["rawTranscript"] = "PRIVATE_SYNTHETIC_INPUT"
            page.evaluate("window.__captureBytes=1600")
            listen()
            page.evaluate("window.__as.meter.peak=1")
            state["holdStt"] = True
            page.click("#doneBtn")
            wait_for(page, lambda: len(stt_requests) == 1)
            turns_before = state["turns"]
            stop_all()
            stt_requests.pop().fulfill(status=200, content_type="application/json", body='{"raw_transcript":"PRIVATE_LATE_TRANSCRIPT"}')
            page.wait_for_timeout(150)
            assert state["turns"] == turns_before, "Stop during STT must prevent a late transcript submitting another turn"
            stopped = page.evaluate("window.__as.voiceTiming().rows.at(-1)")
            assert stopped["source"] == "voice" and stopped["outcome"] == "stopped" and stopped["replyToFirstSoundMs"] is None, stopped
            assert page.evaluate("document.body.dataset.state") == "idle"

            # A late recorder.stop() must neither submit nor erase a new recording started after Stop.
            listen()
            page.evaluate("window.__as.meter.peak=1;window.__holdCapture=true")
            page.click("#doneBtn")
            page.wait_for_function("window.__capturePending.length===1")
            stop_all()
            state["holdStt"] = False
            turns_before = state["turns"]
            listen()
            page.evaluate("window.__holdCapture=false;window.__capturePending.pop()()")
            page.wait_for_timeout(50)
            assert state["turns"] == turns_before

            # Successful spoken path: capture/STT/turn/first sound all wired, still entirely synthetic.
            page.evaluate("window.__as.meter.peak=1")
            page.click("#doneBtn")
            page.wait_for_function("window.__as.voiceTiming().rows.at(-1)?.source==='voice' && window.__as.voiceTiming().rows.at(-1)?.outcome==='ok'")
            voice = page.evaluate("window.__as.voiceTiming().rows.at(-1)")
            assert all(voice[k] is not None for k in ["captureMs", "sttMs", "turnMs", "replyToFirstSoundMs", "sendToFirstSoundMs", "playbackMs"]), voice
            diagnostic = page.evaluate("window.__as.voiceTiming()")
            assert "PRIVATE" not in json.dumps(diagnostic)
            stop_all()

            # A clip reply in flight: noise must not lose it, real speech must supersede it.
            clip_reply = json.dumps({"reply": "PRIVATE_CLIP_REPLY", "show": None, "sessionId": "synthetic-only"})
            listen()
            page.evaluate("()=>{window.__as.readClip('synthetic-clip');}")
            wait_for(page, lambda: len(clip_requests) == 1)
            del tts_bodies[:]
            before_rows = page.evaluate("window.__as.voiceTiming().rows.length")
            page.evaluate("window.__as.meter.peak=0.059;document.getElementById('doneBtn').click()")
            page.wait_for_function("(n)=>window.__as.voiceTiming().rows.length>n && window.__as.voiceTiming().rows.at(-1).outcome==='no_speech'", arg=before_rows)
            clip_requests.pop().fulfill(status=200, content_type="application/json", body=clip_reply)
            wait_for(page, lambda: any("PRIVATE_CLIP_REPLY" in b for b in tts_bodies))
            stop_all()

            listen()
            page.evaluate("()=>{window.__as.readClip('synthetic-clip');}")
            wait_for(page, lambda: len(clip_requests) == 1)
            del tts_bodies[:]
            state["holdStt"] = True
            page.evaluate("window.__as.meter.peak=1;window.__captureBytes=1600;document.getElementById('doneBtn').click()")
            wait_for(page, lambda: len(stt_requests) == 1)
            clip_requests.pop().fulfill(status=200, content_type="application/json", body=clip_reply)
            page.wait_for_timeout(150)
            assert not tts_bodies, "a reply must wait while speech is being transcribed"
            state["holdStt"] = False
            stt_requests.pop().fulfill(status=200, content_type="application/json", body='{"raw_transcript":"PRIVATE_SPOKEN"}')
            wait_for(page, lambda: any("PRIVATE_SYNTHETIC_REPLY" in b for b in tts_bodies))
            page.wait_for_timeout(150)
            assert not any("PRIVATE_CLIP_REPLY" in b for b in tts_bodies), "real speech must supersede the older reply"
            stop_all()
            assert not errors, errors
            assert not page.evaluate("document.documentElement.scrollWidth > innerWidth+1")
            page.screenshot(path=str(OUT / f"{tag}.png"), full_page=True)
            results.append({"size": tag, "evidence": "synthetic browser events only", "cloud": first, "fallback": fallback, "voice": voice, "stopDuringSttPreventedSubmission": True, "lateCapturePreservedNewRecorder": True, "syntheticPreSttGates": gates})
            context.close()
            print(f"PASS {tag}: cloud/fallback/stale TTS/Stop during STT/spoken timing/privacy")
        browser.close()
finally:
    server.shutdown()
    server.server_close()
(OUT / "results.json").write_text(json.dumps(results, indent=2) + "\n")
print("PASS: no model/API credentials or real audio devices used;", OUT)
