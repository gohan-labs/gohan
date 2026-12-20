"""WP1c: when a reply is interrupted, its caption stops where the voice stopped. Real page, real speech detection through
Chromium's fake microphone, with the reply stubbed. Silent: speech is replaced and audio goes through zero gain.
  python3 tests/e2e/wp1c_caption_barge.py <out-dir>"""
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
with tempfile.TemporaryDirectory(prefix="gohan-caption-", dir="/tmp") as tmp:
    aiff, wav, silence = f"{tmp}/s.aiff", f"{tmp}/late.wav", f"{tmp}/silence.wav"
    run("/usr/bin/say", "-v", "Tingting", "-o", aiff, "等一下等一下，我们先不讲这个了")
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "8", "-i", "anullsrc=r=48000:cl=mono", "-i", aiff, "-f", "lavfi", "-t", "20", "-i", "anullsrc=r=48000:cl=mono",
        "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=mono[s];[0:a][s][2:a]concat=n=3:v=0:a=1", "-c:a", "pcm_s16le", wav)
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "40", "-i", "anullsrc=r=48000:cl=mono", "-c:a", "pcm_s16le", silence)
    much_later = f"{tmp}/much_later.wav"  # interrupts after well over 100 characters have been said
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "36", "-i", "anullsrc=r=48000:cl=mono", "-i", aiff, "-f", "lavfi", "-t", "20", "-i", "anullsrc=r=48000:cl=mono",
        "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=mono[s];[0:a][s][2:a]concat=n=3:v=0:a=1", "-c:a", "pcm_s16le", much_later)
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": f"{tmp}/data", "CLAUDE_PROJECTS_DIR": f"{tmp}/n", "REPO_PATH": f"{tmp}/m", "ANTHROPIC_API_KEY": "disabled-for-test", "OPENAI_API_KEY": "disabled-for-test", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": f"{tmp}/docs"}
    os.makedirs(f"{tmp}/data")
    srv = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(40):
            try:
                with socket.create_connection(("127.0.0.1", port), 0.5): break
            except OSError: time.sleep(0.5)
        with sync_playwright() as pw:
            def session(audio, show=None, short_reply=False, viewport=None, dock_first=None):
                b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={audio}", "--autoplay-policy=no-user-gesture-required"])
                ctx = b.new_context(permissions=["microphone"], **({"viewport": {"width": viewport[0], "height": viewport[1]}} if viewport else {})); page = ctx.new_page()
                page.add_init_script(SILENCE_JS); page.add_init_script(SILENT)
                calls = []
                def tts(route):
                    calls.append(1)
                    route.fulfill(status=200, content_type="audio/pcm;rate=24000", body=PCM_SHORT if len(calls) == 1 or short_reply else PCM_LONG)
                ctx.route("**/api/tts", tts)
                ctx.route("**/api/assistant/turn", lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "你可以放心。" if short_reply else REPLY, "show": show, "sessionId": "synthetic"})))
                page.goto(f"http://127.0.0.1:{port}/?debug"); page.wait_for_timeout(1500)
                if "[native code]" in page.evaluate("String(window.speechSynthesis.speak)"): b.close(); raise SystemExit("ABORT: speech not silenced")
                page.click("#startBtn")
                for _ in range(40):  # the short greeting ends
                    if page.evaluate("window.__as.state()") == "listening": break
                    page.wait_for_timeout(100)
                if dock_first:
                    # docs/gohan/52: a result no longer docks by itself — its card's 打开详情 does (an empty reply: nothing is spoken)
                    page.evaluate("r => window.__as.apply(r)", {"reply": "", "show": dock_first})
                    page.wait_for_selector("#tcardSlot .tc-act", timeout=5000); page.click("#tcardSlot .tc-act")
                    for _ in range(40):
                        if page.evaluate("document.body.dataset.docked") == "1" and page.evaluate("window.__as.state()") == "listening": break
                        page.wait_for_timeout(100)
                page.evaluate("t => { window.__as.ask(t); }", "讲个故事")
                return b, page
            shown = lambda page: page.evaluate("document.getElementById('cText').textContent.length")
            # interrupted by voice
            b, page = session(wav)
            for _ in range(160):
                if page.evaluate("window.__as.voiceTiming().rows.some((r) => r.outcome === 'stopped')"): break
                page.wait_for_timeout(100)
            check("the reply was interrupted by voice", page.evaluate("window.__as.state()") == "listening")
            at_stop = page.evaluate("document.getElementById('srReply').textContent.length")
            page.screenshot(path=str(OUT / "barge.png"))
            print("  · state", page.evaluate("window.__as.state()"), "label", page.evaluate("document.getElementById('cLabel').textContent"), "cPrev", page.evaluate("document.getElementById('cPrev').textContent.length"), "of", len(REPLY))
            prev = page.evaluate("document.getElementById('cPrev').textContent.length")
            check("voice: the caption stopped part-way", 0 < prev < len(REPLY) * 0.6, f"{prev} of {len(REPLY)} characters")
            check("voice: it shows where the voice stopped", page.evaluate("document.getElementById('cPrev').textContent").endswith("…"))
            b.close()
            # interrupted late, at the sizes people use: what was said stays on screen, up to where the voice stopped
            for w, h in ((1280, 720), (1440, 900)):
                b, page = session(much_later, viewport=(w, h))
                for _ in range(500):
                    if page.evaluate("window.__as.voiceTiming().rows.some((r) => r.outcome === 'stopped')"): break
                    page.wait_for_timeout(100)
                page.wait_for_timeout(300)
                page.screenshot(path=str(OUT / f"barge-late-{w}x{h}.png"))
                v = page.evaluate("""() => { const q = (i) => document.getElementById(i), p = q('cPrev'), r = (e) => e.getBoundingClientRect();
                  return { text: p.textContent, top: p.scrollTop, client: p.clientHeight, scroll: p.scrollHeight, prevBottom: r(p).bottom, labelTop: r(q('cLabel')).top, textBottom: r(q('cText')).bottom, doneTop: r(q('doneBtn')).top, state: window.__as.state() }; }""")
                said = v["text"].removeprefix("助理：").removesuffix("…")
                check(f"{w}x{h}: interrupted late while listening", v["state"] == "listening" and 100 < len(said) < len(REPLY), f"{len(said)} of {len(REPLY)} characters")
                check(f"{w}x{h}: everything said is kept, from its first word", REPLY.startswith(said) and len(said) > 100)
                check(f"{w}x{h}: it ends where the voice stopped", v["text"].endswith("…"))
                check(f"{w}x{h}: that end is on screen", v["client"] > 40 and v["top"] + v["client"] >= v["scroll"] - 2, f"{v['top']}+{v['client']} of {v['scroll']}")
                check(f"{w}x{h}: your line stays visible below it", v["prevBottom"] <= v["labelTop"] and v["textBottom"] <= v["doneTop"])
                b.close()
            # stopped with the button: compare with what was showing, in the line kept above the next turn
            b, page = session(silence)
            page.wait_for_timeout(4000)
            page.click("#stopBtn"); page.wait_for_timeout(300)
            # Stop clears the conversation area and says so, so no wall of text appears there either
            check("Stop: it says everything stopped, with no wall of text", page.evaluate("document.getElementById('cText').textContent") == "已全部停止", page.evaluate("document.getElementById('cText').textContent")[:12])
            page.wait_for_timeout(2000)
            check("Stop: nothing keeps typing", page.evaluate("document.getElementById('cText').textContent") == "已全部停止")
            check("Stop: the full text is still there for a screen reader", page.evaluate("document.getElementById('srReply').textContent") == REPLY)
            page.screenshot(path=str(OUT / "stop.png"))
            b.close()
            # with content docked on screen, where the reply shows in the side panel
            note = {"kind": "note", "title": "故事", "points": ["第一点", "第二点"]}
            b, page = session(wav, dock_first=note)
            for _ in range(160):
                if page.evaluate("window.__as.voiceTiming().rows.some((r) => r.outcome === 'stopped')"): break
                page.wait_for_timeout(100)
            check("docked: content is on screen", page.evaluate("document.body.dataset.docked") == "1")
            side = page.evaluate("document.getElementById('sText').textContent.length")
            check("docked: the caption stopped part-way", 0 < side < len(REPLY) * 0.6, f"{side} of {len(REPLY)}")
            check("docked: it shows it was cut off", page.evaluate("document.getElementById('sText').textContent.endsWith('…')"))
            check("docked: the side panel says it's listening", "正在听" in page.evaluate("document.getElementById('sAsk').textContent"), page.evaluate("document.getElementById('sAsk').textContent")[:20])
            page.screenshot(path=str(OUT / "docked.png"))
            b.close()
            # a reply that finishes normally still shows in full
            b, page = session(silence, short_reply=True)
            page.wait_for_timeout(5000)
            check("uninterrupted: the whole reply shows", "放心" in page.evaluate("(document.getElementById('cPrev').textContent + document.getElementById('cText').textContent)") and "…" not in page.evaluate("document.getElementById('cPrev').textContent"))
            b.close()
    finally:
        srv.terminate()
        try: srv.wait(5)
        except subprocess.TimeoutExpired: srv.kill()
print("ALL PASS" if not fails else f"FAILED: {fails}")
sys.exit(1 if fails else 0)
