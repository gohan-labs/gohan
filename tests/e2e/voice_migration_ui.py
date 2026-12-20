"""docs/gohan/38 step 3: the speech migration through the real page, the server's real /api/stt and /api/tts routes and
the real providers, with a FAKE OpenAI / Azure behind them (SP_FAKE_SPEECH) and a file played through Chromium's fake
microphone. Only the assistant's turn is stubbed in the browser (no model call).
  python3 tests/e2e/voice_migration_ui.py <out-dir>
Isolated: temporary HOME and SP_DATA_DIR, fake keys, a free port (never 4321), muted Chromium; the browser's own voice is
replaced before anything can speak (the test aborts otherwise). Everything is deleted at the end.
Proves: STT defaults to gpt-transcribe; STT success and failure; Azure 401 and a hung voice fall back to the system voice;
with no Azure key the system voice reads replies and nothing is sent to OpenAI's voice; the warnings on the settings page
and in `npm run doctor`. Does not prove: a real microphone, a real OpenAI or Azure account, or what the voice sounds like.
"""
import json, os, socket, subprocess, sys, tempfile, time, urllib.error, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from wp1c_voice_chain_silence import SILENT
from sim_audio import SILENCE_JS

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix="gohan-voice-out-")); OUT.mkdir(parents=True, exist_ok=True)
REPLY = "今天没有安排。"
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""), flush=True)
    if not ok: fails.append(name)
def run(*cmd): subprocess.run(cmd, check=True, capture_output=True, timeout=60)

