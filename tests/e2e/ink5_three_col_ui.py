"""docs/gohan/61 step 5 — the 烂笔头 in three columns, in a real (muted) browser.
Isolated server on a free port (never 4321), temp HOME and data folder with FICTIONAL data (tests/e2e/fixture_ink5.ts), keys
removed, agents / Google / mail off; the nightly counts as on through the test-only fake launchd (GOHAN_FAKE_LAUNCHD,
nothing installed). Muted Chromium + SILENCE_JS; nothing here starts a conversation. Removes everything on exit.
PROVES:
  - geometry: at 1440×900 and 1280×720 (rail open) the left, middle and right columns are all visible and lie side by side
    (left.right ≤ middle.left, middle.right ≤ right.left), and the day's title is inside the middle column — on #/ and on
    an old #/d/ link; at 1024 two columns (the right column under the middle); at 768 and 390 one column;
  - eight day pages that are not next to each other are all in the left column (the 8th too, in the closed earlier-year
    fold); a day holding only an answer is not; the left column has dates only;
  - clicking a day puts that day in the middle (hash #/d/…, the left column marks it), the browser's back button returns;
    an old day link opened directly shows that day (its year in the title) and opens its year's fold;
  - B3 (brief §4): the left column has a plain 「M 月」 line before each month's days (this year and inside the earlier
    year's fold), in order, not a link, ≥13px; 「等你回 5」 shows at 1024 (two columns; focus on 等你回复 after a click),
    not at 1440; a day's 「← 烂笔头」 is hidden at 1440 and 1024 (the left column is there) and shown at 390, a page's
    stays at 1440;
  - one column (390): 「选日期」 opens the days in place, picking one closes them and puts focus on the day's title; Esc
    closes and gives focus back to the button; 「等你回 5」 puts focus on the 等你回复 heading;
  - answering in the right column puts focus on the result row (1440 and 390); the middle is redrawn only when it depends
    on the answer (#/ always; the question's own day; the question's own page), never for another day — and the page's
    scroll position stays where it was in each case;
  - #/about opens with focus on 关于我 (390);
  - the nightly's alert line is on top of the middle column (and still in the nightly card) at 1440 and 390;
  - no horizontal overflow at 1440 / 1280 / 1024 / 768 / 390 on #/, an old day and a page; no page errors;
  - B4 (postreview §4): with the rail folded (gohan.rail=min) 1024 is still two columns with 「等你回 N」; in two columns
    「等你回 N」 starts where the middle column starts (±2px); a one-column day's back link reads 「← 最新一天」; a broken %
    hash (#/d/%E4) leaves a page that says so; typing an answer to a page's own question on #/p/ redraws the middle
    (「依据变了：你回答了关于这里的问题」); an action in the middle keeps the right column's unsent words and open folds; an
    answer in the right column leaves the left column's scroll position and its closed earlier-year fold alone; a day
    written while the page sat on #/d/ is there (left column, middle) when coming back to #/; /api/wiki failing on the
    first read leaves 「出错了：…」 in the right column.
DOES NOT PROVE: the author's data, a real night's run, a screen reader's speech, touch input, or how it feels to use.
python3 tests/e2e/ink5_three_col_ui.py [screenshot-dir]
"""
import datetime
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
def _alarm(*_): raise Watchdog("ink5_three_col_ui ran over 5 minutes — stopped (server and temp folders are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(300)

OVERFLOW = "document.documentElement.scrollWidth > innerWidth + 1"
KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN", "WIKI_REPOS"]
WEEK = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
TODAY = time.strftime("%Y-%m-%d")
def title_of(d):
    x = datetime.date.fromisoformat(d)
    t = f"{x.month} 月 {x.day} 日 {WEEK[x.weekday()]}"
    return t if d[:4] == TODAY[:4] else f"{d[:4]} 年 {t}"
RECTS = """() => { const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect();
  return b.width && b.height ? { l: b.left, r: b.right, t: b.top, b: b.bottom } : null; };
  return { days: r('#days'), top: r('#inkTop'), view: r('#view'), side: r('#side'), title: r('#view h1') }; }"""

def three_cols(g):
    d, v, s, t = g["days"], g["view"], g["side"], g["title"]
    mid_top = g["top"]["t"] if g.get("top") else (v["t"] if v else 0)  # the middle track starts with the alert line when there is one
    return bool(d and v and s and t) and d["r"] <= v["l"] and v["r"] <= s["l"] and v["l"] <= t["l"] and t["r"] <= v["r"] + 1 and abs(d["t"] - mid_top) < 40 and abs(s["t"] - mid_top) < 40

procs = []
with tempfile.TemporaryDirectory(prefix="gohan-ink5-", dir="/tmp") as tmp:
  try:
    tmp = Path(tmp).resolve()
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    assert port != 4321
    home, data, fake = tmp / "home", tmp / "data", tmp / "launchd"
    (home / "Documents").mkdir(parents=True); (data / "nightly").mkdir(parents=True); (fake / "LaunchAgents").mkdir(parents=True)
    (fake / "LaunchAgents/com.speakingpractice.nightly.plist").write_text("<plist/>"); (fake / "loaded.json").write_text('["com.speakingpractice.nightly"]')
    fx = json.loads(subprocess.run(["npx", "tsx", "tests/e2e/fixture_ink5.ts", str(data), TODAY], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip().splitlines()[-1])
    DATES, ANSWERS_ONLY = fx["dates"], fx["answersOnly"]
    env = {k: v for k, v in os.environ.items() if k not in KEYS}
    env.update({"HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"), "SP_FAKE_PROVIDERS": "1",
                "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "GOHAN_FAKE_LAUNCHD": str(fake)})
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
        def open_ink(w, h, path="/ink", init=None):
            ctx = browser.new_context(viewport={"width": w, "height": h}); p = ctx.new_page()
            p.add_init_script(SILENCE_JS)
            if init: p.add_init_script(init)
            p.on("pageerror", lambda e: errors.append(f"{w}: {e}"))
            p.on("console", lambda m: m.type == "error" and "Failed to load resource" not in m.text and errors.append(f"{w}: {m.text}"))
            p.goto(url + path); p.wait_for_selector("#side h2", state="attached", timeout=15000); p.wait_for_selector("#view h1", timeout=15000); p.wait_for_timeout(300)
            return ctx, p
        title = lambda p: p.inner_text("#view h1").strip()
        def wait_title(p, t): p.wait_for_function("(t) => document.querySelector('#view h1')?.textContent.trim() === t", arg=t)
        current = lambda p: p.locator('#days a[aria-current="page"]').get_attribute("data-day") if p.locator('#days a[aria-current="page"]').count() == 1 else None

        # ---- the API: dates only (the unit test checks the server in detail)
        ctx, p = open_ink(1440, 900)
        wiki = p.evaluate("fetch('/api/wiki').then(r => r.json())")
        check("/api/wiki dayList: the eight days, newest first, dates only", wiki.get("dayList") == DATES, str(wiki.get("dayList")))

        # ---- geometry and the left column, 1440 × 900
        check("1440 #/: three columns side by side, the day's title inside the middle", three_cols(p.evaluate(RECTS)), str(p.evaluate(RECTS)))
        check("1440 #/: the middle shows the newest day, the left column marks it", title(p) == title_of(DATES[0]) and current(p) == DATES[0], f"{title(p)} {current(p)}")
        days = p.locator("#days a[data-day]").evaluate_all("as => as.map(a => a.dataset.day)")
        check("eight days that are not next to each other are all in the left column (the 8th too)", days == DATES, str(days))
        check("the day holding only an answer is not in the left column", ANSWERS_ONLY not in days)
        old_year = DATES[-1][:4]
        fold = p.locator(f'#days details.dayyear[data-year="{old_year}"]')
        check(f"the earlier year {old_year} is one closed fold that says how many days", fold.count() == 1 and not fold.evaluate("d => d.open") and "（2 天）" in fold.locator("summary").inner_text(), fold.locator("summary").inner_text() if fold.count() else "")
        label = p.locator(f'#days a[data-day="{DATES[0]}"]').inner_text().strip()
        x = datetime.date.fromisoformat(DATES[0])
        check("yesterday is written 「昨天 · M 月 D 日」 (the server's today)", label == f"昨天 · {x.month} 月 {x.day} 日", label)
        other = p.locator(f'#days a[data-day="{DATES[2]}"]').inner_text().strip()
        check("other days are written 「M 月 D 日 周X」", other == title_of(DATES[2]), other)
        check("each day is a <time datetime>", p.locator(f'#days time[datetime="{DATES[2]}"]').count() == 1)
        # B3 (brief §4.1): each month starts with a plain 「M 月」 line, this year and inside each earlier year's fold
        MONTHS = """() => [...document.querySelectorAll('#days .daymonth')].map(m => ({ text: m.textContent.trim(), fold: m.closest('details')?.dataset.year || '',
          plain: !m.closest('a') && !m.querySelector('a, button') && m.tabIndex < 0 && !m.hasAttribute('aria-hidden'),
          days: [...(m.nextElementSibling?.matches('ul.daylist') ? m.nextElementSibling.querySelectorAll('a[data-day]') : [])].map(a => a.dataset.day) }))"""
        months = p.evaluate(MONTHS)
        want = []
        for d in DATES:
            fold = "" if d[:4] == TODAY[:4] else d[:4]
            if not want or want[-1]["key"] != (fold, d[:7]): want.append({"key": (fold, d[:7]), "text": f"{int(d[5:7])} 月", "fold": fold, "days": []})
            want[-1]["days"].append(d)
        got = [(m["text"], m["fold"], m["days"]) for m in months]
        check("left column: a 「M 月」 line before each month's days, in order (this year and in the earlier-year fold)", len(want) >= 3 and got == [(w["text"], w["fold"], w["days"]) for w in want], json.dumps(got, ensure_ascii=False))
        check("   …the month lines are plain text (not links, not focusable, not hidden from screen readers)", months and all(m["plain"] for m in months), json.dumps(months, ensure_ascii=False))
        fs = p.locator("#days .daymonth").first.evaluate("m => parseFloat(getComputedStyle(m).fontSize)")
        check("   …at least 13px", fs >= 13, str(fs))
        if SHOTS: p.screenshot(path=f"{SHOTS}/home-1440.png", full_page=True); p.screenshot(path=f"{SHOTS}/b3-months-1440.png")

        # ---- the alert line on top of the middle (Q2=b), and still in the card
        top = p.inner_text("#inkTop")
        check("1440: the nightly's alert line is on top of the middle column", "没写成" in top and "没找到 AI 密钥" in top and p.locator("#inkTop [data-topline]").count() >= 1, top)
        check("   …and still in the nightly card (the same words)", p.locator("#side .card.nightly [data-line]").filter(has_text="没找到 AI 密钥").count() == 1)
        t = p.locator("#inkTop").bounding_box(); v = p.locator("#view").bounding_box()
        check("   …above the middle column, in its track", t and v and t["y"] + t["height"] <= v["y"] + 1 and abs(t["x"] - v["x"]) < 2, f"{t} {v}")

        # ---- click a day; back button
        p.click(f'#days a[data-day="{DATES[3]}"]'); wait_title(p, title_of(DATES[3]))
        check("clicking a day: the middle shows it, the hash is #/d/…, the left column marks it", p.evaluate("location.hash") == f"#/d/{DATES[3]}" and current(p) == DATES[3])
        check("   …three columns still, the title inside the middle", three_cols(p.evaluate(RECTS)), str(p.evaluate(RECTS)))
        try: p.wait_for_function("() => document.querySelector('#live')?.textContent.includes('已打开')", timeout=3000); live = True
        except Exception: live = False
        check("   …the status region says the day opened (focus stays on the link)", live and p.evaluate("document.activeElement?.dataset?.day") == DATES[3], p.text_content("#live") or "")
        p.go_back(); wait_title(p, title_of(DATES[0]))
        check("back button: back to #/ with the newest day", p.evaluate("location.hash") in ("", "#/") and current(p) == DATES[0], p.evaluate("location.hash"))
        ctx.close()

        # ---- an old link opened directly (also through the /wiki redirect), 1280 × 720 with the rail open
        for path in [f"/ink#/d/{DATES[-1]}", f"/wiki#/d/{DATES[-1]}"]:
            ctx, p = open_ink(1280, 720, path)
            check(f"{path}: the old day is in the middle, its year in the title", title(p) == title_of(DATES[-1]), title(p))
            check(f"   …the left column marks it and its year's fold is open", current(p) == DATES[-1] and p.locator(f'#days details.dayyear[data-year="{old_year}"]').evaluate("d => d.open"))
            check(f"   …1280×720 rail open: three columns, the right one visible", three_cols(p.evaluate(RECTS)) and p.evaluate("document.querySelector('#side').getBoundingClientRect().right <= innerWidth"), str(p.evaluate(RECTS)))
            ctx.close()

        # ---- widths: layout and no horizontal overflow
        for w, h, cols in [(1440, 900, 3), (1280, 720, 3), (1024, 768, 2), (768, 1024, 1), (390, 844, 1)]:
            ctx, p = open_ink(w, h)
            for path in ["/ink", f"/ink#/d/{DATES[-2]}", "/ink#/p/" + urllib.parse.quote("搬家清单")]:
                p.goto(url + path); p.wait_for_selector("#view h1", timeout=15000); p.wait_for_timeout(250)
                check(f"{w}: {path} no horizontal overflow", not p.evaluate(OVERFLOW))
            p.goto(url + "/ink"); p.wait_for_selector("#view h1"); p.wait_for_timeout(250)
            g = p.evaluate(RECTS)
            if cols == 3: ok = three_cols(g)
            elif cols == 2: ok = bool(g["days"] and g["view"] and g["side"]) and g["days"]["r"] <= g["view"]["l"] and g["side"]["t"] >= g["view"]["b"] and abs(g["side"]["l"] - g["view"]["l"]) < 2
            else: ok = g["days"] is None and bool(g["view"] and g["side"]) and g["side"]["t"] >= g["view"]["b"]
            check(f"{w}: {cols} column(s) as planned", ok, str(g))
            check(f"{w}: each block once (one 等你回复 card, one 关于我 form)", p.locator(".card.pending").count() == 1 and p.locator("#aboutText").count() == 1)
            if SHOTS: p.screenshot(path=f"{SHOTS}/home-{w}.png")
            ctx.close()

        # ---- B3 (brief §4.2, §4.3): 「等你回 N」 below 1040 (two columns too), not in three; the day's 「← 烂笔头」 only in one column
        ctx, p = open_ink(1024, 768)
        tp = p.locator("#toPending")
        check("1024 (rail open, two columns): 「等你回 5」 is shown, 「选日期」 is not", tp.is_visible() and tp.inner_text().strip() == "等你回 5" and not p.locator("#pickDay").is_visible(), f"{tp.is_visible()} {tp.inner_text()!r} pick={p.locator('#pickDay').is_visible()}")
        if SHOTS: p.screenshot(path=f"{SHOTS}/b3-topending-1024.png")
        if tp.is_visible():
            tp.click(); p.wait_for_timeout(200)
            check("   …click: focus on the 等你回复 heading, in view", p.evaluate("document.activeElement?.tagName === 'H2' && document.activeElement.textContent.includes('等你回复')") and p.evaluate("(() => { const b = document.activeElement.getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight; })()"), p.evaluate("document.activeElement?.outerHTML?.slice(0, 80)"))
        ctx.close()
        for w, h, shown in [(1440, 900, False), (1024, 768, False), (390, 844, True)]:
            ctx, p = open_ink(w, h, f"/ink#/d/{DATES[2]}"); wait_title(p, title_of(DATES[2]))
            back = p.locator("#view a.back")
            check(f"{w} #/d/: 「← 烂笔头」 {'shown' if shown else 'hidden'} (in the page either way)", back.count() == 1 and back.is_visible() == shown, f"count={back.count()} visible={back.is_visible() if back.count() else None}")
            if w == 1440:
                check("1440: 「等你回 N」 is not shown (three columns)", not p.locator("#toPending").is_visible() and not p.locator("#inkbar").is_visible())
                p.goto(url + "/ink#/p/" + urllib.parse.quote("搬家清单")); p.wait_for_selector("#view h1"); p.wait_for_timeout(250)
                check("1440 #/p/: a page keeps its 「← 烂笔头」", p.locator("#view a.back").is_visible())
            if w == 390:
                check("390 #/d/: the back link reads 「← 最新一天」 (B4, design review 3)", back.count() == 1 and back.inner_text().strip() == "← 最新一天", back.inner_text() if back.count() else "")
                if SHOTS: p.screenshot(path=f"{SHOTS}/b3-day-390.png")
            ctx.close()

        # ---- B4 (postreview S3-8, design review 1–2): the rail folded at 1024; 「等你回 N」 lined up with the middle
        for rail, init in [("open", None), ("min", "localStorage.setItem('gohan.rail', 'min')")]:
            ctx, p = open_ink(1024, 768, init=init)
            g = p.evaluate(RECTS)
            two = bool(g["days"] and g["view"] and g["side"]) and g["days"]["r"] <= g["view"]["l"] and g["side"]["t"] >= g["view"]["b"]
            railw = p.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--rail-w').trim()")
            tp = p.locator("#toPending")
            if rail == "min":
                check("1024 rail folded (gohan.rail=min, rail 64px): two columns, 「等你回 5」 shown", railw == "64px" and two and tp.is_visible() and tp.inner_text().strip() == "等你回 5", f"rail={railw} two={two} {g} visible={tp.is_visible()}")
            bl, vl = tp.bounding_box()["x"] if tp.is_visible() else None, g["view"]["l"] if g["view"] else None
            check(f"1024 rail {rail}: 「等你回 N」's left edge = the middle column's left edge (±2px)", bl is not None and vl is not None and abs(bl - vl) <= 2, f"{bl} vs {vl}")
            if SHOTS: p.screenshot(path=f"{SHOTS}/b4-inkbar-1024-{rail}.png")
            ctx.close()
        ctx, p = open_ink(390, 844)
        tp = p.locator("#toPending")
        bar = p.locator("#inkbar")
        check("390 (one column): the 「选日期 / 等你回 N」 bar is not pushed right (starts where the middle starts)", tp.is_visible() and abs(bar.bounding_box()["x"] - p.locator("#view").bounding_box()["x"]) <= 2, f"{bar.bounding_box()} {p.locator('#view').bounding_box()}")
        ctx.close()
        # a broken % escape in the hash: never an empty page
        ctx = browser.new_context(viewport={"width": 1440, "height": 900}); p = ctx.new_page(); p.add_init_script(SILENCE_JS)
        p.on("pageerror", lambda e: errors.append(f"bad%: {e}"))
        p.goto(url + "/ink#/d/%E4"); p.wait_for_selector("#side h2", state="attached", timeout=15000); p.wait_for_timeout(300)
        vt = p.inner_text("#view").strip()
        check("#/d/%E4 (a broken % in the hash): the middle says 「这一天没有复盘」, the columns are there", "这一天没有复盘" in vt and p.locator("#days a[data-day]").count() == len(DATES), vt[:60])
        ctx.close()

        # ---- one column, 390 × 844: 选日期, 等你回 N, the alert line
        ctx, p = open_ink(390, 844)
        top = p.inner_text("#inkTop")
        check("390: the alert line is on top of the middle column, visible", "没找到 AI 密钥" in top and p.locator("#inkTop").is_visible(), top)
        pick = p.locator("#pickDay")
        check("390: 「选日期」 is shown, closed, the days hidden", pick.is_visible() and pick.get_attribute("aria-expanded") == "false" and not p.locator("#days").is_visible())
        pick.click()
        check("   …opens the days in place (pushes the diary down, no overlay)", p.locator("#days").is_visible() and pick.get_attribute("aria-expanded") == "true" and p.locator("#days").bounding_box()["y"] < p.locator("#view").bounding_box()["y"])
        p.locator("#days a[data-day]").first.focus(); p.keyboard.press("Escape")
        check("   …Esc closes and gives focus back to 「选日期」", not p.locator("#days").is_visible() and p.evaluate("document.activeElement?.id") == "pickDay")
        pick.click(); p.click(f'#days a[data-day="{DATES[4]}"]')
        wait_title(p, title_of(DATES[4]))
        p.wait_for_timeout(200)
        check("   …picking a day: the list closes, focus on the day's title", not p.locator("#days").is_visible() and pick.get_attribute("aria-expanded") == "false" and p.evaluate("document.activeElement === document.querySelector('#view h1')"), p.evaluate("document.activeElement?.outerHTML?.slice(0, 80)"))
        tp = p.locator("#toPending")
        check("390: 「等你回 5」 is shown", tp.is_visible() and tp.inner_text().strip() == "等你回 5", tp.inner_text())
        tp.click(); p.wait_for_timeout(200)
        check("   …focus on the 等你回复 heading, in view", p.evaluate("document.activeElement?.tagName === 'H2' && document.activeElement.textContent.includes('等你回复')") and p.evaluate("(() => { const b = document.activeElement.getBoundingClientRect(); return b.top >= 0 && b.bottom <= innerHeight; })()"))
        # answer in one column: focus lands on the result
        p.goto(url + "/ink"); p.wait_for_selector("#side .card.pending")
        p.click("[data-q='q_ink5_pending2'][data-pdone='0']"); p.wait_for_selector("[data-done='q_ink5_pending2']")
        check("390: answering 等你回 → focus on the result row", p.evaluate("document.activeElement?.dataset?.done") == "q_ink5_pending2", p.evaluate("document.activeElement?.outerHTML?.slice(0, 80)"))
        if SHOTS: p.screenshot(path=f"{SHOTS}/answered-390.png")
        ctx.close()

        # ---- #/about (search hit, 对话 panel, 设置 link) opens on 关于我, also in one column
        ctx, p = open_ink(390, 844, "/ink#/about"); p.wait_for_timeout(300)
        check("390 #/about: focus on the 关于我 card, in view", p.evaluate("document.activeElement?.classList.contains('about')") and p.evaluate("(() => { const b = document.activeElement.getBoundingClientRect(); return b.top < innerHeight && b.bottom > 0; })()"))
        ctx.close()

        # ---- answers in the right column, 1440: what the middle redraws, focus, and the scroll position
        ctx, p = open_ink(1440, 900)
        def answer_keeps(path, qid, redraw, name, click=None):
            p.goto(url + path); p.wait_for_selector("#view h1"); p.wait_for_selector(f"#side [data-q='{qid}'], #side [data-answer='{qid}']", state="attached")
            more = p.locator("#side details.moreq")
            if more.count() and not more.evaluate("d => d.open"): more.locator("summary").click()
            p.evaluate("document.querySelector('#view').firstElementChild.dataset.sentinel = '1'")
            el = p.locator(click or f"[data-answer='{qid}']")
            el.scroll_into_view_if_needed()
            if click: p.evaluate("window.scrollBy(0, 40)"); y0 = p.evaluate("scrollY"); el.click()  # focus moves to the result row: keep it in view
            else:  # typed answers move no focus: scroll well away first, answer with the keyboard (no scrolling to the field)
                el.fill("上午十点"); p.evaluate("window.scrollTo(0, 600)"); y0 = p.evaluate("scrollY"); p.keyboard.press("Enter")
            p.wait_for_selector(f"[data-done='{qid}']", state="attached"); p.wait_for_timeout(300)  # a 4th+ question sits in the fold, closed again after the redraw (as before)
            redrawn = p.locator("#view [data-sentinel]").count() == 0
            y1 = p.evaluate("scrollY")
            check(f"{name}: the middle is {'redrawn' if redraw else 'left as it was'}", redrawn == redraw, f"redrawn={redrawn}")
            check(f"   …the scroll position stays ({y0} → {y1})", abs(y1 - y0) <= 2 and y0 > 0, f"{y0} → {y1}")
        answer_keeps(f"/ink#/d/{DATES[2]}", "q_ink5_thirty", False, "on another day (#/d/ 5 days ago), answering the question of 30 days ago")
        answer_keeps(f"/ink#/d/{DATES[1]}", "q_ink5_two", True, "on the question's own day (#/d/ 2 days ago)")
        check("   …and that day now shows the answer", "上午十点" in (p.inner_text("#view .answers") if p.locator("#view .answers").count() else ""))
        answer_keeps("/ink", "q_ink5_nine", True, "on #/ (the newest day)")
        answer_keeps("/ink#/p/" + urllib.parse.quote("搬家清单"), "q_ink5_pending", True, "on the question's own page (#/p/搬家清单)", click="[data-q='q_ink5_pending'][data-pdone='0']")
        check("   …focus on the result row (press, 1440)", p.evaluate("document.activeElement?.dataset?.done") == "q_ink5_pending", p.evaluate("document.activeElement?.outerHTML?.slice(0, 80)"))
        ctx.close()

        # ---- B4 (postreview §4): S3-3, S3-4, S3-1, S3-2 on questions written into the fictional data now
        def add_question(date, qid, text, slug=None):
            f = data / "wiki" / "days" / f"{date}.json"
            d = json.loads(f.read_text())
            d.setdefault("questions", []).append({"id": qid, "date": date, "kind": "open", "text": text, "expiresAt": "2099-01-01", **({"slug": slug} if slug else {})})
            f.write_text(json.dumps(d, ensure_ascii=False))
        add_question(DATES[3], "q_b4_scroll", "看的第二套房几楼？")
        add_question(DATES[4], "q_b4_fold", "沙发最后怎么处理的？")
        add_question(DATES[5], "q_b4_page", "搬家公司定了哪一家？", "搬家清单")
        ctx, p = open_ink(1440, 900)
        def open_more():
            more = p.locator("#side details.moreq")
            if more.count() and not more.evaluate("d => d.open"): more.locator("summary").click()
        def type_answer(qid, words):
            open_more(); f = p.locator(f"#side [data-answer='{qid}']"); f.fill(words); f.press("Enter")
            p.wait_for_selector(f"[data-done='{qid}']", state="attached"); p.wait_for_timeout(300)
        # S3-3 (a): #/, the left column scrolled to its end (made short so it scrolls), the earlier-year fold opened by hand
        p.goto(url + "/ink#/"); p.wait_for_selector("#view h1"); p.wait_for_selector("#side [data-answer='q_b4_scroll']", state="attached")
        p.evaluate("(() => { const d = document.querySelector('#days'); d.style.maxHeight = '160px'; d.querySelector('details.dayyear').open = true; d.scrollTop = d.scrollHeight; })()")
        s0 = p.evaluate("document.querySelector('#days').scrollTop")
        type_answer("q_b4_scroll", "三楼")
        s1 = p.evaluate("document.querySelector('#days').scrollTop")
        check(f"S3-3: answering in the right column on #/ leaves the left column's scroll position ({s0} → {s1})", s0 > 0 and abs(s1 - s0) <= 1, f"{s0} → {s1}")
        # S3-3 (b): an old day (its route opened the fold), the fold closed by hand, an answer about another day
        p.goto(url + f"/ink#/d/{DATES[-1]}"); wait_title(p, title_of(DATES[-1])); p.wait_for_selector("#side [data-answer='q_b4_fold']", state="attached")
        fold = p.locator(f'#days details.dayyear[data-year="{old_year}"]')
        was_open = fold.evaluate("d => d.open")
        fold.locator("summary").click(); p.wait_for_timeout(100)
        type_answer("q_b4_fold", "送给了邻居")
        check("S3-3: the earlier-year fold closed by hand stays closed after an answer in the right column", was_open and not fold.evaluate("d => d.open") and current(p) == DATES[-1], f"was_open={was_open} open={fold.evaluate('d => d.open')}")
        # S3-4: words typed in the right column (not sent) and opened folds survive an action in the middle
        p.goto(url + "/ink#/p/" + urllib.parse.quote("搬家清单")); p.wait_for_selector("#view h1"); p.wait_for_selector("#side [data-answer='q_b4_page']", state="attached")
        open_more()
        p.fill("#side [data-answer='q_b4_page']", "还没想好"); p.fill("#aboutText", "每天早上喝水")
        p.locator("#side details.nsrc summary").click()
        p.evaluate("document.querySelector('#view').firstElementChild.dataset.sentinel = '1'")
        p.locator("#view [data-pending]").first.click()
        p.wait_for_function("() => !document.querySelector('#view [data-sentinel]') && document.querySelector('#view h1')"); p.wait_for_timeout(300)
        got = p.evaluate("""() => ({ answer: document.querySelector("#side [data-answer='q_b4_page']")?.value, about: document.querySelector('#aboutText')?.value,
          nsrc: !!document.querySelector('#side details.nsrc')?.open, moreq: document.querySelector('#side details.moreq')?.open ?? null })""")
        check("S3-4: after an action in the middle, the right column still holds the unsent words (answer field and 关于我)", got["answer"] == "还没想好" and got["about"] == "每天早上喝水", json.dumps(got, ensure_ascii=False))
        check("   …and the folds that were open (今晚会读的来源, 还有 N 个问题) are still open", got["nsrc"] and got["moreq"] in (True, None), json.dumps(got, ensure_ascii=False))
        # S3-1: on the page, typing an answer to the page's own question redraws the middle (an earlier answer here already
        # left the same 「依据变了」 line, so the sentinel says whether the middle was drawn again)
        p.evaluate("document.querySelector('#view').firstElementChild.dataset.sentinel = '1'")
        open_more(); p.locator("#side [data-answer='q_b4_page']").fill("还没想好，下周定")  # S3-1 on its own (S3-4 checked the kept words above)
        p.locator("#side [data-answer='q_b4_page']").press("Enter")
        p.wait_for_selector("[data-done='q_b4_page']", state="attached"); p.wait_for_timeout(400)
        redrawn = p.locator("#view [data-sentinel]").count() == 0
        stale = p.locator("#view .stale").filter(has_text="你回答了关于这里的问题").count() == 1
        check("S3-1: #/p/搬家清单, a typed answer to its question → the middle is drawn again and shows 「依据变了：你回答了关于这里的问题」", redrawn and stale, f"redrawn={redrawn} stale={stale}")
        check("   …the sent answer field is gone, the 关于我 words are still there", p.locator("#side [data-answer='q_b4_page']").count() == 0 and p.input_value("#aboutText") == "每天早上喝水")
        # S3-2: a day written while the page sits on #/d/, then back to #/ → the new day is there
        p.goto(url + f"/ink#/d/{DATES[2]}"); wait_title(p, title_of(DATES[2]))
        (data / "wiki" / "days" / f"{TODAY}.json").write_text(json.dumps({"date": TODAY, "summary": "新的一天", "items": [{"id": "i_b4_new", "kind": "did", "text": "把钥匙交给了房东", "sources": [f"chat:{TODAY}:1"]}],
            "questions": [], "answers": [], "created_at": f"{TODAY}T23:05:00", "status": "done"}, ensure_ascii=False))
        p.click("header h1 a")
        try: wait_title(p, title_of(TODAY)); fresh = True
        except Exception: fresh = False
        check("S3-2: a day written while on #/d/ — back on #/ it is in the left column (marked) and in the middle", fresh and p.locator(f'#days a[data-day="{TODAY}"]').count() == 1 and current(p) == TODAY, f"title={title(p)} current={current(p)}")
        if SHOTS: p.screenshot(path=f"{SHOTS}/b4-new-day-1440.png")
        ctx.close()
        # S3-5: /api/wiki failing on the first read → one line in the right column
        ctx = browser.new_context(viewport={"width": 1440, "height": 900}); p = ctx.new_page(); p.add_init_script(SILENCE_JS)
        p.route(lambda u: urllib.parse.urlparse(u).path == "/api/wiki", lambda r: r.fulfill(status=500, content_type="application/json", body='{"error":"读不了"}'))
        p.goto(url + "/ink")
        try: p.wait_for_function("() => document.querySelector('#side')?.textContent.includes('出错了')", timeout=8000); sideerr = True
        except Exception: sideerr = False
        check("S3-5: /api/wiki answers 500 → the right column says 「出错了：…」", sideerr, p.inner_text("#side"))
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
