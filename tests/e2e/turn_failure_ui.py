"""PLAN_RELIABILITY P1 — silent browser check: a turn that FAILS (500) or is STOPPED (Esc) still shows the cards and
the undo button it already produced (fetched from /api/actions/pending), keeps the session the server issued, and shows
the error line. The turn / pending / interrupt endpoints are answered by the test (no model, no real data).
  python3 tests/e2e/turn_failure_ui.py <out-dir>      (isolated server on :4399; an empty temporary SP_DATA_DIR is enough)"""
import os
import sys, json
sys.path.insert(0, os.path.dirname(__file__))
import sim_audio as sc
from playwright.sync_api import sync_playwright
U = "http://localhost:4399"; fails = []; OUT = sys.argv[1]
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)
CARD = {"id": "c1", "hash": "h1", "action": "about_remember", "tier": "R1", "tainted": False, "expiresAt": 0,
        "preview": {"title": "记住关于你的一条", "fields": [{"label": "类型", "value": "偏好"}, {"label": "内容", "value": "早上练口语"}]}}
with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
    for vw, vh, tag in [(1440, 900, "desktop"), (1280, 720, "laptop"), (390, 844, "phone")]:
        print(f"\n[{tag}]")
        p = b.new_context(viewport={"width": vw, "height": vh}).new_page(); p.add_init_script(sc.INIT_JS)
        seen = {"pending_session": [], "interrupt": 0}
        mode = {"turn": "fail", "undo": "x9"}
        held = []
        def turn(route):
            if mode["turn"] == "fail":
                route.fulfill(status=500, content_type="application/json", body=json.dumps({"error": "模型暂时不可用（529）", "sessionId": "s_issued"}))
            else:
                held.append(route)  # never answered: the author presses Esc
        def actions(route):
            kind = route.request.url.split("/api/actions/")[1].split("?")[0]
            if kind == "pending":
                seen["pending_session"].append(route.request.url.split("session=")[-1])
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"pending": [CARD], "held": [], "undoable": [{"action": "wiki_bookmark", "executionId": mode["undo"]}]}))
            else:
                if kind == "interrupt": seen["interrupt"] += 1
                route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True}))
        p.route("**/api/assistant/turn", turn)
        p.route("**/api/actions/*", actions)
        p.goto(U + "/?debug"); p.wait_for_timeout(800)

        # 1) the turn fails with a 500
        p.evaluate("() => window.__as.ask('记住我喜欢早上练口语')")
        p.wait_for_selector("#cards .card", timeout=5000); p.wait_for_timeout(300)
        check("失败的一轮：卡片仍然出现（不用刷新）", p.locator("#cards .card[data-id=c1]").count() == 1)
        check("失败的一轮：「撤销」按钮出现", p.is_visible("#undoBar"))
        hint = p.inner_text("#hint")
        check("显示错误说明", "529" in hint and "再试一次" in hint, hint)
        check("保留服务器发的会话（拉取用的是它）", "s_issued" in seen["pending_session"], ",".join(seen["pending_session"]))
        check("不横向溢出", p.evaluate("document.documentElement.scrollWidth <= innerWidth"))
        p.screenshot(path=f"{OUT}/failed-{tag}.png")

        # 2) Esc while the turn is still thinking
        p.evaluate("() => { document.querySelectorAll('#cards .card').forEach((c) => c.remove()); document.getElementById('undoBar').hidden = true; }")
        mode.update(turn="hang", undo="x10"); seen["pending_session"].clear()  # a new execution: the page shows each id once
        p.evaluate("() => { window.__as.ask('再记一条'); }")
        p.wait_for_function("() => window.__as.state() === 'thinking'", timeout=5000)
        p.keyboard.press("Escape"); p.wait_for_timeout(1200)
        check("Esc：发出打断", seen["interrupt"] >= 1)
        check("Esc 之后：卡片和「撤销」拉回来了", p.locator("#cards .card[data-id=c1]").count() == 1 and p.is_visible("#undoBar"))
        p.screenshot(path=f"{OUT}/stopped-{tag}.png")
        for r in held:
            try: r.abort()
            except Exception: pass
        p.context.close()
    b.close()
print("\n" + ("ALL PASS" if not fails else f"FAIL: {fails}"))
sys.exit(1 if fails else 0)
