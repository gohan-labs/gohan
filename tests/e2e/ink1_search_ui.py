"""② 烂笔头 step 1 (docs/gohan/61 §3 step 1, 61-ink-step1-brief §3 #10): daily pages in the ordinary search — the search box and
the real turn chain.
  python3 tests/e2e/ink1_search_ui.py [evidence dir]
Isolated server: temporary HOME and SP_DATA_DIR holding two made-up days (stored records + day pages + consent), a free port
(never 4321), GOHAN_FAKE_LAUNCHD, agents / Google / mail off, no real keys: ANTHROPIC_API_KEY is a placeholder and
ANTHROPIC_BASE_URL points at a fake Messages server in this script (nothing leaves the machine, nothing is paid). Muted
Chromium (--mute-audio). SILENCE_JS / SILENT are not injected: the 烂笔头 page (wiki.html, wiki.js) has no speech, audio or
microphone code and nothing here starts a conversation in a browser (the turn goes over HTTP); the page's
speechSynthesis.speak is replaced with a counter and must stay 0.
PROVES: in the 烂笔头 search box, 「加需求」 and 「昨天」 both list yesterday (「<date> 的一天」) with the item's words, clicking it
opens #/d/<date> with that day's page; the held item (mixed with a revoked project) and the summary are not in the box's
results; GET /api/wiki/search answers slug / title / snippet only (no untrusted, items, projects). Real chain: POST
/api/assistant/turn → the server's assistant → fake model asks search_wiki("加需求") → the tool_result the fake model
receives has yesterday's item with its ref, and not the held item, the summary or a conversation id; it is saved to the
evidence dir.
DOES NOT PROVE: what a real model does with the result (61 step 2), the author's real data, or voice.
"""
import json
import os
from datetime import datetime, timedelta, timezone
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
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else None
if OUT: OUT.mkdir(parents=True, exist_ok=True)
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"), flush=True)
    fails += 0 if ok else 1

class Watchdog(Exception): pass
def _alarm(*_): raise Watchdog("ink1_search_ui ran over 3 minutes — stopped (the servers are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(180)

now = datetime.now().astimezone()
TODAY = now.strftime("%Y-%m-%d")
Y = (now - timedelta(days=1)).strftime("%Y-%m-%d")
D2 = (now - timedelta(days=2)).strftime("%Y-%m-%d")
def iso(day, hh, mm=0):  # local wall clock of `day` → UTC ISO with milliseconds (as assistant.ts logs it)
    return datetime.strptime(f"{day} {hh:02d}:{mm:02d}", "%Y-%m-%d %H:%M").astimezone().astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")

def write(p: Path, obj):
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(obj, ensure_ascii=False, indent=2))

def fill(data: Path, home: Path):
    secret = f"proj:{home}/code/quiet-heron"
    write(data / "consent.json", {secret: {"granted": False, "at": "x", "label": "quiet-heron", "path": f"{home}/code/quiet-heron"}})
    a1, b1 = iso(Y, 18), iso(D2, 10)
    said = lambda conv, at, t: {"id": f"chat:{conv}:{at}", "source": "assistant", "at": at, "text": f"author said: {t}", "untrusted": False, "meta": {"session": conv}}
    write(data / "wiki" / "traces" / f"{Y}.json", {"date": Y, "collectedAt": "", "sources": [], "traces": [
        said("s_tue", a1, "今天又被临时加需求，有点烦"),
        {"id": "cc:heron-1", "source": "claude-code", "projectId": secret, "at": iso(Y, 11), "text": "改了 quiet-heron 的登录", "untrusted": True}]})
    write(data / "wiki" / "traces" / f"{D2}.json", {"date": D2, "collectedAt": "", "sources": [], "traces": [said("s_mon", b1, "周一去爬山了")]})
    day = lambda date, items: {"date": date, "summary": f"SUMMARY-SECRET-{date} 模型写的一段话", "summarySources": [], "items": items, "observed": [], "questions": [], "answers": [], "status": "done", "created_at": f"{date}T22:00:00Z"}
    write(data / "wiki" / "days" / f"{Y}.json", day(Y, [
        {"id": "i_felt1", "kind": "felt", "text": "今天又被临时加需求，有点烦", "sources": [f"chat:s_tue:{a1}"], "verbatim": True},
        {"id": "i_mixed", "kind": "did", "text": "HELD-MIXED 把 quiet-heron 的登录改完了，又加需求", "sources": [f"chat:s_tue:{a1}", "cc:heron-1"]}]))
    write(data / "wiki" / "days" / f"{D2}.json", day(D2, [{"id": "i_hike", "kind": "did", "text": "周一去爬山了", "sources": [f"chat:s_mon:{b1}"]}]))

