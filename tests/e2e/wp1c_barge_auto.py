"""WP1c: after an interruption the turn ends by itself and the words show on screen; "stop" alone needs no model call;
ordinary turns stay manual. Real page and real speech detection through Chromium's fake microphone, with STT, the turn
and speech stubbed, so no paid call. Silent: speech is replaced and audio goes through zero gain.
  python3 tests/e2e/wp1c_barge_auto.py <out-dir>"""
import json, os, socket, subprocess, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wp1c_voice_chain_silence import SILENT
from sim_audio import SILENCE_JS
ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
REPLY = "从前有个小镇，镇口有一家很小的钟表铺，店主是位老人，每天清晨都会把店里所有的钟拨到同一个时间。" * 6
PCM_LONG = b"\x10\x07\xf0\xf8" * (12000 * 80)
PCM_SHORT = b"\x10\x07\xf0\xf8" * 1200
def run(*c): subprocess.run(c, check=True, capture_output=True, timeout=60)
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""), flush=True)
    if not ok: fails.append(name)
with tempfile.TemporaryDirectory(prefix="gohan-barge-", dir="/tmp") as tmp:
    aiff, late, early = f"{tmp}/s.aiff", f"{tmp}/late.wav", f"{tmp}/early.wav"
    run("/usr/bin/say", "-v", "Tingting", "-o", aiff, "等一下等一下，我们先不讲这个了")  # written to a file, not played
    join = "[1:a]aresample=48000,aformat=channel_layouts=mono[s];[0:a][s][2:a]concat=n=3:v=0:a=1"
    for path, lead in ((late, 8), (early, 3)):
        run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", str(lead), "-i", "anullsrc=r=48000:cl=mono", "-i", aiff, "-f", "lavfi", "-t", "40", "-i", "anullsrc=r=48000:cl=mono", "-filter_complex", join, "-c:a", "pcm_s16le", path)
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": f"{tmp}/data", "CLAUDE_PROJECTS_DIR": f"{tmp}/n", "REPO_PATH": f"{tmp}/m", "ANTHROPIC_API_KEY": "disabled-for-test", "OPENAI_API_KEY": "disabled-for-test"}
    os.makedirs(f"{tmp}/data")
    srv = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(40):
            try:
                with socket.create_connection(("127.0.0.1", port), 0.5): break
            except OSError: time.sleep(0.5)
        with sync_playwright() as pw:
            def session(audio, transcript):
                b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={audio}"])
                ctx = b.new_context(permissions=["microphone"]); page = ctx.new_page()
                page.add_init_script(SILENCE_JS); page.add_init_script(SILENT)
                # the browser's live recognizer, wrong on purpose: headless has none, and these words must never show
                page.add_init_script("""(() => { class Fake { start() { this.t = setTimeout(() => { this.onresult?.({ resultIndex: 0, results: [Object.assign([{ transcript: '错别字草稿' }], { isFinal: false })] }); }, 200); }
                  stop() { clearTimeout(this.t); setTimeout(() => this.onend?.(), 0); } abort() { this.stop(); } } window.webkitSpeechRecognition = window.SpeechRecognition = Fake; })();""")
                seen = {"stt": 0, "turns": [], "tts": 0}
                def tts(route):
                    seen["tts"] += 1
                    route.fulfill(status=200, content_type="audio/pcm;rate=24000", body=PCM_SHORT if seen["tts"] == 1 or seen["turns"][1:] else PCM_LONG)
                def stt(route):
                    seen["stt"] += 1
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"raw_transcript": transcript}))
                def turn(route):
                    seen["turns"].append(json.loads(route.request.post_data)["text"])
                    route.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "好的。" if seen["turns"][1:] else REPLY, "sessionId": "s1"}))
                ctx.route("**/api/tts", tts); ctx.route("**/api/stt*", stt); ctx.route("**/api/assistant/turn", turn)
                page.goto(f"http://127.0.0.1:{port}/?debug"); page.wait_for_timeout(1500)
                if "[native code]" in page.evaluate("String(window.speechSynthesis.speak)"): b.close(); raise SystemExit("ABORT: speech not silenced")
                page.click("#startBtn")
                for _ in range(40):
                    if page.evaluate("window.__as.state()") == "listening": break
                    page.wait_for_timeout(100)
                return b, page, seen
            def interrupted(page):
                for _ in range(200):
                    if page.evaluate("window.__as.voiceTiming().rows.some((r) => r.outcome === 'stopped')"): return True
                    page.wait_for_timeout(100)
                return False
            text = lambda page, i: page.evaluate("i => document.getElementById(i).textContent", i)
            # 1. a real sentence: nobody presses send, and it goes to the model and shows on screen
            b, page, seen = session(late, "等一下等一下，我们先不讲这个了")
            page.evaluate("""() => { window.__shown = []; new MutationObserver(() => window.__shown.push(document.getElementById('cText').textContent)).observe(document.getElementById('cText'), { childList: true, characterData: true, subtree: true });
              window.__prev = []; new MutationObserver(() => window.__prev.push(document.getElementById('cPrev').textContent)).observe(document.getElementById('cPrev'), { childList: true, characterData: true, subtree: true });
              window.__dimmedFinal = null; new MutationObserver(() => { const c = document.getElementById('cText'); if (c.textContent.includes('我们先不讲这个了')) window.__dimmedFinal = c.classList.contains('dim'); }).observe(document.getElementById('cText'), { childList: true, characterData: true, subtree: true }); }""")
            page.evaluate("t => { window.__as.ask(t); }", "讲个故事")
            check("sentence: the reply was interrupted", interrupted(page))
            check("sentence: it says it will send by itself", "停一下就会发送" in text(page, "hint"), text(page, "hint"))
            for _ in range(100):
                if seen["turns"][1:]: break
                page.wait_for_timeout(100)
            page.screenshot(path=str(OUT / "sentence.png"))
            check("sentence: sent with no button pressed", seen["stt"] == 1 and seen["turns"][1:] == ["等一下等一下，我们先不讲这个了"], str(seen["turns"][1:]))
            page.wait_for_timeout(200)
            shown = page.evaluate("window.__shown")
            check("sentence: it says it is transcribing", "正在转写…" in shown)
            check("sentence: your words reached the screen", "等一下等一下，我们先不讲这个了" in shown)
            check("sentence: the live draft never showed", not any("错别字" in t for t in shown), str(len(shown)))
            check("sentence: the accurate words are not dimmed", page.evaluate("window.__dimmedFinal") is False)
            check("sentence: your words stay above the reply", "你：等一下等一下，我们先不讲这个了" in page.evaluate("window.__prev"), str(page.evaluate("window.__prev")[-2:]))
            b.close()
            # 2. only "stop": it stops, says what it heard and does not call the model
            b, page, seen = session(late, "停一下。")
            page.evaluate("t => { window.__as.ask(t); }", "讲个故事")
            check("stop: the reply was interrupted", interrupted(page))
            for _ in range(100):
                if seen["stt"] and "已停下" in text(page, "cLabel"): break
                page.wait_for_timeout(100)
            page.screenshot(path=str(OUT / "stop.png"))
            check("stop: what it heard is under your label, in the main text", "停一下" in text(page, "cText") and "已停下" in text(page, "cLabel"), text(page, "cLabel") + " / " + text(page, "cText"))
            box = page.evaluate("(() => { const r = document.getElementById('cText').getBoundingClientRect(), f = getComputedStyle(document.getElementById('cText')); return { h: r.height, size: parseFloat(f.fontSize), done: document.getElementById('doneBtn').getBoundingClientRect().top, bottom: r.bottom }; })()")
            check("stop: it is large and clear of the buttons", box["size"] >= 18 and box["h"] >= 40 and box["bottom"] <= box["done"], str(box))
            check("stop: no model call", seen["turns"] == ["讲个故事"], str(seen["turns"]))
            check("stop: it is listening again", page.evaluate("window.__as.state()") == "listening")
            check("stop: what was said stays on screen", text(page, "cPrev").startswith("助理：从前有个小镇") and text(page, "cPrev").endswith("…"), text(page, "cPrev")[:20])
            row = page.evaluate("window.__as.voiceTiming().rows.findLast((r) => r.outcome === 'barge_stop')")
            check("stop: it is on record", bool(row))
            b.close()
            # 3. an ordinary spoken turn: still waits for send, however long the quiet
            b, page, seen = session(late, "今天有什么安排")
            check("ordinary: before any speech it doesn't claim to have heard", "听到了" not in text(page, "cLabel") and "发送" not in text(page, "hint"), text(page, "cLabel") + " / " + text(page, "hint"))
            page.wait_for_timeout(16_000)  # the speech has ended and well over the quiet has passed
            check("ordinary: it shows that it heard you", "听到了" in text(page, "cLabel"), text(page, "cLabel"))
            check("ordinary: once quiet it says the words are waiting for 发送", "发送" in text(page, "hint"), text(page, "hint"))
            check("ordinary: speech was heard", float(page.evaluate("window.__as.meter.peak")) > 0.1)
            check("ordinary: nothing sent by itself", seen["stt"] == 0 and page.evaluate("window.__as.state()") == "listening", str(seen["stt"]))
            check("ordinary: only the waveform while you speak, no draft words", text(page, "cText").strip() == "" and "正在听" in text(page, "cLabel"), text(page, "cLabel") + " / " + text(page, "cText"))
            page.screenshot(path=str(OUT / "speaking.png"))
            b.close()
    finally:
        srv.terminate()
        try: srv.wait(5)
        except subprocess.TimeoutExpired: srv.kill()
print("ALL PASS" if not fails else f"FAILED: {fails}")
sys.exit(1 if fails else 0)
