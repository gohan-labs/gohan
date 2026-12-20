"""docs/gohan/61 step 7 (B2; B3 = brief §6.1: 「上周」) — the week_summary tool in a conversation: the 「上周」 card, its panel, a day link, in a real
(muted) browser.
  python3 tests/e2e/ink7_week_talk_ui.py [screenshot dir]
Isolated server on a free port (never 4321), temp HOME and data folder with FICTIONAL data (tests/e2e/fixture_ink7.ts: the
last week that ended has two patterns, one whose words carry <img onerror> and ASCII quotes), GOHAN_FAKE_LAUNCHD, agents /
Google / mail off, no real keys: ANTHROPIC_API_KEY is a placeholder and ANTHROPIC_BASE_URL points at a fake Messages server in
this script (nothing leaves the machine, nothing is paid). The turn goes through the REAL server chain (week_summary →
weekSummary with today's grants → weekForModel → the quote check → TurnResult.show). Muted Chromium with SILENCE_JS + SILENT
(24 §2); /api/tts answers silent PCM and /api/stt an empty transcript; the microphone is Chromium's fake device playing
silence (ffmpeg anullsrc). A 4-minute watchdog; the server and temp folders are removed on exit.
PROVES:
  - 「这周怎么样」 → the fake model calls week_summary; the tool_result it gets next holds only {state, from, to, lines:[{text,
    days}]}, both lines, no quote character, no pattern / item / conversation id;
  - the card under the reply: 「上周 · M 月 D 日–…」, the first line, 「周一、周三」, 「共 2 条」; no 「」, no ice line; the reply is
    the fake model's retelling, unchanged (no 「那天的原话我没核对上」), TurnResult.quotes empty, show.kind week;
  - 打开详情 opens the panel: 「烂笔头 · 上周」, both lines (the <img> as text, nothing run), each line's days as links
    /ink#/d/<day> (aria-label with the date), 「去烂笔头看 →」 to /ink#/; 390 wide: no sideways scroll, day links ≥ 32 px high;
  - clicking a day in the panel (listening, nothing pending) opens that day in the 烂笔头 in the same tab (hash #/d/<day>,
    its title in the middle column).
DOES NOT PROVE: a real model choosing the tool or saying only the first line, real speech, the author's data, a screen reader.
"""
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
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
def shot(p, name):
    if OUT: p.screenshot(path=str(OUT / f"{name}.png"))
def settle(p):
    """wait for the finite animations (the panel sliding in) — never the endless ones (the listening pulse); 3 s at most"""
    p.evaluate("""() => Promise.race([new Promise((ok) => setTimeout(ok, 3000)),
      Promise.all(document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => a.finished.catch(() => null)))])""")
def until(p, js, t=15):
    end = time.time() + t
    while time.time() < end:
        if p.evaluate(js): return True
        time.sleep(0.1)
    return False