# ---- the fake Messages server (the model): search_wiki("加需求"), then one sentence ----
bodies = []
def sse(body):
    msgs = body.get("messages", [])
    last = msgs[-1] if msgs else {}
    after = isinstance(last.get("content"), list) and any(isinstance(b, dict) and b.get("type") == "tool_result" for b in last["content"])
    ev = lambda t, d: f"event: {t}\ndata: {json.dumps({'type': t, **d}, ensure_ascii=False)}\n\n"
    s = ev("message_start", {"message": {"id": "msg_fake", "type": "message", "role": "assistant", "model": body.get("model"), "content": [], "stop_reason": None, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1}}})
    if not after:
        s += ev("content_block_start", {"index": 0, "content_block": {"type": "tool_use", "id": "toolu_fake_1", "name": "search_wiki", "input": {}}})
        s += ev("content_block_delta", {"index": 0, "delta": {"type": "input_json_delta", "partial_json": json.dumps({"query": "加需求"}, ensure_ascii=False)}})
    else:
        s += ev("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
        s += ev("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": "昨天你说又被临时加需求了。"}})
    s += ev("content_block_stop", {"index": 0})
    s += ev("message_delta", {"delta": {"stop_reason": "end_turn" if after else "tool_use", "stop_sequence": None}, "usage": {"output_tokens": 5}})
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

