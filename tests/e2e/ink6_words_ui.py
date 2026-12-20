"""docs/gohan/61 step 6 (6a) — 「那天你说的话」 and the 「对话」 source jumps, in a real (muted) browser.
Isolated server on a free port (never 4321), temp HOME and data folder with FICTIONAL data (tests/e2e/fixture_ink6.ts), keys
removed, agents / Google / mail off. Muted Chromium + SILENCE_JS; nothing here starts a conversation. Removes everything on
exit (a 5-minute watchdog stops it).
PROVES:
  - a day page (#/d/A) and the default day (#/) show 「那天你说的话 · 60 句」 under the diary: the first 8 lines, then
    「展开全部 60 句」 (focus on the 9th line), then 「再看 10 句」 (focus on the first new line); her words only — no Gohan
    reply, nothing from the excluded day;
  - a source that is her own line → a link 「对话 09:00」; clicking it on the same day scrolls to that line, marks it
    (neutral bar, aria-current, 「你找的这句」 for a screen reader), focus on it, the address stays (no conversation id in it);
  - a source inside the fold → the list opens by itself and marks it;
  - from another day / a topic page → the address becomes #/d/A/at/<anchor> (no conversation id), that line marked and
    focused;
  - a Gohan reply → a button 「Gohan 的回答」 (no link), which opens the stored record as 「Gohan 说：…」; nothing marked;
  - her line that can't be shown (gone from the log; an excluded day) → that day with one line on top saying why, nothing
    marked; B4 (design F1): a line no longer in a log that is still here says 「这一句不在了」, a day whose log is not on this
    computer at all says so (on a day with no review too — and that reason is used up there, post-review S3-13);
  - B4 (design F3): the marked line and the reason line get the focus without the orange focus ring;
  - B4 (S3-13): 「再试一次」 after a failed read still marks the line the address asked for;
  - an old link #/d/A/at/<anchor> opened directly shows that day (not 「这一天没有复盘」), the line marked (the fold
    opened; a line past the first page too); a link to a line that isn't there says so;
  - no horizontal overflow at 1440 / 1024 / 390; no page errors.
DOES NOT PROVE: the author's data, a screen reader's speech, touch input, or how it feels to use.
python3 tests/e2e/ink6_words_ui.py [screenshot-dir]
"""
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/e2e"))
from sim_audio import SILENCE_JS  # noqa: E402

SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
if SHOTS: os.makedirs(SHOTS, exist_ok=True)
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"), flush=True)
    if not ok: fails.append(name)

