"""PLAN_IMPROVE §12 (WP1a) — silent browser check of the page parts: the undo LIST + acknowledgements (F17), the mail
unknown card (再查一次 / 我看过了，没发出), the calendar / export 「已查看 / 我看过了」 cards, the timeout reply, a broken
consent file in 项目授权 (/connections). Every server answer is routed by the test (no model, no Google).
  SP_DATA_DIR=<empty dir> PORT=4399 npx tsx src/server/index.ts &   python3 tests/e2e/wp1_ui.py <out-dir>"""
import sys, os, json, time
sys.path.insert(0, os.path.dirname(__file__))
import sim_audio as sc
from playwright.sync_api import sync_playwright
U = "http://localhost:4399"; OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True); fails = []; errs = []
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)
HIT = """(sel) => [...document.querySelectorAll(sel)].filter(b => b.offsetParent).map(b => { b.scrollIntoView({block: 'nearest'}); const r = b.getBoundingClientRect(); const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!h && (h === b || b.contains(h)); })"""

with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream"])
    for vw, vh, tag in [(1280, 720, "laptop"), (390, 844, "phone")]:
        print(f"\n[{tag} {vw}×{vh}]")
        p = b.new_context(viewport={"width": vw, "height": vh}).new_page(); p.add_init_script(sc.INIT_JS)
        p.add_init_script("window.speechSynthesis && (window.speechSynthesis.speak = () => {}, window.speechSynthesis.cancel = () => {});")
        p.on("pageerror", lambda e: errs.append(f"{tag}: {e}"))
        acks, posts, give = [], [], {"again": False}
        p.add_init_script("try { sessionStorage.setItem('sp_session', 's_test'); } catch {}")  # a timeout reply always comes from a turn with a session
        def actions(route):
            kind = route.request.url.split("?")[0].rsplit("/", 1)[-1]
            body = json.loads(route.request.post_data or "{}")
            if kind == "ack": acks.extend(body.get("ids", []))
            if kind == "pending": return route.fulfill(status=200, content_type="application/json", body=json.dumps({"pending": [], "held": [], **({"undoable": [{"action": "wiki_bookmark", "executionId": "x_again"}]} if give["again"] else {})}))
            route.fulfill(status=200, content_type="application/json", body='{"ok":true}')
        p.route("**/api/actions/*", actions)
        p.route("**/api/mail/unknown", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"items": [{"id": "a_1", "draftId": "d_1", "subject": "测试 · test", "at": "2026-11-03T10:00:00Z"}]})))
        mail_answers = ["unknown", "not_sent"]
        p.route("**/api/mail/recheck", lambda r: (posts.append("recheck"), r.fulfill(status=200, content_type="application/json", body=json.dumps({"result": mail_answers.pop(0)}))))
        p.route("**/api/mail/resolve", lambda r: (posts.append("resolve"), r.fulfill(status=200, content_type="application/json", body=json.dumps({"result": mail_answers.pop(0)}))))
        p.route("**/api/calendar/open", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"items": [{"id": "ev1", "title": "给房东打电话", "start": "2026-11-04T14:00:00+00:00"}]})))
        p.route("**/api/calendar/checked", lambda r: (posts.append("cal-checked"), r.fulfill(status=200, content_type="application/json", body='{"ok":true}')))
        p.route("**/api/exports/open", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"items": [{"key": "notion:doc:d1", "svc": "notion", "what": "doc", "title": "面试复盘"}]})))
        p.route("**/api/exports/checked", lambda r: (posts.append("exp-checked"), r.fulfill(status=200, content_type="application/json", body='{"ok":true}')))
        p.route("**/api/tts", lambda r: r.fulfill(status=500, body="{}"))
        p.goto(U + "/?debug"); p.wait_for_timeout(1500)

        # the three "needs you" cards are there on load and clickable
        txt = p.inner_text("#cards")
        check("发信「不确定」卡、日历「已查看」卡、导出「我看过了」卡都在", "测试 · test" in txt and "不确定有没有发出" in txt and "给房东打电话" in txt and "面试复盘" in txt, txt[:120].replace("\n", " "))
        hits = p.evaluate(HIT, "#cards .card button")
        check("这几张卡的按钮都点得到", len(hits) == 4 and all(hits), str(hits))
        p.screenshot(path=f"{OUT}/wp1-{tag}-cards.png")
        p.locator("#cards .mailunknown", has_text="测试 · test").locator("button", has_text="再查一次").click(); p.wait_for_timeout(400)
        check("再查一次 → 还没找到：卡片留着，说明换了", p.locator("#cards [data-unknown=a_1]").count() == 1 and "还是没找到" in p.inner_text("#cards [data-unknown=a_1]"))
        p.locator("#cards [data-unknown=a_1] button", has_text="我看过了").click(); p.wait_for_timeout(400)
        check("我看过了，没发出 → 卡片收起，提示可以重新发", p.locator("#cards [data-unknown=a_1]").count() == 0 and "可以重新发" in p.inner_text("#hint"), p.inner_text("#hint"))
        p.locator("#cards [data-calopen=ev1] button").click(); p.wait_for_timeout(300)
        p.locator("#cards [data-expopen='notion:doc:d1'] button").click(); p.wait_for_timeout(300)
        check("已查看 / 我看过了 → 发出请求、卡片收起", posts == ["recheck", "resolve", "cal-checked", "exp-checked"] and p.locator("#cards .card").count() == 0, str(posts))

        # F17: two executions in one turn → two undo rows; each acknowledged once it's on screen; a re-delivered one isn't doubled
        p.evaluate("r => { window.__as.apply(r); }", {"reply": "记好了两条。", "show": None, "executed": [{"action": "wiki_bookmark", "executionId": "x_a"}, {"action": "wiki_bookmark", "executionId": "x_b"}]})
        p.wait_for_timeout(600)
        rows = p.locator("#undoBar .undorow").count()
        check("同一轮两个操作 → 撤销列表里两行", rows == 2, str(rows))
        check("每行放上屏幕后才确认收到（ack）", sorted(set(acks)) == ["x_a", "x_b"], str(acks))
        p.evaluate("r => { window.__as.apply(r); }", {"reply": "嗯。", "show": None, "executed": [{"action": "wiki_bookmark", "executionId": "x_a"}]}); p.wait_for_timeout(300)
        check("同一个撤销不会出现两次", p.locator("#undoBar .undorow").count() == 2)
        hits = p.evaluate(HIT, "#undoBar button")
        check("撤销按钮都点得到", len(hits) == 2 and all(hits), str(hits))
        p.screenshot(path=f"{OUT}/wp1-{tag}-undo.png")

        give["again"] = True  # the server still holds an un-acknowledged handle from the timed-out turn
        # 1.6: a turn that ran out of time — said plainly, and what it did comes back from the server (undo x_again)
        p.evaluate("r => { window.__as.apply(r); }", {"reply": "这一轮太久了，没做完——已经做的在下面。", "show": None, "timeout": True}); p.wait_for_timeout(900)
        check("超时那一轮：说「这一轮太久了」，取回已经做的（撤销 x_again）", "x_again" in acks and p.locator("#undoBar .undorow").count() == 3, str(acks))
        p.context.close()

    # a broken consent file: 项目授权 says so and offers no switch (nothing that would then refuse)
    print("\n[项目授权 · 授权文件坏了]")
    p = b.new_context(viewport={"width": 1280, "height": 720}).new_page()
    def sources(route):
        r = route.fetch(); j = r.json(); j["consentBroken"] = "项目授权的记录文件读不了（文件没动）——现在当作都没关联；修好之前这里改不了"
        route.fulfill(response=r, body=json.dumps(j))
    p.route("**/api/sources", sources)
    p.goto(U + "/connections#projects"); p.wait_for_selector("#projects [role=alert]", timeout=10000)
    check("项目授权里说授权文件读不了，没有开关和「保存」", "读不了" in p.inner_text("#projects") and p.locator("#projects input, #projects button").count() == 0)
    p.screenshot(path=f"{OUT}/wp1-consent-broken.png")
    b.close()

print(f"\npage errors: {errs[:5]}")
print(f"\n{'ALL PASS' if not fails and not errs else 'FAIL'} — {len(fails)} failed: {fails}")
sys.exit(1 if fails or errs else 0)
