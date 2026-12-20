"""Silent browser self-test of 我的维基 after M4.2 phase C (daily page, source → original record,
conflict choices, story lines). Run against the made-up wiki from tests/e2e/fixture_wiki.ts (no real data):
  npx tsx tests/e2e/fixture_wiki.ts <temp data dir>
  HOME=<temp> SP_DATA_DIR=<temp data dir> SP_AGENTS=0 SP_GOOGLE=0 SP_MAIL=0 PORT=4399 npx tsx src/server/index.ts &
  python3 tests/e2e/wiki_selftest.py <out-dir>
Muted Chromium; no audio is involved on these pages.
61 step 5 B4 (postreview S2-1): the 烂笔头 is three columns now — the newest day is the middle column (`#view h1` is its
date, the left column `#days` marks it), the source chips are in `#view .card.review`, a day is opened from the left
column (behind 「选日期」 in one column). Same checks as before.
"""
import os, sys, time
from playwright.sync_api import sync_playwright

S = sys.argv[1]; os.makedirs(S, exist_ok=True)
U = "http://localhost:4399"; errs = []; fails = []

def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)

OVERFLOW = "document.documentElement.scrollWidth > innerWidth + 1"

def suite(b, vw, vh, tag, mutate):
    print(f"\n[维基 {tag} {vw}×{vh}]")
    p = b.new_context(viewport={"width": vw, "height": vh}).new_page()
    p.on("pageerror", lambda e: errs.append(f"{tag}: {e}")); p.on("console", lambda m: m.type == "error" and errs.append(f"{tag}: {m.text}"))
    p.goto(U + "/wiki"); p.wait_for_selector("#view h1", timeout=15000); time.sleep(0.6)
    p.screenshot(path=f"{S}/wiki-{tag}-home.png", full_page=True)
    check("首页：有「故事线」", p.locator("h2:has-text('故事线')").count() == 1)
    check("首页：故事线卡片 ≥1", p.locator("a.pagecard.story").count() >= 1, str(p.locator("a.pagecard.story").count()))
    # the h2 「最近一天的日记」 is gone (61 step 5): the middle column's title is the newest day, the left column marks it
    newest = (p.evaluate("fetch('/api/wiki').then(r => r.json()).then(j => j.dayList || [])") or [""])[0]
    shown = p.get_attribute("#view h1 time", "datetime") if p.locator("#view h1 time").count() else None
    marked = p.get_attribute('#days a[aria-current="page"]', "data-day") if p.locator('#days a[aria-current="page"]').count() == 1 else None
    check("首页：中栏标题是最新那天，左栏标着它", bool(newest) and shown == newest and marked == newest, f"{newest} {shown} {marked}")
    check("首页：最新一天的日记带类别标签", p.locator("#view .card.review .kind").count() >= 1)
    check("首页：不横向溢出", not p.evaluate(OVERFLOW))
    # the baseline week's tally (retired 2026-11-05, D3) was deleted from the page in 61 step 0: it must stay gone
    check("基线周计数已删：首页没有", p.locator(".tally, [data-tally]").count() == 0)
    # source chip → the stored record
    btn = p.locator("#view .card.review .srcbtn").first
    if btn.count():
        btn.click(); p.wait_for_selector(".tracebox", timeout=5000)
        txt = p.text_content(".tracebox") or ""
        check("点来源：显示原始记录", len(txt.strip()) > 10, txt.strip()[:40])
        p.screenshot(path=f"{S}/wiki-{tag}-trace.png", full_page=False)
    else:
        check("首页：复盘里有可点的来源", False)
    # conflict question (seeded into the copy) → one-tap choice
    if mutate and p.locator("[data-choice='take']").count():
        p.locator("[data-choice='take']").first.click(); time.sleep(0.8)
        check("冲突：点「以今天为准」后问题消失", p.locator("[data-choice='take']").count() == 0)
    elif mutate:
        check("冲突问题显示了选择按钮", False)
    # one day
    # open a day from the left column (one column: behind 「选日期」); another day than the newest when there is one
    if p.locator("#pickDay").is_visible(): p.click("#pickDay")
    links = p.locator("#days a[data-day]")
    link = links.nth(1) if links.count() > 1 else links.first
    day = link.get_attribute("data-day"); link.click()
    p.wait_for_function("(d) => location.hash === '#/d/' + d && document.querySelector('#view h1 time')?.getAttribute('datetime') === d", arg=day, timeout=8000)
    p.wait_for_selector("#view .card.review .items li", timeout=8000); time.sleep(0.3)
    p.screenshot(path=f"{S}/wiki-{tag}-day.png", full_page=True)
    check("一天：条目都有来源", p.locator("#view .card.review .items li").count() >= 1 and p.locator("#view .card.review .items li").count() == p.locator("#view .card.review .items li .src").count())
    check("一天：不横向溢出", not p.evaluate(OVERFLOW))
    # a story line
    p.goto(U + "/wiki"); p.wait_for_selector("a.pagecard.story", timeout=8000)
    p.locator("a.pagecard.story").first.click(); p.wait_for_selector(".beats .beat", timeout=8000); time.sleep(0.4)
    p.screenshot(path=f"{S}/wiki-{tag}-story.png", full_page=True)
    n = p.locator(".beats .beat").count()
    check("故事线：至少 2 步", n >= 2, str(n))
    dates = p.eval_on_selector_all(".beats .beat .d", "els => els.map(e => e.textContent.trim())")
    check("故事线：按日期从早到晚", dates == sorted(dates), " ".join(dates))
    check("故事线：不横向溢出", not p.evaluate(OVERFLOW))
    if vw < 700:
        w = p.evaluate("Math.round(document.querySelector('.beats .beat .body').getBoundingClientRect().width)")
        check("手机：步骤正文有足够宽度", w >= 260, f"{w}px")
    if mutate and p.locator("[data-beat-ok]").count():
        before = p.locator("[data-beat-ok]").count()
        p.locator("[data-beat-ok]").first.click(); time.sleep(0.8)
        check("故事线：点 ✓ 后少一个待确认", p.locator("[data-beat-ok]").count() == before - 1)
    p.click("#splitBtn")
    check("故事线：拆分时出现勾选框", p.locator(".pick:not([hidden])").count() == n)
    p.context.close()

with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--mute-audio"])
    suite(b, 1440, 900, "desktop", True)
    suite(b, 1280, 800, "laptop", False)
    suite(b, 390, 844, "phone", False)
    b.close()
check("没有 JS 错误", not errs, "; ".join(errs[:3]))
print(f"\n{'ALL GREEN' if not fails else f'{len(fails)} FAILED: ' + ', '.join(fails)}")
sys.exit(1 if fails else 0)
