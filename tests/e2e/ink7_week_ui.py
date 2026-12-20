"""docs/gohan/61 step 7 (B1; B3 = brief §6: 「上周」) — 「上周」 on top of the 烂笔头's right column, in a real (muted) browser.
Isolated server on a free port (never 4321), temp HOME and data folder with FICTIONAL data (tests/e2e/fixture_ink7.ts), keys
removed, agents / Google / mail off; the nightly counts as on through the test-only fake launchd (GOHAN_FAKE_LAUNCHD,
nothing installed). Muted Chromium + SILENCE_JS; nothing here starts a conversation. Removes everything on exit.
PROVES:
  - 1440: the right column starts with 「上周 · M 月 D 日–…」 (h2; the range never wraps), above 等你回复 / the nightly card; two lines in D's order,
    each followed by its days (「周一 · 周三」, links #/d/<day>, aria-label with the date); only 「不对」 (no 「对，继续留意」);
    a line whose words carry <img onerror> shows them as text (no element, nothing run);
  - the earlier-week card 「每周规律」 shows only the week before (its line), never this week's lines;
  - clicking a line's day opens that day in the middle (hash #/d/…, its title);
  - 「不对」 → the row says 「已不再提类似的」 with 「撤销」 (named 「撤销：<first 12 characters>」), focus on that row; 撤销 →
    the line is back;
  - B3 §6.5: three columns with an open question: one ice-blue 「等你回 1 →」 above 「上周」, taking focus to 等你回复 (not shown
    in one or two columns, where the bar has its own);
  - B3 §6.4/§6.6/§6.7/§6.9: the week failed twice → the line is the API's `say` word for word, ice blue, no link; the bar
    button shows (1024); the earlier week's broken record → 「…那一周…」 in the same ice blue; no run's record → the API's
    not-yet `say`;
  - /api/wiki/week answers no-store with only {week, state, from, to, lines}; a line only {text, days, pid};
  - 390 and 1024: 「上周」 is a button in the bar above the diary; it puts focus on the block's heading; no horizontal
    overflow at 1440 / 1024 / 390; no page errors.
DOES NOT PROVE: the conversation tool and its card (B2), a real night's run, the author's data, a screen reader's speech,
touch input, or how it reads to a person.
python3 tests/e2e/ink7_week_ui.py [screenshot-dir]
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
def _alarm(*_): raise Watchdog("ink7_week_ui ran over 4 minutes — stopped (server and temp folders are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(240)

OVERFLOW = "document.documentElement.scrollWidth > innerWidth + 1"
KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN", "WIKI_REPOS"]
WEEK = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
TODAY = time.strftime("%Y-%m-%d")
md = lambda d: f"{int(d[5:7])} 月 {int(d[8:10])} 日"
def title_of(d):
    x = datetime.date.fromisoformat(d)
    t = f"{md(d)} {WEEK[x.weekday()]}"
    return t if d[:4] == TODAY[:4] else f"{d[:4]} 年 {t}"
def week_range(a, b): return f"{md(a)}–{int(b[8:10])} 日" if a[:7] == b[:7] else f"{md(a)}–{md(b)}"

procs = []
with tempfile.TemporaryDirectory(prefix="gohan-ink7-", dir="/tmp") as tmp:
  try:
    tmp = Path(tmp).resolve()
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    assert port != 4321
    home, data, fake = tmp / "home", tmp / "data", tmp / "launchd"
    (home / "Documents").mkdir(parents=True); (data / "nightly").mkdir(parents=True); (fake / "LaunchAgents").mkdir(parents=True)
    (fake / "LaunchAgents/com.speakingpractice.nightly.plist").write_text("<plist/>"); (fake / "loaded.json").write_text('["com.speakingpractice.nightly"]')
    fx = json.loads(subprocess.run(["npx", "tsx", "tests/e2e/fixture_ink7.ts", str(data), TODAY], cwd=ROOT, check=True, capture_output=True, text=True).stdout.strip().splitlines()[-1])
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

    HEAD = f"上周 · {week_range(fx['from'], fx['to'])}"
    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--mute-audio"])
        errors = []
        def open_ink(w, h, path="/ink"):
            ctx = browser.new_context(viewport={"width": w, "height": h}); p = ctx.new_page()
            p.add_init_script(SILENCE_JS)
            p.on("pageerror", lambda e: errors.append(f"{w}: {e}"))
            p.on("console", lambda m: m.type == "error" and "Failed to load resource" not in m.text and errors.append(f"{w}: {m.text}"))
            p.goto(url + path); p.wait_for_selector("#side .thisweek", timeout=15000); p.wait_for_selector("#view h1", timeout=15000); p.wait_for_timeout(300)
            return ctx, p

        ctx, p = open_ink(1440, 900)
        # ---- the API (the unit tests check the reader in detail)
        api = p.evaluate("fetch('/api/wiki/week').then(async r => ({ cc: r.headers.get('cache-control'), j: await r.json() }))")
        j = api["j"]
        check("/api/wiki/week: no-store, only {week, state, from, to, lines}", api["cc"] == "no-store" and sorted(j.keys()) == ["from", "lines", "state", "to", "week"], json.dumps(api, ensure_ascii=False))
        check("   …each line only {text, days, pid}", j["state"] == "ready" and [sorted(l.keys()) for l in j["lines"]] == [["days", "pid", "text"]] * 2, json.dumps(j, ensure_ascii=False))

        # ---- 1440: on top of the right column
        first = p.evaluate("document.querySelector('#side > h2')?.textContent.trim()")
        check("1440: the right column starts with 「上周 · …」", first == HEAD, f"{first!r} vs {HEAD!r}")
        ws = p.evaluate("getComputedStyle(document.querySelector('#weekHead .wkrange')).whiteSpace")
        check("   …its date range never wraps (white-space: nowrap)", ws == "nowrap", ws)
        wp = p.locator("#side .wkpending button")
        check("   …three columns with an open question: 「等你回 1 →」 above it, ice blue", wp.is_visible() and wp.inner_text().strip() == "等你回 1 →" and p.evaluate("document.querySelector('#side').firstElementChild.className") == "wkpending"
              and p.evaluate("getComputedStyle(document.querySelector('#side .wkpending button')).color") == p.evaluate("getComputedStyle(document.querySelector('#toPending')).color"), wp.inner_text() if wp.count() else "none")
        wp.click(); p.wait_for_timeout(200)
        check("   …it takes focus to 等你回复 (as #toPending does)", p.evaluate("document.activeElement?.textContent?.trim()") == "等你回复", str(p.evaluate("document.activeElement?.outerHTML?.slice(0, 80)")))
        order = p.evaluate("[...document.querySelectorAll('#side > h2')].map(h => h.textContent.trim().split(' ')[0])")
        check("   …above the nightly card and the earlier-week card", order[0] == "上周" and order.index("每晚帮你写日记") > 0, str(order))
        lines = p.locator("#side .thisweek .pat .wktext")
        check("   …two lines, in D's order", lines.count() == 2 and lines.nth(0).inner_text().startswith(fx["lineA"]) and lines.nth(1).inner_text().startswith(fx["lineB"]), str(lines.all_inner_texts()))
        days = p.locator("#side .thisweek .pat").first.locator(".wkdays a")
        hrefs = days.evaluate_all("as => as.map(a => [a.getAttribute('href'), a.textContent.trim(), a.getAttribute('aria-label')])")
        want = [[f"#/d/{fx['mon']}", "周一", f"{md(fx['mon'])} 周一"], [f"#/d/{fx['wed']}", "周三", f"{md(fx['wed'])} 周三"]]
        check("   …each line followed by its days 「周一 · 周三」, links #/d/<day>, labelled with the date", hrefs == want, json.dumps(hrefs, ensure_ascii=False))
        btns = p.locator("#side .thisweek button").all_inner_texts()
        check("   …only 「不对」 (no 「对，继续留意」)", btns == ["不对", "不对"], str(btns))
        check("   …markup in a line's words is text: no <img> in the block, nothing run", p.locator("#side .thisweek img").count() == 0 and p.evaluate("window.__pwned === undefined") and "<img" in lines.nth(1).inner_text(), lines.nth(1).inner_text())
        weekly = p.locator("#side .card.weekly")
        wtext = weekly.inner_text() if weekly.count() else ""
        check("the earlier-week card shows only the week before (its line), never this week's", weekly.count() == 1 and fx["lineE"] in wtext and fx["lineA"] not in wtext and md(fx["from"]) not in wtext and md(fx["earlierFrom"]) in wtext, wtext)
        check("1440: no horizontal overflow; 「上周」 bar button not shown (three columns)", not p.evaluate(OVERFLOW) and not p.locator("#toWeek").is_visible())
        if SHOTS: p.screenshot(path=f"{SHOTS}/week-1440.png", full_page=True)

        # ---- a day link opens that day
        days.nth(1).click()
        try: p.wait_for_function("(t) => document.querySelector('#view h1')?.textContent.trim() === t", arg=title_of(fx["wed"]), timeout=5000); opened = True
        except Exception: opened = False
        check("clicking 「周三」 opens that day in the middle (#/d/…)", opened and p.evaluate("location.hash") == f"#/d/{fx['wed']}", f"{p.evaluate('location.hash')} {p.inner_text('#view h1')}")

        # ---- 不对 → 已不再提类似的 · 撤销; undo
        p.locator("#side .thisweek .pat").first.locator("button", has_text="不对").click()
        try: p.wait_for_selector('#side .thisweek [data-patdone="pt_e2e_a"]', timeout=5000); rejected = True
        except Exception: rejected = False
        row = p.locator("#side .thisweek .pat").first.inner_text() if rejected else ""
        check("「不对」 → the row says 「已不再提类似的」 with 「撤销」", rejected and "已不再提类似的" in row and "撤销" in row and fx["lineA"] not in p.inner_text("#side .thisweek"), row)
        undo_label = p.locator("#side .thisweek button", has_text="撤销").get_attribute("aria-label")
        check("   …撤销 is named 「撤销：<first 12 characters>」", undo_label == f"撤销：{fx['lineA'][:12]}", str(undo_label))
        focused = p.evaluate("document.activeElement?.dataset?.patdone || ''")
        check("   …focus on that row", focused == "pt_e2e_a", focused)
        check("   …the other line stays", fx["lineB"][:8] in p.inner_text("#side .thisweek"))
        if SHOTS: p.screenshot(path=f"{SHOTS}/week-rejected-1440.png")
        p.locator("#side .thisweek button", has_text="撤销").click()
        try: p.wait_for_function("(t) => document.querySelector('#side .thisweek')?.textContent.includes(t)", arg=fx["lineA"], timeout=5000); back = True
        except Exception: back = False
        check("撤销 → the line is back", back)
        ctx.close()

        # ---- 1024 and 390: the bar button
        for w, h in [(1024, 768), (390, 844)]:
            ctx, p = open_ink(w, h)
            tw = p.locator("#toWeek")
            check(f"{w}: 「上周」 is a button in the bar above the diary", tw.is_visible() and tw.inner_text().strip() == "上周")
            check(f"   …{w}: no 「等你回」 line above 「上周」 (the bar has its own)", not p.locator("#side .wkpending button").is_visible() and p.locator("#toPending").is_visible())
            tw.click(); p.wait_for_timeout(200)
            check(f"   …it puts focus on the block's heading", p.evaluate("document.activeElement?.id") == "weekHead", str(p.evaluate("document.activeElement?.outerHTML?.slice(0, 80)")))
            check(f"   …no horizontal overflow at {w}", not p.evaluate(OVERFLOW), str(p.evaluate("[document.documentElement.scrollWidth, innerWidth]")))
            if w == 390:
                small = p.locator("#side .thisweek .wkdays a").evaluate_all("as => as.map(a => a.getBoundingClientRect().height)")
                check("   …390: each day link is at least 32px tall", small and min(small) >= 32, str(small))
            if SHOTS: p.screenshot(path=f"{SHOTS}/week-{w}.png", full_page=True)
            ctx.close()

        # ---- B3: state lines come from the API's say; failed / unreadable ice blue, no link
        pat_dir = data / "wiki" / "patterns"
        (pat_dir / f"{fx['week']}.json").write_text(json.dumps({"week": fx["week"], "status": "failed", "attempts": 2, "runId": "wk_fixture_abc", "model": "m", "created_at": "", "patterns": []}))
        (pat_dir / f"{fx['earlierWeek']}.json").write_text("{ not json")
        for w, h in [(1440, 900), (1024, 768)]:
            ctx, p = open_ink(w, h)
            say = p.evaluate("fetch('/api/wiki/week').then(r => r.json())").get("say")
            line = p.locator("#side .thisweek [data-wkstate]")
            check(f"{w}: failed twice → the line is the API's say word for word", say == "上周的整理试了两次都没成功，不会再自动试。" and line.inner_text().strip() == say, f"{say!r} / {line.inner_text()!r}")
            check(f"   …{w}: ice blue (wkneed), no link in it", line.get_attribute("class") == "wkneed" and line.locator("a").count() == 0)
            if w == 1024: check("   …1024: the bar's 「上周」 button shows for a failed week too", p.locator("#toWeek").is_visible())
            old = p.locator("#side .card.weekly [data-wkstate]")
            same_color = old.count() and p.evaluate("[...document.querySelectorAll('#side .thisweek .wkneed, #side .card.weekly .wkneed')].map(e => getComputedStyle(e).color)")
            check(f"   …{w}: the earlier week's broken record says 那一周, in the same ice blue", old.count() == 1 and old.inner_text().strip() == "授权或整理记录读不了，那一周的小结先不显示。" and old.get_attribute("class") == "wkneed" and len(set(same_color)) == 1, f"{old.inner_text() if old.count() else 'none'} {same_color}")
            if SHOTS and w == 1440: p.screenshot(path=f"{SHOTS}/week-failed-1440.png", full_page=True)
            ctx.close()
        (pat_dir / f"{fx['week']}.json").unlink()
        ctx, p = open_ink(1440, 900)
        say = p.evaluate("fetch('/api/wiki/week').then(r => r.json())")
        line = p.locator("#side .thisweek [data-wkstate]").inner_text().strip()
        check("no record of the run → not-yet, the line is the API's say (Monday after: 「今晚…补上」, other days no promise)", say.get("state") == "not-yet" and line == say.get("say") and ("今晚整理时会补上" in line) == (datetime.date.fromisoformat(TODAY) == datetime.date.fromisoformat(fx["to"]) + datetime.timedelta(days=1)), f"{say} / {line!r}")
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