class Watchdog(Exception): pass
def _alarm(*_): raise Watchdog("ink7_week_talk_ui ran over 4 minutes — stopped (the servers are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(240)

TODAY = time.strftime("%Y-%m-%d")
WEEK = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
md = lambda d: f"{int(d[5:7])} 月 {int(d[8:10])} 日"
def week_range(a, b): return f"{md(a)}–{int(b[8:10])} 日" if a[:7] == b[:7] else f"{md(a)}–{md(b)}"
QUOTES = set("「」『』“”‘’\"＂｢｣〝〞〟⟦⟧")
RETOLD = "上周，12 月 7 日到 13 日：你两次提到临时需求插进来。还有一条，要听吗？"

# ---- the fake Messages server (the model) ----
bodies = []
tool_results = []
results = []
def sse(body):
    msgs = body.get("messages", [])
    last = msgs[-1] if msgs else {}
    after = isinstance(last.get("content"), list) and [b for b in last["content"] if isinstance(b, dict) and b.get("type") == "tool_result"]
    ev = lambda t, d: f"event: {t}\ndata: {json.dumps({'type': t, **d}, ensure_ascii=False)}\n\n"
    s = ev("message_start", {"message": {"id": "msg_fake", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}})
    if not after:
        s += ev("content_block_start", {"index": 0, "content_block": {"type": "tool_use", "id": f"toolu_fake_{len(bodies)}", "name": "week_summary", "input": {}}})
        s += ev("content_block_delta", {"index": 0, "delta": {"type": "input_json_delta", "partial_json": "{}"}})
        stop = "tool_use"
    else:
        for b in after: tool_results.append(b.get("content") if isinstance(b.get("content"), str) else json.dumps(b.get("content"), ensure_ascii=False))
        s += ev("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
        s += ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": RETOLD}})
        stop = "end_turn"
    s += ev("content_block_stop", {"index": 0})
    s += ev("message_delta", {"delta": {"stop_reason": stop, "stop_sequence": None}, "usage": {"output_tokens": 5}})
    s += ev("message_stop", {})
    return s
class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        if not self.path.startswith("/v1/messages"): self.send_response(404); self.end_headers(); return
        bodies.append(body)
        out = sse(body).encode()
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("content-length", str(len(out))); self.end_headers()
        self.wfile.write(out)

tmp = Path(tempfile.mkdtemp(prefix="gohan-ink7t-", dir="/tmp")).resolve()
model = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=model.serve_forever, daemon=True).start()
proc = None
try:
    home, data, fake = tmp / "home", tmp / "data", tmp / "launchd"
    (home / "Documents").mkdir(parents=True); (data / "nightly").mkdir(parents=True); (fake / "LaunchAgents").mkdir(parents=True)
    (fake / "LaunchAgents/com.speakingpractice.nightly.plist").write_text("<plist/>"); (fake / "loaded.json").write_text('["com.speakingpractice.nightly"]')
    fx = json.loads(subprocess.run(["npx", "tsx", "tests/e2e/fixture_ink7.ts", str(data), TODAY], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip().splitlines()[-1])
    hush = tmp / "hush.wav"  # a quiet microphone: nothing is ever heard as speech
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-t", "60", "-i", "anullsrc=r=48000:cl=mono", "-c:a", "pcm_s16le", str(hush)], check=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"), "GOHAN_FAKE_LAUNCHD": str(fake),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": str(tmp / "docs"),
           "ANTHROPIC_API_KEY": "dry-placeholder-not-a-key", "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{model.server_address[1]}", "MODEL_HEDGE_MS": "600000"}
    for key in ["OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FIRST_RUN", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_CLAUDE_BIN", "SP_CODEX_BIN", "REPLY_STREAM", "MODEL_HEDGE_FALLBACK", "WIKI_REPOS"]:
        env.pop(key, None)
    log_path = tmp / "server.log"
    log = log_path.open("w")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
    for _ in range(300):
        if proc.poll() is not None: raise RuntimeError("Server failed: " + log_path.read_text())
        try: urllib.request.urlopen(url + "/connections", timeout=1); break
        except Exception: time.sleep(.1)
    else: raise RuntimeError("Server did not start")

    HEAD = f"上周 · {week_range(fx['from'], fx['to'])}"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", f"--use-file-for-fake-audio-capture={hush}", "--autoplay-policy=no-user-gesture-required"])
        errors = []
        def on_response(r):
            if "/api/assistant/turn" in r.url and r.request.method == "POST":
                try: results.append(r.json())
                except Exception: results.append({})
        def context(w, h):
            ctx = browser.new_context(viewport={"width": w, "height": h}, permissions=["microphone"])
            ctx.route("**/api/tts", lambda r: r.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x00" * int(24000 * 2 * 0.2)))
            ctx.route("**/api/stt*", lambda r: r.fulfill(status=200, content_type="application/json", body='{"raw_transcript": ""}'))
            p = ctx.new_page()
            p.add_init_script(SILENCE_JS); p.add_init_script(SILENT)
            p.on("pageerror", lambda e: errors.append(str(e)))
            p.on("response", on_response)
            p.goto(url + "/?debug"); p.wait_for_selector("#typeInput")
            if p.evaluate("String(window.speechSynthesis?.speak).includes('[native code]')"):
                raise SystemExit("speech is still the system's own — not silenced; aborting")
            p.evaluate("window.__as.silence(600000, 600000, 600000)")
            return ctx, p
        listening = lambda p, t=20: until(p, "document.body.dataset.state === 'listening'", t)
        def send(p, text):
            n = len(results)
            p.fill("#typeInput", text); p.press("#typeInput", "Enter")
            end = time.time() + 30
            while time.time() < end and len(results) <= n: p.wait_for_timeout(100)
            listening(p)
            return results[-1] if len(results) > n else None

        for (w, h) in [(1440, 900), (390, 844)]:
            ctx, p = context(w, h)
            p.click("#startBtn"); listening(p)
            nt = len(tool_results)
            res = send(p, "这周怎么样？") or {}
            raw = tool_results[nt] if len(tool_results) > nt else ""
            if w == 1440:
                try: r = json.loads(raw)
                except Exception: r = {}
                texts = [l.get("text", "") for l in r.get("lines", [])]
                check("the next model input: only {state, from, to, lines:[{text, days}]}, both lines",
                      sorted(r.keys()) == ["from", "lines", "state", "to"] and r.get("state") == "ready" and len(texts) == 2 and all(sorted(l.keys()) == ["days", "text"] for l in r["lines"]), raw)
                check("   …no quote character in the lines (ASCII quotes of the <img> line taken out too)", texts and not any(c in QUOTES for t in texts for c in t), json.dumps(texts, ensure_ascii=False))
                check("   …no pattern / item / conversation id", not any(b in raw for b in ["pt_e2e", "i_m1", "i_w1", "chat:", "c_", "wk_", ".json"]), raw)
                check("reply = the fake model's retelling, unchanged; quotes empty; show.kind week",
                      res.get("reply") == RETOLD and not res.get("quotes") and (res.get("show") or {}).get("kind") == "week", json.dumps(res, ensure_ascii=False)[:400])
            card = p.evaluate("""() => { const c = document.querySelector('#tcardSlot .tcard'); if (!c) return null;
                return { title: c.querySelector('.tc-k')?.textContent, lines: [...c.querySelectorAll('.tc-l')].map((l) => l.textContent), warn: c.querySelectorAll('.tc-l.warn').length, quote: c.classList.contains('quote') }; }""")
            want = [fx["lineA"], "周一、周三", "共 2 条"]
            check(f"{w}: the card 「{HEAD}」 / first line / 周一、周三 / 共 2 条; no 「」, not ice, not the 原话 card",
                  bool(card) and card["title"] == HEAD and card["lines"] == want and card["warn"] == 0 and not card["quote"] and "「" not in "".join(card["lines"]), json.dumps(card, ensure_ascii=False))
            settle(p); p.wait_for_timeout(200)
            rng = p.evaluate("""() => { const r = document.querySelector('#tcardSlot .tc-k .tc-range'); return r && [r.textContent, getComputedStyle(r).whiteSpace, r.getClientRects().length]; }""")
            check(f"{w}: the card's date range is one unbroken piece (B3 §6.9)", rng == [week_range(fx['from'], fx['to']), "nowrap", 1], str(rng))
            shot(p, f"week-card-{w}")
            p.click("#tcardSlot .tc-act"); until(p, "document.body.dataset.docked === '1'", 5); p.wait_for_timeout(300)
            panel = p.evaluate("""() => { const pn = document.getElementById('panel');
                return { kicker: pn.querySelector('.meta span')?.textContent, h2: pn.querySelector('h2')?.textContent,
                  lines: [...pn.querySelectorAll('ol.wklines li .wkt')].map((t) => t.firstChild?.textContent ?? ''),
                  days: [...pn.querySelectorAll('ol.wklines li')].map((li) => [...li.querySelectorAll('.wkdays a')].map((a) => [a.getAttribute('href'), a.textContent, a.getAttribute('aria-label'), Math.round(a.getBoundingClientRect().height)])),
                  imgs: pn.querySelectorAll('img').length, pwned: window.__pwned === 1,
                  foot: [...pn.querySelectorAll('.foot a')].map((a) => [a.textContent, a.getAttribute('href')]),
                  overflow: document.documentElement.scrollWidth > innerWidth + 1 }; }""")
            lineB_model = "".join(c for c in fx["lineB"] if c not in QUOTES)
            check(f"{w}: panel 「烂笔头 · 上周」, heading {HEAD!r}, both lines (the <img> as text, nothing run)",
                  panel["kicker"] == "烂笔头 · 上周" and panel["h2"] == HEAD and [l.strip() for l in panel["lines"]] == [fx["lineA"], lineB_model] and panel["imgs"] == 0 and not panel["pwned"], json.dumps(panel, ensure_ascii=False))
            dd = [[f"/ink#/d/{fx['mon']}", "周一", f"{md(fx['mon'])} 周一"], [f"/ink#/d/{fx['wed']}", "周三", f"{md(fx['wed'])} 周三"]]
            check(f"{w}:    …each line's days link /ink#/d/<day> with the date in aria-label", [[d[:3] for d in ds] for ds in panel["days"]] == [dd, dd], json.dumps(panel["days"], ensure_ascii=False))
            check(f"{w}:    …「去烂笔头看 →」 to /ink#/", panel["foot"] == [["去烂笔头看 →", "/ink#/"]], json.dumps(panel["foot"], ensure_ascii=False))
            if w == 390:
                check("390: no sideways scroll with the panel; day links ≥ 32 px high", not panel["overflow"] and all(d[3] >= 32 for ds in panel["days"] for d in ds), json.dumps(panel["days"]))
            settle(p); p.wait_for_timeout(300) # the panel slid in: no blur
            prng = p.evaluate("""() => { const r = document.querySelector('#panel h2 .tc-range'); return r && [getComputedStyle(r).whiteSpace, r.getClientRects().length]; }""")
            check(f"{w}: the panel heading's date range never breaks", prng == ["nowrap", 1], str(prng))
            shot(p, f"week-panel-{w}")
            if w == 1440:
                p.click(f"#panel ol.wklines li:first-child .wkdays a[href='/ink#/d/{fx['wed']}']")
                p.wait_for_url(f"**/ink#/d/{fx['wed']}", timeout=10000)
                p.wait_for_selector("#view h1", timeout=10000); p.wait_for_timeout(300)
                h1 = p.evaluate("document.querySelector('#view h1')?.textContent.trim() || ''")
                check("clicking 周三 in the panel opens that day in the 烂笔头 (same tab, #/d/<day>, its title)",
                      p.evaluate("location.pathname + location.hash") == f"/ink#/d/{fx['wed']}" and md(fx["wed"]) in h1, f"{p.url} {h1!r}")
                shot(p, "week-day-1440")
            ctx.close()
        check("no page errors", not errors, errors[:3])
        browser.close()
finally:
    if proc: proc.terminate(); proc.wait(timeout=10)
    model.shutdown()
    shutil.rmtree(tmp, ignore_errors=True)
print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