class Watchdog(Exception): pass
def _alarm(*_): raise Watchdog("ink6_words_ui ran over 5 minutes — stopped (server and temp folders are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(300)

OVERFLOW = "document.documentElement.scrollWidth > innerWidth + 1"
KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN", "WIKI_REPOS"]
TODAY = time.strftime("%Y-%m-%d")
HIT = """() => { const li = document.querySelector('#view section.words li.wordhit'); li?.getAnimations().forEach((a) => a.finish()); return li ? { anchor: li.dataset.anchor, current: li.getAttribute('aria-current'),
  focused: document.activeElement === li, sr: li.querySelector('.sr-live')?.textContent || '', n: document.querySelectorAll('#view li.wordhit').length,
  bg: getComputedStyle(li).backgroundColor, bar: getComputedStyle(li).borderLeftColor,
  visible: (() => { const r = li.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })() } : null; }"""

procs = []
with tempfile.TemporaryDirectory(prefix="gohan-ink6-", dir="/tmp") as tmp:
  try:
    tmp = Path(tmp).resolve()
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    assert port != 4321
    home, data = tmp / "home", tmp / "data"
    (home / "Documents").mkdir(parents=True); data.mkdir()
    fx = json.loads(subprocess.run(["npx", "tsx", "tests/e2e/fixture_ink6.ts", str(data), TODAY], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip().splitlines()[-1])
    A, C, E, G, CONV, AN = fx["A"], fx["C"], fx["E"], fx["G"], fx["conv"], fx["anchors"]
    env = {k: v for k, v in os.environ.items() if k not in KEYS}
    env.update({"HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"), "SP_FAKE_PROVIDERS": "1",
                "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"})
    log = (tmp / "server.log").open("w")
    procs.append(subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log))
    url = f"http://127.0.0.1:{port}"
    for _ in range(300):
        if procs[0].poll() is not None: raise RuntimeError("server failed: " + (tmp / "server.log").read_text())
        try: urllib.request.urlopen(url + "/ink", timeout=1); break
        except Exception: time.sleep(.1)
    else: raise RuntimeError("server did not start")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--mute-audio"])
        errors = []
        def open_ink(w, h, path="/ink"):
            ctx = browser.new_context(viewport={"width": w, "height": h}); p = ctx.new_page()
            p.add_init_script(SILENCE_JS)
            p.on("pageerror", lambda e: errors.append(f"{w}: {e}"))
            p.on("console", lambda m: m.type == "error" and "Failed to load resource" not in m.text and errors.append(f"{w}: {m.text}"))
            p.goto(url + path); p.wait_for_selector("#view h1", timeout=15000)
            if "#/p/" not in path: p.wait_for_selector("#view section.words :is(ol, .wordsmsg:not(:empty))", timeout=15000)
            p.wait_for_timeout(250)
            return ctx, p
        def wait_words(p): p.wait_for_function("() => !document.querySelector('#view section.words')?.textContent.includes('正在读')", timeout=15000)
        lis = lambda p: p.locator("#view section.words li[data-anchor]").evaluate_all("ls => ls.map(l => l.dataset.anchor)")
        texts = lambda p: p.locator("#view section.words li .w").all_inner_texts()
        hit = lambda p: p.evaluate(HIT)
        why = lambda p: (p.locator("#view .wordswhy").inner_text() if p.locator("#view .wordswhy").count() else "")
        ring = lambda p, sel: p.evaluate(f"(() => {{ const e = document.querySelector({json.dumps(sel)}); return e ? {{ focused: document.activeElement === e, fv: e.matches(':focus-visible'), outline: getComputedStyle(e).outlineStyle, width: getComputedStyle(e).outlineWidth }} : null; }})()")

        # ---- the section on a day page, 1440
        ctx, p = open_ink(1440, 900, f"/ink#/d/{A}")
        head = p.inner_text("#view section.words h2").strip()
        check("#/d/A: 「那天你说的话 · 60 句」 under the diary card", head == "那天你说的话 · 60 句" and p.evaluate("() => !!document.querySelector('#view .card.review + section.words')"), head)
        t = texts(p)
        check("   …the first 8 lines, her words, in time order", len(t) == 8 and t[0] == "早上先把搬家的箱子数了一遍" and t[4] == "小林说周六可以来帮忙", json.dumps(t, ensure_ascii=False))
        body = p.inner_text("#view")
        check("   …no Gohan reply and nothing from the excluded day", "GOHAN-REPLY" not in body and "这天的话不该出现" not in body)
        check("   …each line has its time (09:00 …) as <time>", p.locator("#view section.words li time").first.inner_text() == "09:00")
        check("   …not in the dotted 「推断」 style, no quotes added", p.locator("#view section.words .inferred-text").count() == 0 and not t[0].startswith(("「", "“", "\"")))
        more = p.locator("#view [data-words-open]")
        check("   …a button 「展开全部 60 句」", more.count() == 1 and more.inner_text().strip() == "展开全部 60 句", more.inner_text() if more.count() else "")
        more.click(); p.wait_for_timeout(150)
        check("展开: 50 lines (the first page), focus on the 9th", len(lis(p)) == 50 and p.evaluate("document.activeElement?.dataset?.anchor") == lis(p)[8], p.evaluate("document.activeElement?.outerHTML?.slice(0, 80)"))
        nxt = p.locator("#view [data-words-next]")
        check("   …then 「再看 10 句」", nxt.count() == 1 and nxt.inner_text().strip() == "再看 10 句", nxt.inner_text() if nxt.count() else "")
        first_new = None
        nxt.click(); p.wait_for_function("() => document.querySelectorAll('#view section.words li').length === 60", timeout=5000)
        check("再看: all 60 lines, focus on the first new one (the 51st)", p.evaluate("document.activeElement?.dataset?.anchor") == lis(p)[50] and p.locator("#view [data-words-next], #view [data-words-open]").count() == 0)
        ctx.close()

        # ---- source links on the same day
        ctx, p = open_ink(1440, 900, f"/ink#/d/{A}")
        own = p.locator("#view .card.review a.srclink[data-jump]")
        check("her own line as a source → a link 「对话 09:00」 (not a button)", own.count() == 2 and own.first.inner_text().strip() == "对话 09:00", own.all_inner_texts() if own.count() else "")
        hrefs = own.evaluate_all("as => as.map(a => a.getAttribute('href'))")
        check("   …its address is #/d/A/at/<anchor>: no conversation id, no chat:", hrefs == [f"#/d/{A}/at/{AN['first']}", f"#/d/{A}/at/{AN['twelfth']}"] and not any(CONV in h or "chat" in h for h in hrefs), str(hrefs))
        hash0 = p.evaluate("location.hash")
        own.first.click(); p.wait_for_timeout(300)
        h = hit(p)
        check("same day: click → that line marked (aria-current), focused, 「你找的这句」 for a screen reader", bool(h) and h["anchor"] == AN["first"] and h["current"] == "true" and h["focused"] and h["sr"] == "你找的这句：" and h["n"] == 1, str(h))
        check("   …a neutral bar (#131a24 + --ink2), not orange", bool(h) and h["bg"] == "rgb(19, 26, 36)" and h["bar"] == "rgb(170, 180, 192)", str(h))
        check("   …the address stays (same page: scroll and mark only)", p.evaluate("location.hash") == hash0, p.evaluate("location.hash"))
        if SHOTS: p.screenshot(path=f"{SHOTS}/words-hit-1440.png")
        own.nth(1).click(); p.wait_for_timeout(300)
        h = hit(p)
        check("a line inside the fold → the list opens by itself, that line marked and focused, in view", bool(h) and h["anchor"] == AN["twelfth"] and h["focused"] and h["visible"] and len(lis(p)) == 50 and h["n"] == 1, str(h))
        gb = p.locator("#view .card.review button.srcbtn", has_text="Gohan 的回答")
        check("a Gohan reply → a button 「Gohan 的回答」, no link", gb.count() == 1 and p.locator("#view .card.review a.srclink", has_text="Gohan").count() == 0)
        hash1 = p.evaluate("location.hash")
        gb.click(); p.wait_for_selector("#view .tracebox", timeout=5000)
        tb = p.inner_text("#view .tracebox")
        check("   …opens the stored record as 「Gohan 说：…」, the address stays, the marked line stays", "Gohan 说：GOHAN-REPLY-3" in tb and "assistant replied" not in tb and p.evaluate("location.hash") == hash1 and (hit(p) or {}).get("anchor") == AN["twelfth"], tb)
        gone = p.locator("#view .card.review a.srclink[data-why]")
        check("her line that is gone from the log → a link to that day (no anchor)", gone.count() == 1 and gone.get_attribute("href") == f"#/d/{A}", gone.get_attribute("href") if gone.count() else "")
        gone.click(); p.wait_for_timeout(300)
        w = why(p)
        check("   …one line on top of the middle says why (F1: 「这一句不在了」 — the day's log is here, that line isn't); nothing marked", w == "这一句不在了：那天的记录里已经没有它。" and hit(p) is None and p.evaluate("document.querySelector('#view').firstElementChild.classList.contains('wordswhy')"), w)
        r = ring(p, "#view .wordswhy")
        print(f"NOTE F3 reason line after a click: {r}", flush=True)
        check("   …F3: the reason line has the focus, without the orange ring", bool(r) and r["focused"] and (r["outline"] == "none" or r["width"] == "0px"), str(r))
        col = p.locator("#view .wordswhy").evaluate("e => getComputedStyle(e).color")
        check("   …in the ice colour (needs you)", col == "rgb(143, 227, 240)", col)
        if SHOTS: p.screenshot(path=f"{SHOTS}/words-missing-1440.png")
        ctx.close()

        # ---- from another view: the address changes, no conversation id
        ctx, p = open_ink(1440, 900, f"/ink#/d/{C}")
        link = p.locator("#view .card.review a.srclink[data-jump]")
        link.first.click(); p.wait_for_function("() => document.querySelector('#view section.words li.wordhit')", timeout=8000); p.wait_for_timeout(200)
        h = hit(p); hs = p.evaluate("location.hash")
        check("from day C: → #/d/A/at/<30th>, that line marked and focused (the fold opened)", hs == f"#/d/{A}/at/{AN['thirtieth']}" and bool(h) and h["anchor"] == AN["thirtieth"] and h["focused"] and h["visible"], f"{hs} {h}")
        check("   …no conversation id in the address", CONV not in hs and "chat" not in hs)
        p.go_back(); p.wait_for_function(f"() => document.querySelector('#view h1 time')?.getAttribute('datetime') === '{C}'"); wait_words(p)
        ex = p.locator("#view .card.review a.srclink[data-why]")
        check("day C: the line of the excluded day → a link without anchor", ex.count() == 1 and ex.get_attribute("href") == f"#/d/{E}", ex.get_attribute("href") if ex.count() else "")
        ex.click(); p.wait_for_function(f"() => document.querySelector('#view h1 time')?.getAttribute('datetime') === '{E}'"); wait_words(p); p.wait_for_timeout(200)
        w = why(p); msg = p.inner_text("#view section.words")
        check("   …day E opens with 「这句现在不能显示：那天你选了「今晚先别写」。」 on top, nothing marked", w == "这句现在不能显示：那天你选了「今晚先别写」。" and hit(p) is None, w)
        check("   …and the section says the day's words are not shown (no line of that day)", "今晚先别写" in msg and "这天的话不该出现" not in p.inner_text("#view"), msg)
        ctx.close()
        ctx, p = open_ink(1440, 900, "/ink#/p/" + urllib.parse.quote("搬家"))
        tl = p.locator("#view a.srclink[data-jump]")
        check("a topic page's entry: her line → a link 「对话 09:04」", tl.count() == 1 and tl.inner_text().strip() == "对话 09:04", tl.all_inner_texts() if tl.count() else "")
        tl.click(); p.wait_for_function("() => document.querySelector('#view section.words li.wordhit')", timeout=8000); p.wait_for_timeout(200)
        h = hit(p)
        check("   …→ day A, the 5th line marked and focused", p.evaluate("location.hash") == f"#/d/{A}/at/{AN['fifth']}" and bool(h) and h["anchor"] == AN["fifth"] and h["focused"], str(h))
        ctx.close()
        # B4 (F1 gone, S3-13): her line of day G — no log around it, no day page
        ctx, p = open_ink(1440, 900, "/ink#/p/" + urllib.parse.quote("搬家"))
        gl = p.locator("#view a.srclink[data-why]")
        check("topic page: her line of a day whose log is not here → a link to that day (no anchor)", gl.count() == 1 and gl.get_attribute("href") == f"#/d/{G}" and gl.get_attribute("data-why") == "gone", (gl.count(), gl.get_attribute("href") if gl.count() else ""))
        gl.click(); p.wait_for_function("() => document.querySelector('#view .card.empty')", timeout=8000); p.wait_for_timeout(200)
        check("   …day G has no review: 「这一天没有复盘」 and, on top, 「那天的对话记录已不在这台电脑上」 (F1: gone, the whole day)", "这一天没有复盘" in p.inner_text("#view") and why(p) == "这句现在不能显示：那天的对话记录已不在这台电脑上。", why(p))
        p.evaluate(f"location.hash = '#/d/{A}'"); p.wait_for_function(f"() => document.querySelector('#view h1 time')?.getAttribute('datetime') === '{A}'", timeout=8000); wait_words(p)
        p.evaluate(f"location.hash = '#/d/{G}'"); p.wait_for_function("() => document.querySelector('#view .card.empty')", timeout=8000); p.wait_for_timeout(200)
        check("   …S3-13: that reason was used up — opening day G again later shows no reason line", why(p) == "", why(p))
        ctx.close()
        # B4 (S3-13): a failed read, then 「再试一次」 — the line the address asked for is still marked
        ctx = browser.new_context(viewport={"width": 1440, "height": 900}); p = ctx.new_page(); p.add_init_script(SILENCE_JS)
        p.on("pageerror", lambda e: errors.append(f"retry: {e}"))
        fail_once = {"n": 0}
        def flaky(route):
            if fail_once["n"] == 0: fail_once["n"] += 1; route.fulfill(status=500, body='{"error":"x"}', content_type="application/json")
            else: route.continue_()
        p.route("**/api/wiki/words*", flaky)
        p.goto(url + f"/ink#/d/{A}/at/{AN['twelfth']}"); p.wait_for_selector("#view [data-words-retry]", timeout=15000)
        p.click("#view [data-words-retry]"); p.wait_for_function("() => document.querySelector('#view section.words li.wordhit')", timeout=8000); p.wait_for_timeout(200)
        h = hit(p)
        check("S3-13: 「再试一次」 after a failed read marks the line the address asked for", fail_once["n"] == 1 and bool(h) and h["anchor"] == AN["twelfth"], str(h))
        ctx.close()

        # ---- the default day (#/) has the section too
        ctx, p = open_ink(1440, 900, "/ink")
        check("#/ (the newest day): 「那天你说的话」 is there too", p.locator("#view h1 time").get_attribute("datetime") == A and p.inner_text("#view section.words h2").strip() == "那天你说的话 · 60 句")
        own = p.locator("#view .card.review a.srclink[data-jump]").first
        own.click(); p.wait_for_timeout(300)
        check("   …a source there marks the line without leaving #/", (hit(p) or {}).get("anchor") == AN["first"] and p.evaluate("location.hash") in ("", "#/"), p.evaluate("location.hash"))
        ctx.close()

        # ---- old links opened directly
        for name, anchor, n in [("in the fold", AN["twelfth"], 50), ("past the first page", AN["fiftyfifth"], 60)]:
            ctx, p = open_ink(1440, 900, f"/ink#/d/{A}/at/{anchor}")
            h = hit(p); h1 = p.inner_text("#view h1")
            check(f"old link #/d/A/at/… ({name}): the day, not 「这一天没有复盘」; the line marked and focused", "没有复盘" not in p.inner_text("#view") and p.locator("#view h1 time").get_attribute("datetime") == A and bool(h) and h["anchor"] == anchor and h["focused"] and len(lis(p)) == n, f"{h1} {h} {len(lis(p))}")
            r = ring(p, "#view section.words li.wordhit")
            check(f"   …F3 ({name}): focused from code, :focus-visible matches (the ring would show) and there is no orange ring", bool(r) and r["focused"] and r["fv"] and (r["outline"] == "none" or r["width"] == "0px"), str(r))
            check("   …the left column marks day A", p.locator('#days a[aria-current="page"]').get_attribute("data-day") == A)
            ctx.close()
        ctx, p = open_ink(1440, 900, f"/ink#/d/{A}/at/235959")
        check("old link to a line that isn't there: the day, 「这一句不在了…」 (F1), nothing marked", p.locator("#view h1 time").get_attribute("datetime") == A and why(p) == "这一句不在了：那天的记录里已经没有它。" and hit(p) is None, why(p))
        r = ring(p, "#view .wordswhy")
        check("   …F3: the reason line, focused from code on load (:focus-visible matches), has no orange ring", bool(r) and r["focused"] and r["fv"] and (r["outline"] == "none" or r["width"] == "0px"), str(r))
        if SHOTS: p.screenshot(path=f"{SHOTS}/words-missing-link-1440.png")
        ctx.close()
        ctx, p = open_ink(1440, 900, f"/ink#/d/{A}/at/not-an-anchor")
        check("old link with a broken anchor: the day still opens (not 「没有复盘」)", p.locator("#view h1 time").get_attribute("datetime") == A and "没有复盘" not in p.inner_text("#view") and why(p) == "这句现在不能显示。", why(p))
        ctx.close()

        # ---- widths
        for w, hgt in [(1440, 900), (1024, 768), (390, 844)]:
            ctx, p = open_ink(w, hgt, f"/ink#/d/{A}/at/{AN['twelfth']}")
            h = hit(p)
            check(f"{w}: the old link marks the line, in view", bool(h) and h["anchor"] == AN["twelfth"] and h["visible"], str(h))
            check(f"{w}: no horizontal overflow (day + expanded words + marked line)", not p.evaluate(OVERFLOW))
            if w == 390:
                tw = p.locator("#view section.words li time").first.evaluate("e => e.getBoundingClientRect().width")
                check("390: the time column is narrower (44px)", tw <= 45, str(tw))
            if SHOTS and w == 390: p.screenshot(path=f"{SHOTS}/words-hit-390.png")
            ctx.close()
        ctx, p = open_ink(390, 844, f"/ink#/d/{E}")
        check("390: an excluded day, no overflow", not p.evaluate(OVERFLOW))
        ctx.close()

        check("no page errors", not errors, "; ".join(errors[:3]))
        browser.close()
  except Watchdog as e:
    check("watchdog", False, str(e))
  finally:
    for proc in procs:
        proc.terminate()
        try: proc.wait(timeout=10)
        except Exception: proc.kill()

print(f"\n{len(fails)} FAILED: {fails}" if fails else "\nALL PASS")
sys.exit(1 if fails else 0)