with tempfile.TemporaryDirectory(prefix="gohan-voice-mig-", dir="/tmp") as tmp:
    aiff, wav = f"{tmp}/s.aiff", f"{tmp}/speech.wav"
    run("/usr/bin/say", "-v", "Tingting", "-o", aiff, "今天的日程有什么安排")  # written to a file, never played
    run("ffmpeg", "-v", "error", "-f", "lavfi", "-t", "2", "-i", "anullsrc=r=48000:cl=mono", "-i", aiff, "-f", "lavfi", "-t", "12", "-i", "anullsrc=r=48000:cl=mono",
        "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=mono[s];[0:a][s][2:a]concat=n=3:v=0:a=1", "-c:a", "pcm_s16le", wav)
    servers = []

    def start(name, extra):
        with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
        assert port != 4321
        data, scen = Path(tmp) / name / "data", Path(tmp) / name / "speech.json"
        (data / "nightly").mkdir(parents=True); (data / "nightly/config.json").write_text('{"enabled":false}')
        scen.write_text("{}")
        env = {k: v for k, v in os.environ.items() if not k.startswith(("ANTHROPIC", "OPENAI", "AZURE", "TTS_", "STT_", "SP_", "REPO_PATH", "JARVIS"))}
        env.update({"HOME": f"{tmp}/{name}", "PORT": str(port), "SP_DATA_DIR": str(data), "SP_FAKE_SPEECH": str(scen), "CLAUDE_PROJECTS_DIR": f"{tmp}/none",
                    "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": f"{tmp}/{name}/docs", "TTS_TIMEOUT_MS": "1500",
                    "ANTHROPIC_API_KEY": "disabled-for-test", "OPENAI_API_KEY": "disabled-for-test", **extra})
        log = open(OUT / f"server-{name}.log", "w")
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT)
        servers.append(proc)
        url = f"http://127.0.0.1:{port}"
        for _ in range(200):
            if proc.poll() is not None: raise RuntimeError("server failed: " + (OUT / f"server-{name}.log").read_text())
            try: urllib.request.urlopen(url, timeout=1); break
            except Exception: time.sleep(.1)
        else: raise RuntimeError("server did not start")
        scenario = lambda **s: scen.write_text(json.dumps(s))
        calls = lambda: [json.loads(l) for l in (Path(str(scen) + ".log").read_text().splitlines() if Path(str(scen) + ".log").exists() else [])]
        cookies[url] = "sp_session=" + (data / ".session-token").read_text().strip()
        return url, scenario, calls, env
    cookies = {}

    def post(url, path, body):
        req = urllib.request.Request(url + path, data=json.dumps(body).encode(), headers={"content-type": "application/json", "cookie": cookies[url], "origin": url})
        try: return urllib.request.urlopen(req, timeout=20).status
        except urllib.error.HTTPError as e: return e.code

    def health(url, wait_for=None):
        for _ in range(50):
            h = json.loads(urllib.request.urlopen(urllib.request.Request(url + "/api/health", headers={"cookie": cookies[url]}), timeout=5).read())
            v = next((c for c in h["checks"] if c["id"] == "voice"), None)
            if v and v["level"] != "checking" and (wait_for is None or wait_for(v)): return v
            time.sleep(.2)
        return v

    def voice_turn(pw, url, label):
        """One spoken turn through the fake microphone; manual send, as the author would."""
        b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={wav}", "--autoplay-policy=no-user-gesture-required"])
        ctx = b.new_context(permissions=["microphone"]); page = ctx.new_page()
        page.add_init_script(SILENT); page.add_init_script(SILENCE_JS)  # Web Audio through zero gain, then the system voice recorded, never spoken
        errors, turns = [], []
        page.on("pageerror", lambda e: errors.append(str(e)))
        def turn(route):
            turns.append(json.loads(route.request.post_data)["text"])
            route.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": REPLY, "show": None, "sessionId": "synthetic"}))
        ctx.route("**/api/assistant/turn", turn)
        page.goto(url + "/?debug"); page.wait_for_timeout(1500)
        if "[native code]" in page.evaluate("String(window.speechSynthesis.speak)"): b.close(); raise SystemExit("ABORT: speech not silenced")
        page.click("#startBtn")
        for _ in range(40):
            page.wait_for_timeout(500)
            if float(page.evaluate("window.__as.meter.peak")) > 0.1: break
        page.wait_for_timeout(3000)
        page.click("#doneBtn")
        hints = set()  # the page shows an STT error briefly, then listens again, so every hint is collected
        for _ in range(60):
            page.wait_for_timeout(100); hints.add(page.inner_text("#hint"))
        spoken = page.evaluate("window.__spoken.slice()")
        hint = " | ".join(h for h in hints if h); warn = "" if page.locator("#setupWarn").is_hidden() else page.inner_text("#setupWarn")
        page.screenshot(path=str(OUT / f"{label}.png"))
        return b, page, errors, turns, spoken, hint, warn

    try:
        with sync_playwright() as pw:
            # ---- A: OpenAI for STT, Azure for the voice (from an Azure key in .env, TTS_PROVIDER unset) ----
            url, scenario, calls, _ = start("azure", {"AZURE_SPEECH_KEY": "disabled-for-test", "AZURE_SPEECH_REGION": "eastus"})
            scenario(stt="ok", tts="ok")
            b, page, errors, turns, spoken, hint, warn = voice_turn(pw, url, "a1-ok")
            check("STT success: the transcript becomes the turn", turns == ["今天的日程有什么安排"], str(turns))
            stt = [c for c in calls() if c["kind"] == "stt"]
            check("STT uses gpt-transcribe by default", bool(stt) and stt[-1]["model"] == "gpt-transcribe", str(stt[-1:]))
            check("an Azure key in .env reads the reply with Azure", any(c["kind"] == "tts" and c["host"] == "eastus.tts.speech.microsoft.com" for c in calls()), str(calls()[-1:]))
            check("the cloud voice spoke, not the system voice", REPLY not in spoken, str(spoken))
            check("voice check is fine", health(url)["ok"], health(url)["line"])
            check("no page errors (ok)", not errors, str(errors[:1])); b.close()

            scenario(stt="fail", tts="ok")
            b, page, errors, turns, spoken, hint, warn = voice_turn(pw, url, "a2-stt-fail")
            check("STT failure: no turn is sent", turns == [], str(turns))
            check("STT failure: the page says to type instead", "打字" in hint, hint)
            check("no page errors (stt fail)", not errors, str(errors[:1])); b.close()

            scenario(stt="ok", tts="401")
            b, page, errors, turns, spoken, hint, warn = voice_turn(pw, url, "a3-azure-401")
            check("Azure 401: the system voice reads the reply", REPLY in spoken, str(spoken))
            check("Azure 401: the page names Azure and the fix", "Azure" in warn and "密钥" in warn, warn)
            v = health(url, lambda v: not v["ok"])
            check("Azure 401: the voice check says key or subscription, in plain words", not v["ok"] and "Azure 语音拒绝了密钥（401）" in v["line"] and "订阅" in v["line"], v["line"])
            settings = b.new_page(); settings.add_init_script(SILENCE_JS); settings.goto(url + "/connections")
            # polled from here: the page's CSP can refuse a string passed to wait_for_function (it did once, 2026-11-26)
            for _ in range(75):
                box = settings.inner_text("#healthBox")
                if "Azure" in box: break
                settings.wait_for_timeout(200); settings.screenshot(path=str(OUT / "a3-settings.png"), full_page=True)
            check("Azure 401: the settings page shows the same warning", "Azure 语音拒绝了密钥" in box, box[:200])
            check("no page errors (401)", not errors, str(errors[:1])); b.close()

            scenario(stt="ok", tts="hang")
            b, page, errors, turns, spoken, hint, warn = voice_turn(pw, url, "a4-tts-timeout")
            check("TTS timeout: the system voice reads the reply", REPLY in spoken, str(spoken))
            # two more replies time out (sent straight to the route, the same request the page makes)
            for _ in range(2): page.evaluate("fetch('/api/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '好的。', stream: true }) }).then((r) => r.status)")
            v = health(url, lambda v: "连续" in v["line"])
            n = int(v["line"].split("连续 ")[1].split(" 次")[0]) if "连续 " in v["line"] else 0
            # the 401s above count too: nothing has succeeded since, so it is one run of fallbacks
            check("repeated fallbacks: the voice check says so", n >= 3 and "改用了系统自带的声音" in v["line"], v["line"])
            check("no page errors (timeout)", not errors, str(errors[:1])); b.close()

            # ---- B: no Azure key, TTS_PROVIDER unset → the system voice by design (author 2026-11-26) ----
            url, scenario, calls, _ = start("noazure", {})
            scenario(stt="ok", tts="ok")
            b, page, errors, turns, spoken, hint, warn = voice_turn(pw, url, "b1-system-voice")
            check("no Azure key: the system voice reads the reply", REPLY in spoken, str(spoken))
            check("no Azure key: nothing is sent to a cloud voice", not any(c["kind"] == "tts" for c in calls()), str(calls()))
            check("no Azure key: no warning on the page", warn == "", warn)
            check("no Azure key: the voice check is fine", health(url)["ok"], health(url)["line"])
            for _ in range(3): post(url, "/api/tts", {"text": "好的。", "stream": True})
            v = health(url)
            check("no Azure key: four replies in the system voice are not counted as failures", v["ok"] and "连续" not in v["line"], v["line"])
            settings = b.new_page(); settings.add_init_script(SILENCE_JS); settings.goto(url + "/connections")
            settings.wait_for_selector("[data-provider=azure]")
            card = settings.inner_text("[data-provider=azure]"); settings.screenshot(path=str(OUT / "b1-settings.png"), full_page=True)
            check("settings card: says the system voice reads replies", "没有 Azure 密钥：回复用系统自带的声音。想要更自然的声音，可以填 Azure 密钥。" in card, card)
            openai = settings.inner_text("[data-provider=openai]")
            check("settings card: OpenAI no longer says it reads aloud", "朗读" not in openai, openai)
            check("no page errors (system voice)", not errors, str(errors[:1])); b.close()

            # ---- D (review S2): Azure connected on the settings page, refused (401), then removed or replaced ----
            url, scenario, calls, _ = start("azurepage", {"SP_FAKE_PROVIDERS": "1"})
            check("D: Azure connects on the page", post(url, "/api/connections/connect", {"id": "azure", "key": "good-key-1234567890-aaaa", "region": "eastus"}) == 200)
            scenario(stt="ok", tts="401")
            post(url, "/api/tts", {"text": "好的。", "stream": True})
            v = health(url, lambda v: not v["ok"])
            check("D: the 401 shows", "Azure 语音拒绝了密钥（401）" in v["line"], v["line"])
            check("D: Azure is removed", post(url, "/api/connections/disconnect", {"id": "azure"}) == 200)
            v = health(url, lambda v: v["ok"])
            check("D: after removing the key the 401 warning is gone", v["ok"], v["line"])
            post(url, "/api/connections/connect", {"id": "azure", "key": "good-key-1234567890-aaaa", "region": "eastus"})
            post(url, "/api/tts", {"text": "好的。", "stream": True})
            v = health(url, lambda v: not v["ok"])
            check("D: refused again with the key back", "401" in v["line"], v["line"])
            check("D: a new key is saved", post(url, "/api/connections/connect", {"id": "azure", "key": "good-key-1234567890-bbbb", "region": "eastus"}) == 200)
            v = health(url, lambda v: v["ok"])
            check("D: after a new key the old 401 warning is gone (before any reply)", v["ok"], v["line"])

            # ---- C: she set the old models herself → respected, and warned (within 60 days of 2027-01-06, or after it) ----
            url, scenario, calls, env = start("oldmodels", {"TTS_PROVIDER": "openai", "STT_MODEL": "whisper-1"})
            scenario(stt="ok", tts="ok")
            urllib.request.urlopen(urllib.request.Request(url + "/api/tts", data=json.dumps({"text": "好的。"}).encode(), headers={"content-type": "application/json", "cookie": cookies[url]}), timeout=10).read()
            tts = [c for c in calls() if c["kind"] == "tts"]
            check("TTS_PROVIDER=openai is respected", bool(tts) and tts[-1]["host"] == "api.openai.com" and tts[-1]["model"] == "gpt-4o-mini-tts", str(tts))
            doctor = subprocess.run(["node", "--import", "tsx", "src/doctor.ts"], cwd=ROOT, env=env, capture_output=True, text=True, timeout=120)
            (OUT / "doctor.txt").write_text(doctor.stdout + doctor.stderr)
            line = next((l for l in doctor.stdout.splitlines() if "朗读" in l or "识别" in l), "")
            check("doctor: warns the OpenAI voice shuts down 2027-01-06, and what to do", ("gpt-4o-mini-tts 将在 2027-01-06 停用" in line or "gpt-4o-mini-tts 已在 2027-01-06 停用" in line) and "Azure" in line, line or doctor.stdout[-300:])
            check("doctor: exits non-zero while there is a warning", doctor.returncode == 1, str(doctor.returncode))
    finally:
        for p in servers:
            p.terminate()
            try: p.wait(5)
            except subprocess.TimeoutExpired: p.kill()
print("ALL PASS" if not fails else f"FAILED: {fails}")
print("Evidence: a file through a fake microphone and fake speech services. Not a real microphone, account or speaker.")
sys.exit(1 if fails else 0)
