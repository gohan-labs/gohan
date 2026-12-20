"""② 烂笔头 step 3 (docs/gohan/61 §3 step 3, 61-ink-step3-brief §3): the two clickable examples on the conversation home page.
  python3 tests/e2e/ink3_examples_ui.py [evidence dir]
Isolated server: temporary HOME and SP_DATA_DIR (empty), a free port (never 4321), GOHAN_FAKE_LAUNCHD, agents / Google /
mail off, no real keys: ANTHROPIC_API_KEY is a placeholder and ANTHROPIC_BASE_URL points at a fake Messages server in this
script (nothing leaves the machine, nothing is paid). REPLY_STREAM=1, so the page's turns take the server's streaming
branch and the direct POST at the end takes the JSON branch. Silent (24 §2): muted Chromium, SILENCE_JS + SILENT injected
(aborts if speechSynthesis is still the system's own), /api/tts answered with silence in the browser; no microphone is
granted.
PROVES: the grey line is two buttons 「随口聊聊：今天还好，没再加需求」「交代一件事：帮我查周末的展览」, fully inside the window and
not clipped by the caption block or covered — or the whole group hidden and not reachable by Tab, never half — at 1440×900,
1280×720, 390×844, 375×667, 1280×680, 1280×650, 1366×620, 1280×600 (1440×900 and 1280×720 must show, side by side; 375×667
must hide; coordinator 12-11); measured again on resize and on leaving 看文字; aria-label 「<label><sentence>（示例，点一下就当你说了这句）」;
after a keyboard click the focus is in the type box, after a mouse click it is not; Tab reaches them (after the top
bar, before 「开始对话」) and Enter sends; the click shows the sentence as 「你」, a real /api/assistant/turn reaches the fake
model with exactly that sentence (no label) and its reply comes back on the page; both buttons are disabled at once; the
request carries `example` and the server's log has the author's line AND the reply with `example`; a typed copy of the
same words has no field; a failed example turn's 「再试一次」 sends the marker again and is logged with it; the JSON branch
keeps it too, and drops it for other words; 看文字 shows no examples; 「开始对话」 hides them at once; the old 「练一下口语」 line
is gone.
DOES NOT PROVE: a real model's reply or its web search (the fake model answers text only), how it sounds, a real
microphone, or the author's real data.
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
def until(p, js, t=15):
    end = time.time() + t
    while time.time() < end:
        if p.evaluate(js): return True
        time.sleep(0.1)
    return False

class Watchdog(Exception): pass
def _alarm(*_): raise Watchdog("ink3_examples_ui ran over 5 minutes — stopped (the servers are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(300)

CHAT, TASK = "今天还好，没再加需求", "帮我查周末的展览"
VIEWPORTS = [(1440, 900), (1280, 720), (390, 844), (375, 667), (1280, 680), (1280, 650), (1366, 620), (1280, 600)]
MUST_SHOW, MUST_HIDE = {(1440, 900), (1280, 720)}, {(375, 667)}  # coordinator 12-11; the rest: whole or hidden, never half

# ---- the fake Messages server: one sentence back, or a 400 when asked to fail ----
bodies, fail_next = [], [0]
def said_last(body):
    for m in reversed(body.get("messages", [])):
        if m.get("role") != "user": continue
        c = m.get("content")
        if isinstance(c, str): return c
        if isinstance(c, list):
            t = [b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text"]
            if t: return t[0]
    return ""
def sse(body):
    ev = lambda t, d: f"event: {t}\ndata: {json.dumps({'type': t, **d}, ensure_ascii=False)}\n\n"
    s = ev("message_start", {"message": {"id": "msg_fake", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}})
    s += ev("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
    s += ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": f"FAKE-REPLY 收到：{said_last(body)[:20]}。"}})
    s += ev("content_block_stop", {"index": 0})
    s += ev("message_delta", {"delta": {"stop_reason": "end_turn", "stop_sequence": None}, "usage": {"output_tokens": 5}})
    s += ev("message_stop", {})
    return s
class Fake(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        n = int(self.headers.get("content-length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}")
        if not self.path.startswith("/v1/messages"): self.send_response(404); self.end_headers(); return
        bodies.append(body)
        if fail_next[0] > 0:
            fail_next[0] -= 1
            out = json.dumps({"type": "error", "error": {"type": "invalid_request_error", "message": "fake failure for the retry check"}}).encode()
            self.send_response(400); self.send_header("content-type", "application/json"); self.send_header("content-length", str(len(out))); self.end_headers()
            self.wfile.write(out); return
        out = sse(body).encode()
        self.send_response(200); self.send_header("content-type", "text/event-stream"); self.send_header("content-length", str(len(out))); self.end_headers()
        self.wfile.write(out)

GROUP = """() => {
  const box = document.querySelector('#trace .exs');
  return { exists: !!box, hidden: !!box && (box.hidden || getComputedStyle(box).display === 'none'), rects: box ? box.getClientRects().length : 0,
           label: [...document.querySelectorAll('#trace button.ex')].map((b) => b.getAttribute('aria-label')) };
}"""
GEOM = """() => {
  const c = document.getElementById('center').getBoundingClientRect();
  return [...document.querySelectorAll('#trace button.ex')].map((b) => {
    const r = b.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    return { id: b.dataset.example, text: b.textContent, h: Math.round(r.height),
      inWindow: r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      inCenter: r.top >= c.top - 0.5 && r.bottom <= c.bottom + 0.5 && r.left >= c.left - 0.5 && r.right <= c.right + 0.5,
      onTop: !!top && (top === b || b.contains(top)), rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)], center: [Math.round(c.top), Math.round(c.bottom)] };
  });
}"""
CAPTURE = """
document.addEventListener('DOMContentLoaded', () => {
  window.__caps = [];
  const t = document.getElementById('cText'), l = document.getElementById('cLabel');
  new MutationObserver(() => window.__caps.push([l.textContent, t.textContent])).observe(t, { childList: true, characterData: true, subtree: true });
});
"""

def log_lines(data: Path):
    out = []
    d = data / "assistant"
    for f in sorted(d.glob("*.jsonl")) if d.exists() else []:
        out += [json.loads(l) for l in f.read_text().splitlines() if l.strip()]
    return sorted(out, key=lambda e: e["at"])

tmp = Path(tempfile.mkdtemp(prefix="gohan-ink3-"))
fake = Path(tempfile.mkdtemp(prefix="gohan-ink3-launchd-"))
model = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=model.serve_forever, daemon=True).start()
proc = None
try:
    home, data = tmp / "home", tmp / "data"
    home.mkdir(); data.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"), "GOHAN_FAKE_LAUNCHD": str(fake),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": str(tmp / "docs"), "REPLY_STREAM": "1",
           "ANTHROPIC_API_KEY": "dry-placeholder-not-a-key", "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{model.server_address[1]}", "MODEL_HEDGE_MS": "600000"}
    for key in ["OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FIRST_RUN", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_CLAUDE_BIN", "SP_CODEX_BIN", "MODEL_HEDGE_FALLBACK"]:
        env.pop(key, None)
    log_path = tmp / "server.log"
    log = log_path.open("w")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
    for _ in range(300):
        if proc.poll() is not None: raise RuntimeError("Server failed: " + log_path.read_text())
        try: urllib.request.urlopen(url + "/connections", timeout=1); break
        except Exception: time.sleep(.1)
    else: raise RuntimeError("Server did not start")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--mute-audio", "--autoplay-policy=no-user-gesture-required"])
        errors, sent = [], []
        def page(w, h):
            ctx = browser.new_context(viewport={"width": w, "height": h})
            ctx.route("**/api/tts", lambda r: r.fulfill(status=200, content_type="audio/pcm;rate=24000", body=b"\x00" * int(24000 * 2 * 0.2)))
            p = ctx.new_page()
            p.add_init_script(SILENCE_JS); p.add_init_script(SILENT); p.add_init_script(CAPTURE)
            p.on("pageerror", lambda e: errors.append(str(e)))
            p.on("request", lambda r: sent.append(json.loads(r.post_data or "{}")) if r.url.endswith("/api/assistant/turn") and r.method == "POST" else None)
            p.goto(url + "/?debug"); p.wait_for_selector("#trace button.ex", state="attached"); p.wait_for_timeout(300)
            if p.evaluate("String(window.speechSynthesis?.speak).includes('[native code]')"):
                raise SystemExit("speech is still the system's own — not silenced; aborting")
            return ctx, p
        idle = "window.__as.state() === 'idle' || window.__as.state() === 'listening'"

        # ---- 1. windows: both buttons wholly visible (inside the window and #center, not covered), or the group hidden ----
        for (w, h) in VIEWPORTS:
            ctx, p = page(w, h)
            g, grp = p.evaluate(GEOM), p.evaluate(GROUP)
            whole = len(g) == 2 and all(x["inWindow"] and x["inCenter"] and x["onTop"] for x in g)
            hidden = grp["exists"] and grp["hidden"] and grp["rects"] == 0
            check(f"{w}×{h}: two buttons, the server's sentences with their labels", [x["text"] for x in g] == [f"随口聊聊：{CHAT}", f"交代一件事：{TASK}"], str([x["text"] for x in g]))
            check(f"{w}×{h}: aria-label says what a click does", grp["label"] == [f"随口聊聊：{CHAT}（示例，点一下就当你说了这句）", f"交代一件事：{TASK}（示例，点一下就当你说了这句）"], str(grp["label"]))
            check(f"{w}×{h}: both wholly visible, or the whole group hidden — never half ({'shown' if whole else 'hidden' if hidden else 'HALF'})", whole != hidden, json.dumps(g, ensure_ascii=False))
            if (w, h) in MUST_SHOW: check(f"{w}×{h}: must be shown", whole)
            if (w, h) in MUST_HIDE: check(f"{w}×{h}: must be hidden", hidden)
            if hidden:
                tabs = []
                for _ in range(25):
                    p.keyboard.press("Tab"); tabs.append(p.evaluate("document.activeElement?.dataset?.example || ''"))
                check(f"{w}×{h}: hidden examples are not reachable by Tab", not any(tabs), str(tabs))
            if whole:
                check(f"{w}×{h}: touch height ≥ 44px", all(x["h"] >= 44 for x in g), str([x["h"] for x in g]))
                rows = sorted({x["rect"][1] for x in g})
                if w > 600 and (w, h) in MUST_SHOW: check(f"{w}×{h}: side by side when wider than 600", len(rows) == 1, json.dumps(g, ensure_ascii=False))
                if w <= 600: check(f"{w}×{h}: stacked on a phone", len(rows) == 2, json.dumps(g, ensure_ascii=False))
            check(f"{w}×{h}: the old 「练一下口语」 line is gone", "练一下口语" not in p.text_content("#trace"))
            if OUT: p.screenshot(path=str(OUT / f"home-{w}x{h}.png"))
            if (w, h) == (1440, 900):
                p.click("#viewToggle button[data-view='text']"); p.wait_for_timeout(600)
                check("看文字: no examples shown (D3)", p.evaluate("[...document.querySelectorAll('#trace button.ex')].every((b) => !b.offsetParent || !b.getClientRects().length)"))
                if OUT: p.screenshot(path=str(OUT / "text-view-1440x900.png"))
                p.set_viewport_size({"width": 375, "height": 667}); p.wait_for_timeout(300)
                p.click("#viewToggle button[data-view='voice']"); p.wait_for_timeout(600)
                g2, grp2 = p.evaluate(GEOM), p.evaluate(GROUP)
                check("leaving 看文字 in a 375×667 window: measured again, hidden (not half)", grp2["hidden"] and grp2["rects"] == 0, json.dumps([g2, grp2], ensure_ascii=False))
                p.set_viewport_size({"width": 1440, "height": 900}); p.wait_for_timeout(400)
                g3 = p.evaluate(GEOM)
                check("resizing back to 1440×900: shown again, both whole", not p.evaluate(GROUP)["hidden"] and len(g3) == 2 and all(x["inCenter"] and x["onTop"] for x in g3), json.dumps(g3, ensure_ascii=False))
            ctx.close()

        # ---- 2. keyboard: Tab to the first example, Enter ----
        ctx, p = page(1280, 720)
        order = []
        for _ in range(30):
            p.keyboard.press("Tab")
            a = p.evaluate("(() => { const e = document.activeElement; return e ? (e.dataset.example ? 'ex:' + e.dataset.example : (e.id || e.tagName)) : '' })()")
            order.append(a)
            if a == "ex:chat": break
        check("Tab reaches 「随口聊聊」", order[-1] == "ex:chat", str(order))
        if OUT: p.screenshot(path=str(OUT / "keyboard-focus-1280x720.png"))
        n0 = len(sent)
        p.keyboard.press("Enter")
        left = p.evaluate("[...document.querySelectorAll('#trace button.ex')].map((b) => b.disabled)")
        if not left: check("after the click the buttons are already removed (0 left — nothing to click twice)", True)
        else: check(f"after the click all {len(left)} buttons are disabled", all(left), str(left))
        check("keyboard click: focus moved to the type box", p.evaluate("document.activeElement?.id") == "typeInput", str(p.evaluate("document.activeElement?.id")))
        check("the reply from the fake model comes back on the page", until(p, "document.getElementById('cText').textContent.includes('FAKE-REPLY')"), p.text_content("#cText"))
        caps = p.evaluate("window.__caps")
        check("the sentence was shown as 「你」", any(l == "你" and t == CHAT for l, t in caps), str(caps[:6]))
        check("the request: the sentence, no label, example=chat, stream", sent[n0:n0 + 1] and sent[n0]["text"] == CHAT and sent[n0].get("example") == "chat" and sent[n0].get("stream") is True, str(sent[n0:]))
        check("the fake model got exactly the sentence", bodies and said_last(bodies[-1]) == CHAT, said_last(bodies[-1]) if bodies else "")
        if OUT: p.screenshot(path=str(OUT / "after-click-1280x720.png"))
        until(p, idle, 15)
        # the same words, typed
        p.fill("#typeInput", CHAT); p.press("#typeInput", "Enter")
        until(p, f"window.__caps.filter(c => c[1].includes('FAKE-REPLY')).length >= 2", 15)
        check("typed copy: the request has no example", sent[-1]["text"] == CHAT and "example" not in sent[-1], str(sent[-1]))
        ctx.close()

        # ---- 3. mouse click on the other example ----
        ctx, p = page(1440, 900)
        p.click("#trace button.ex[data-example='task']")
        check("mouse click: focus is NOT moved to the type box (no phone keyboard on a tap)", p.evaluate("document.activeElement?.id") != "typeInput", str(p.evaluate("document.activeElement?.id")))
        check("click 「交代一件事」: example=task, the sentence only", until(p, "document.getElementById('cText').textContent.includes('FAKE-REPLY')") and sent[-1]["text"] == TASK and sent[-1].get("example") == "task", str(sent[-1]))
        ctx.close()

        # ---- 4. 再试一次 keeps the marker ----
        ctx, p = page(1440, 900)
        fail_next[0] = 1
        n0 = len(sent)
        p.click("#trace button.ex[data-example='chat']")
        ok = until(p, "!!document.querySelector('#hint button.hintact')", 20)
        check("a failed example turn offers 「再试一次」", ok and "再试一次" in p.text_content("#hint"), p.text_content("#hint"))
        if OUT: p.screenshot(path=str(OUT / "retry-1440x900.png"))
        if ok:
            p.click("#hint button.hintact")
            until(p, "document.getElementById('cText').textContent.includes('FAKE-REPLY')", 15)
        check("再试一次 sends the sentence with example=chat again", len(sent) == n0 + 2 and all(s["text"] == CHAT and s.get("example") == "chat" for s in sent[n0:]), str(sent[n0:]))
        ctx.close()

        # ---- 5. 开始对话 hides the examples at once ----
        ctx, p = page(1440, 900)
        gone = p.evaluate("(() => { document.getElementById('startBtn').click(); return document.querySelectorAll('#trace button.ex').length; })()")
        check("「开始对话」 hides the examples at once (S2-4)", gone == 0, str(gone))
        until(p, "window.__as.state() !== 'thinking'", 15)
        check("still none after the greeting", p.evaluate("document.querySelectorAll('#trace button.ex').length") == 0)
        if OUT: p.screenshot(path=str(OUT / "after-start-1440x900.png"))
        check("nothing spoken by the system voice; page silenced", p.evaluate("String(window.speechSynthesis?.speak).includes('[native code]')") is False)
        ctx.close()
        check("no page errors", not errors, str(errors[:3]))
        browser.close()

    # ---- 6. the JSON branch (no `stream`), straight to the server ----
    page_ = urllib.request.urlopen(url + "/", timeout=5)
    cookie = "; ".join(c.split(";")[0] for c in page_.headers.get_all("set-cookie") or [])
    def post(body):
        req = urllib.request.Request(url + "/api/assistant/turn", method="POST", data=json.dumps(body, ensure_ascii=False).encode(),
                                     headers={"content-type": "application/json", "cookie": cookie, "origin": url, "sec-fetch-site": "same-origin"})
        return json.loads(urllib.request.urlopen(req, timeout=30).read())
    r1 = post({"text": TASK, "example": "task"})
    r2 = post({"text": "帮我查周末的展览吧", "example": "task"})
    check("JSON branch: replies came back", "FAKE-REPLY" in r1.get("reply", "") and "FAKE-REPLY" in r2.get("reply", ""), json.dumps([r1, r2], ensure_ascii=False)[:200])

    # ---- 7. the server's log ----
    lines = log_lines(data)
    rows = [(e["role"], e["text"] if e["role"] == "user" else e["text"][:10], e.get("example")) for e in lines]
    user = [e for e in lines if e["role"] == "user"]
    expect_user = [(CHAT, "chat"), (CHAT, None), (TASK, "task"), (CHAT, "chat"), (CHAT, "chat"), (TASK, "task"), ("帮我查周末的展览吧", None)]
    check("log: the author's lines, with example only where it was clicked / retried / matched", [(e["text"], e.get("example")) for e in user] == expect_user, json.dumps(rows, ensure_ascii=False))
    by_conv = {}
    for e in lines: by_conv.setdefault(e["conversationId"], []).append(e)
    pairs_ok = True
    for conv in by_conv.values():
        for i, e in enumerate(conv):
            if e["role"] == "assistant":
                u = next((x for x in reversed(conv[:i]) if x["role"] == "user"), None)
                if u is None or u.get("example") != e.get("example"): pairs_ok = False
    check("log: every reply carries the same example field as the author's line before it", pairs_ok and sum(1 for e in lines if e["role"] == "assistant" and e.get("example")) == 4, json.dumps(rows, ensure_ascii=False))
    if OUT:
        (OUT / "log.json").write_text(json.dumps([{k: e.get(k) for k in ["at", "role", "text", "example"]} for e in lines], ensure_ascii=False, indent=2))
finally:
    if proc: proc.terminate(); proc.wait(timeout=10)
    model.shutdown()
    shutil.rmtree(tmp, ignore_errors=True); shutil.rmtree(fake, ignore_errors=True)
print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
