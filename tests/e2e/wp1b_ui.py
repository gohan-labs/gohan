"""PLAN_IMPROVE §13.3 / 13.4 (WP1b-1) — silent browser check of the 修复 path against a server on a THROWAWAY data dir
(the test writes the broken files itself; never a copy of the real data):
  python3 tests/e2e/wp1b_ui.py <data-dir-the-server-uses> <out-dir>
At 1440×900, 1280×720, 390×844: the assistant page says how many records can't be read (one line + 「去修复」); 设置 lists
each with its 修复 (two steps: the rule, then 「确认修复」) and the lost Notion parent (link / 「那边没有」); every button is
clickable; after the repairs 设置 says all records are fine; the bad bytes are kept aside; the mail ledger has its fence."""
import sys, os, json, glob, time
sys.path.insert(0, os.path.dirname(__file__))
import sim_audio as sc
from playwright.sync_api import sync_playwright
DATA, OUT = sys.argv[1], sys.argv[2]; os.makedirs(OUT, exist_ok=True)
U = os.environ.get("GOHAN_TEST_URL", "http://localhost:4399"); fails = []; errs = []
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)
HIT = """(sel) => [...document.querySelectorAll(sel)].filter(b => b.offsetParent).map(b => { b.scrollIntoView({block: 'nearest'}); const r = b.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!h && (h === b || b.contains(h)); })"""
def break_files():
    for pat in ["mail/send-ledger.json*", "consent.json*", "cloud/exports.json*"]:
        for f in glob.glob(f"{DATA}/{pat}"): os.remove(f)
    os.makedirs(f"{DATA}/mail", exist_ok=True); os.makedirs(f"{DATA}/cloud", exist_ok=True)
    open(f"{DATA}/mail/send-ledger.json", "w").write("{oops")
    open(f"{DATA}/consent.json", "w").write('["not", "a", "map"]')
    json.dump({"parents": {}, "docs": {}, "needParent": ["notion"], "repairedAt": "2026-11-03T10:00:00Z"}, open(f"{DATA}/cloud/exports.json", "w"))

with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream"])
    for vw, vh, tag in [(1440, 900, "desktop"), (1280, 720, "laptop"), (390, 844, "phone")]:
        print(f"\n[{tag} {vw}×{vh}]")
        break_files()
        p = b.new_context(viewport={"width": vw, "height": vh}).new_page(); p.add_init_script(sc.INIT_JS)
        p.on("pageerror", lambda e: errs.append(f"{tag}: {e}"))
        p.route("**/api/tts", lambda r: r.fulfill(status=500, body="{}"))
        # docs/gohan/21 §3: one line with the other setup notices, its button goes to 设置 · 需要处理
        p.goto(U + "/?debug"); p.wait_for_selector("#setupWarn:not([hidden])", timeout=18000)
        h = p.inner_text("#setupWarn")
        check("助理页一句话说明记录异常 + 「去修复」", "记录" in h and p.inner_text("#setupWarnAction") == "去修复", h)
        p.click("#setupWarnAction"); p.wait_for_selector("#healthBox .row[data-key]"); p.wait_for_timeout(600)
        rows = p.locator("#healthBox .row[data-key]")
        txt = p.inner_text("#healthBox")
        check("设置顶部列出三项：发信记录、项目授权、Notion 的「Jarvis」页", rows.count() == 3 and "发信记录" in txt and "项目授权" in txt and "Notion" in txt, txt[:120].replace("\n", " "))
        hits = p.evaluate(HIT, "#healthBox button")
        check("修复相关的按钮都点得到", len(hits) >= 4 and all(hits), str(hits))
        p.screenshot(path=f"{OUT}/wp1b-{tag}-health.png")
        row = p.locator("#healthBox .row[data-key]", has_text="发信记录")
        row.locator("button", has_text="修复").click(); p.wait_for_timeout(200)
        check("第一次点：先说会怎么修（不弹窗）", "已发送" in row.inner_text() and row.locator("button", has_text="确认修复").count() == 1)
        row.locator("button", has_text="确认修复").click(); p.wait_for_timeout(800)
        led = json.load(open(f"{DATA}/mail/send-ledger.json"))
        check("发信记录修好：有修复时间（旧草稿发送前先查），当天不能发给新地址；坏文件另存了一份",
              bool(led.get("fence")) and bool(led.get("closedNewAddrsDay")) and bool(glob.glob(f"{DATA}/mail/send-ledger.json.corrupt-*")) and not os.path.exists(f"{DATA}/mail/send-ledger.json.broken"))
        p.locator("#healthBox .row[data-key]", has_text="Notion").locator("button", has_text="那边没有").click(); p.wait_for_timeout(800)
        r2 = p.locator("#healthBox .row[data-key]", has_text="项目授权")
        r2.locator("button", has_text="修复").click(); p.wait_for_timeout(200)
        r2.locator("button", has_text="确认修复").click(); p.wait_for_timeout(800)
        check("全部修好后：没有要修复的记录了", p.locator("#healthBox .row[data-key]").count() == 0, p.inner_text("#healthBox")[:80])
        check("Notion：那边没有 → 不再要链接", "needParent" not in json.load(open(f"{DATA}/cloud/exports.json")))
        check("不横向溢出", not p.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
        p.screenshot(path=f"{OUT}/wp1b-{tag}-fixed.png")
        p.context.close()
    b.close()
print(f"\npage errors: {errs[:5]}")
print(f"\n{'ALL PASS' if not fails and not errs else 'FAIL'} — {len(fails)} failed: {fails}")
sys.exit(1 if fails or errs else 0)