tmp = Path(tempfile.mkdtemp(prefix="gohan-ink1-"))
fake = Path(tempfile.mkdtemp(prefix="gohan-ink1-launchd-"))
model = ThreadingHTTPServer(("127.0.0.1", 0), Fake)
threading.Thread(target=model.serve_forever, daemon=True).start()
proc = None
try:
    home, data = tmp / "home", tmp / "data"
    home.mkdir(); data.mkdir()
    fill(data, home)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "none"), "GOHAN_FAKE_LAUNCHD": str(fake),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": str(tmp / "docs"),
           "ANTHROPIC_API_KEY": "dry-placeholder-not-a-key", "ANTHROPIC_BASE_URL": f"http://127.0.0.1:{model.server_address[1]}", "MODEL_HEDGE_MS": "600000"}
    for key in ["OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FIRST_RUN", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "SP_CLAUDE_BIN", "SP_CODEX_BIN", "REPLY_STREAM", "MODEL_HEDGE_FALLBACK"]:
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
        browser = pw.chromium.launch(args=["--mute-audio"])
        ctx = browser.new_context(viewport={"width": 1280, "height": 800})
        p = ctx.new_page()
        p.add_init_script("window.__spoke = 0; if (window.speechSynthesis) window.speechSynthesis.speak = () => { window.__spoke++; };")
        errors, api = [], []
        p.on("pageerror", lambda e: errors.append(str(e)))
        p.on("response", lambda r: api.append(r) if "/api/wiki/search" in r.url else None)
        p.goto(url + "/ink"); p.wait_for_selector("#view")
        for q, name in [("加需求", "words"), ("昨天", "date")]:
            api.clear()
            p.fill("#q", q)
            p.wait_for_selector(f'#view a.hit[href="#/d/{Y}"]', timeout=10000)
            hit = p.locator(f'#view a.hit[href="#/d/{Y}"]')
            check(f"「{q}」: one hit for yesterday, titled 「{Y} 的一天」", hit.count() == 1 and hit.locator(".t").inner_text().strip() == f"{Y} 的一天", hit.count())
            snippet = hit.locator(".s").inner_text()
            check(f"「{q}」: the item's words are shown", "今天又被临时加需求，有点烦" in snippet, snippet)
            view = p.inner_text(".inkpage")  # 61 step 5: the whole 烂笔头 (three columns), not only the results
            check(f"「{q}」: no held item, no summary", "HELD-MIXED" not in view and "SUMMARY-SECRET" not in view and "quiet-heron" not in view, view[:300])
            body = json.loads(api[-1].text()) if api else {}
            keys = sorted({k for h in body.get("hits", []) for k in h})
            check(f"「{q}」: /api/wiki/search answers slug/title/snippet only", keys == ["slug", "snippet", "title"], str(keys))
            if OUT: p.screenshot(path=str(OUT / f"search-{name}.png"))
            hit.click()
            p.wait_for_selector("#view h1.ptitle")
            check(f"「{q}」: clicking opens #/d/{Y} with that day", p.evaluate("location.hash") == f"#/d/{Y}" and f"{int(Y[5:7])} 月 {int(Y[8:10])} 日" in p.inner_text("#view h1.ptitle"), p.evaluate("location.hash"))
            if OUT and name == "words": p.screenshot(path=str(OUT / "day-page.png"))
            p.goto(url + "/ink#/"); p.wait_for_selector("#view")
        check("nothing spoken, no page errors", p.evaluate("window.__spoke") == 0 and not errors, str(errors[:3]))
        browser.close()

    # ---- the real chain: the server's assistant asks the fake model; the model calls search_wiki("加需求") ----
    page = urllib.request.urlopen(url + "/wiki", timeout=5)
    cookie = "; ".join(c.split(";")[0] for c in page.headers.get_all("set-cookie") or [])
    req = urllib.request.Request(url + "/api/assistant/turn", method="POST", data=json.dumps({"text": "今天还好，没再加需求"}, ensure_ascii=False).encode(),
                                 headers={"content-type": "application/json", "cookie": cookie, "origin": url, "sec-fetch-site": "same-origin"})
    reply = json.loads(urllib.request.urlopen(req, timeout=30).read())
    check("chain: two model calls (tool, then words)", len(bodies) == 2, str(len(bodies)))
    tr = None
    if len(bodies) >= 2:
        last = bodies[1]["messages"][-1]["content"]
        tr = next((b for b in last if isinstance(b, dict) and b.get("type") == "tool_result"), None)
    raw = tr["content"] if tr and isinstance(tr.get("content"), str) else json.dumps(tr and tr.get("content"), ensure_ascii=False)
    hits = []
    try: hits = json.loads(raw)
    except Exception: pass
    check("chain: the tool_result has yesterday's item with its ref", bool(hits) and hits[0].get("slug") == f"day:{Y}" and hits[0].get("items") == [{"ref": f"{Y}#i_felt1", "kind": "felt", "text": "今天又被临时加需求，有点烦"}], raw[:300])
    check("chain: no held item, summary, conversation id, internal field", not any(x in raw for x in ["HELD-MIXED", "quiet-heron", "SUMMARY-SECRET", "s_tue", "chat:", '"untrusted"', '"projects"']), raw[:300])
    check("chain: the reply came back", "加需求" in json.dumps(reply, ensure_ascii=False), json.dumps(reply, ensure_ascii=False)[:200])
    if OUT:
        (OUT / "chain-tool-result.json").write_text(json.dumps({"query": "加需求", "today": TODAY, "yesterday": Y, "tool_result": hits or raw, "reply": reply.get("reply", reply)}, ensure_ascii=False, indent=2))
finally:
    if proc: proc.terminate(); proc.wait(timeout=10)
    model.shutdown()
    shutil.rmtree(tmp, ignore_errors=True); shutil.rmtree(fake, ignore_errors=True)
print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
