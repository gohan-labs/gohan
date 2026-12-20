"""PLAN_IMPROVE §11 0.6 — silent browser check of the WP0 design fixes against an isolated server on :4399.
No model, no real Google: turns / clicks / relink are answered by the test (page.route).
  SP_DATA_DIR=<an empty temporary dir> PORT=4399 npx tsx src/server/index.ts &
  python3 tests/e2e/wp0_ui.py <out-dir>
Checks at 1440×900, 1280×720, 390×844 and 390×500 (phone with the keyboard open):
  (a) the text field from the first load; typing before 开始对话 → 「点开始对话就能说话」, not 「没有麦克风」; mic denied → 没有麦克风
  (b) errors: plain cause + one action (「日历还没连上 · 去连接」 → the stubbed reconnect flow), details folded
  (c) cards: every card button clickable (elementFromPoint), multiple long cards, a held send's 撤回, the undo toast,
      the panel's last line scrollable into view, 停止 / the text field reachable, permit + cards never overlap
  (d) the 烂笔头 home: one 「home」 view count; no 「这周的 5 件事」 form or save even if /api/wiki carries it (61 step 0)
"""
import sys, os, time, json
sys.path.insert(0, os.path.dirname(__file__))
import sim_audio as sc
from wp1c_voice_chain_silence import SILENT  # 24 §2: Web Audio through zero gain too (added when 61 step 0 re-ran this file)
from playwright.sync_api import sync_playwright
U = "http://localhost:4399"; OUT = sys.argv[1]; os.makedirs(OUT, exist_ok=True); fails = []; errs = []
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)

LONG_BODY = "\n".join(f"第 {i} 行：周四下午三点可以面试，地点在你们的伦敦办公室，我会提前十分钟到。" for i in range(1, 16))
def card(i, action="about_remember", tier="R1", body=None, title=None):
    return {"id": f"c{i}", "hash": f"h{i}", "action": action, "tier": tier, "tainted": False, "expiresAt": 0,
            "preview": {"title": title or f"卡片 {i}", "fields": [{"label": "内容", "value": f"第 {i} 张卡片的内容，" * 6}], **({"body": body} if body else {})}}
SEND = card(9, "mail_send", "R2", LONG_BODY, "发送这封邮件")
PAGE = {"kind": "wiki", "page": {"slug": "p", "title": "一页很长的维基", "type": "topic", "summary": "很长的摘要。" * 30, "updated_at": "2026-11-03",
        "timeline": [{"id": f"e{i}", "date": "2026-11-0" + str(1 + i % 3), "text": f"第 {i} 条记录。" * 12, "sources": []} for i in range(6)]}}

# is the element's centre really that element (nothing covers it)?
HIT = """(sel) => { const out = []; for (const b of document.querySelectorAll(sel)) { if (b.offsetParent === null) continue; b.scrollIntoView({block: 'nearest'});
  const r = b.getBoundingClientRect(); const x = r.left + r.width / 2, y = r.top + r.height / 2; const h = document.elementFromPoint(x, y);
  out.push({ text: b.textContent.trim().slice(0, 8), ok: !!h && (h === b || b.contains(h)), inView: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth, hit: h ? (h.id || h.className || h.tagName) : null }); } return out; }"""
def until(p, js, t=10):
    end = time.time() + t
    while time.time() < end:
        if p.evaluate(js): return True
        time.sleep(0.15)
    return False
RECT = "(id) => { const r = document.getElementById(id).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, h: r.height }; }"

with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"])
    for vw, vh, tag in [(1440, 900, "desktop"), (1280, 720, "laptop"), (390, 844, "phone"), (390, 500, "phone-kbd")]:
        print(f"\n[{tag} {vw}×{vh}]")
        ctx = b.new_context(viewport={"width": vw, "height": vh}); p = ctx.new_page(); p.add_init_script(SILENT); p.add_init_script(sc.INIT_JS)
        p.add_init_script("window.speechSynthesis && (window.speechSynthesis.speak = () => {}, window.speechSynthesis.cancel = () => {});")
        p.on("pageerror", lambda e: errs.append(f"{tag}: {e}"))
        p.route("**/api/tts", lambda r: r.fulfill(status=500, body="{}"))
        p.route("**/api/assistant/turn", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "好。", "show": None, "sessionId": "s1"})))
        confirm_reply = {"v": {"ok": True, "executionId": "x1"}, "status": 200}
        def actions(route):
            kind = route.request.url.split("?")[0].rsplit("/", 1)[-1]
            if kind == "confirm": route.fulfill(status=confirm_reply["status"], content_type="application/json", body=json.dumps(confirm_reply["v"]))
            elif kind == "pending": route.fulfill(status=200, content_type="application/json", body=json.dumps({"pending": [], "held": []}))
            else: route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True}))
        p.route("**/api/actions/*", actions)
        p.goto(U + "/?debug"); p.wait_for_timeout(900)

        # (a) the text field from the first load
        check("(a) 第一次打开就有输入框", p.is_visible("#typeInput"))
        p.fill("#typeInput", "你好"); p.press("#typeInput", "Enter")
        until(p, "document.body.dataset.state === 'idle' && (document.getElementById('cText').textContent || '').includes('开始对话')", 12)
        ct = (p.text_content("#cText") or "") + " | state=" + str(p.evaluate("document.body.dataset.state"))
        check("(a) 没点开始对话就打字：说「点开始对话就能说话」，不说「没有麦克风」", "开始对话" in ct and "没有麦克风" not in ct, ct[:40])

        # (c) docked page + three long cards (one a send card with a long body)
        p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": PAGE, "pending": [card(1), card(2), SEND]})
        # docs/gohan/52: the page is a card first (no panel on its own); 打开详情 docks it — then the same layout checks
        until(p, "!!document.querySelector('#tcardSlot .tc-act')", 10); p.wait_for_timeout(400)
        check("(c) 52：维基结果出卡片，不自动打开面板", p.evaluate("document.body.dataset.docked") == "0")
        p.evaluate("document.querySelector('#tcardSlot .tc-act').click()")  # (the three long cards may cover it here; the author can also say 「打开详情」)
        until(p, "document.body.dataset.docked === '1'"); p.wait_for_timeout(1600)  # arrival + 700 ms arming
        p.screenshot(path=f"{OUT}/wp0-{tag}-cards.png")
        hits = p.evaluate(HIT, "#cards .card .acts button")
        check("(c) 每张卡片的按钮都点得到（elementFromPoint）", len(hits) >= 6 and all(h["ok"] and h["inView"] for h in hits), str([h for h in hits if not (h["ok"] and h["inView"])][:3]) or f"{len(hits)} 个按钮")
        c, pn, ctl = p.evaluate(RECT, "cards"), p.evaluate(RECT, "panel"), p.evaluate(RECT, "controls")
        if vw > 600:
            check("(c) 有内容时卡片在内容面板底部（不盖住面板外面）", c["left"] >= pn["left"] and c["right"] <= pn["right"] and c["bottom"] <= pn["bottom"] + 1 and c["h"] <= pn["h"] * 0.6, f"cards {c} panel {pn}")
            last = p.evaluate("""() => { const pnl = document.getElementById('panel'); pnl.scrollTop = pnl.scrollHeight; const items = pnl.querySelectorAll('.tl-grid .e'); const e = items[items.length - 1];
              const r = e.getBoundingClientRect(); const h = document.elementFromPoint(r.left + 20, r.bottom - 6); return { ok: !!h && (h === e || e.contains(h)), hit: h && (h.id || h.className) }; }""")
            check("(c) 面板最后一行能滚到卡片上方看见", last["ok"], str(last))
        else:
            hdr = p.evaluate("Math.round(document.querySelector('header').getBoundingClientRect().bottom)")
            check("(c) 手机：卡片是控件上方的一层（不压控件、不压顶栏）", c["bottom"] <= ctl["top"] + 1 and c["top"] >= hdr, f"cards {c} controls {ctl['top']} header {hdr}")
        p.evaluate("document.getElementById('stopBtn').hidden = false")
        reach = p.evaluate(HIT, "#stopBtn, #typeInput")
        check("(c) 停止、输入框仍然点得到", len(reach) == 2 and all(h["ok"] for h in reach), str(reach))
        p.evaluate("document.getElementById('stopBtn').hidden = true")

        # the undo toast after a click
        confirm_reply.update(v={"ok": True, "executionId": "x1"}, status=200)
        p.locator("#cards .card").first.locator(".acts button").first.click(); p.wait_for_timeout(500)
        u = p.evaluate(HIT, "#undoBtn")
        check("(c) 点确认后「撤销」点得到", len(u) == 1 and u[0]["ok"], str(u))
        # a held send: its 撤回 is the first thing in the stack and clickable
        confirm_reply.update(v={"ok": True, "held": {"id": "c9", "holdUntil": int(time.time() * 1000) + 9000}}, status=200)
        p.locator("#cards .card[data-id=c9] .acts button").first.click(); p.wait_for_timeout(600)
        p.screenshot(path=f"{OUT}/wp0-{tag}-held.png")
        hb = p.evaluate(HIT, "#cards .holdcard button")
        check("(c) 等待发出时「撤回」点得到", len(hb) == 1 and hb[0]["ok"] and hb[0]["inView"], str(hb))
        p.locator("#cards .holdcard button").first.click(); p.wait_for_timeout(300)

        # (b) a click that failed because Google isn't linked → one plain line + 去连接, details folded
        confirm_reply.update(v={"error": "日历还没连上", "action": "去连接", "relink": "calendar", "detail": "no Google grant with the calendar scope"}, status=409)
        p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [card(5, "calendar_create")]}); p.wait_for_timeout(900)
        p.locator("#cards .card[data-id=c5] .acts button").first.click(); p.wait_for_timeout(500)
        h = p.evaluate("() => ({ text: document.getElementById('hint').innerText, btn: [...document.querySelectorAll('#hint button')].map(b => b.textContent), open: !!document.querySelector('#hint details[open]'), detail: !!document.querySelector('#hint details') })")
        check("(b) 「日历还没连上 · 去连接」，详情折叠", "日历还没连上" in h["text"] and h["btn"] == ["去连接"] and h["detail"] and not h["open"] and "no Google grant" not in h["text"], str(h))
        p.route("**/api/google/relink", lambda r: r.fulfill(status=200, content_type="application/json", body='{"ok":true}'))  # never a real OAuth flow
        p.route("**/api/google/status", lambda r: r.fulfill(status=200, content_type="application/json", body='{"linked":true,"linking":false,"ageDays":0,"items":["calendar"]}'))  # calendar is held: relink renews it (21 §18.3)
        hb = p.evaluate(HIT, "#hint button")
        check("(b) 「去连接」点得到", len(hb) == 1 and hb[0]["ok"], str(hb))
        p.click("#hint button"); p.wait_for_timeout(2600)
        check("(b) 去连接走现有的重新连接流程（已 stub）", "已重新连接" in (p.inner_text("#hint") or ""), p.inner_text("#hint"))
        # the relink show from a turn
        p.evaluate("r => window.__as.apply(r)", {"reply": "日历还没连上。", "show": {"kind": "relink", "service": "mail"}}); p.wait_for_timeout(300)
        # 52: the relink result is a card with 去重新连接 (the same flow), not the hint line
        check("(b) 回合里的 relink → 卡片「Gmail 还没连上 · 去重新连接」", "Gmail 还没连上" in p.inner_text("#tcardSlot") and p.locator("#tcardSlot button:has-text('去重新连接')").count() == 1, p.inner_text("#tcardSlot"))
        # a failed turn: plain cause + 再试一次, details folded
        p.unroute("**/api/assistant/turn")
        p.route("**/api/assistant/turn", lambda r: r.fulfill(status=500, content_type="application/json", body=json.dumps({"error": "模型这会儿太忙（529），这句没处理完——过一会儿再说一次就行", "detail": "HTTP 529 · overloaded_error", "sessionId": "s1"})))
        p.fill("#typeInput", "再来"); p.press("#typeInput", "Enter"); p.wait_for_timeout(800)
        h = p.evaluate("() => ({ text: document.getElementById('hint').innerText, btn: [...document.querySelectorAll('#hint button')].map(b => b.textContent), open: !!document.querySelector('#hint details[open]') })")
        check("(b) 回合失败：一句原因 + 「再试一次」，代码在折叠的详情里", "太忙" in h["text"] and h["btn"] == ["再试一次"] and not h["open"] and "overloaded_error" not in h["text"].split("详情")[0], str(h))
        p.screenshot(path=f"{OUT}/wp0-{tag}-error.png")

        # one stacking rule: undocked, permit + cards + hint never overlap and stay above the controls
        p.evaluate("() => { document.querySelectorAll('#cards .card').forEach(c => c.remove()); }")
        p.keyboard.press("Escape"); p.wait_for_timeout(600)
        p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": {"kind": "none"}, "pending": [card(7)], "permission": {"id": "pp", "hash": "hh", "sourceId": "proj:/x", "label": "trip-plan-toolkit", "path": "/Users/x/trip-plan-toolkit", "day": "2026-11-03"}})
        p.wait_for_timeout(1200)
        st = p.evaluate("() => ['cards','permit','hint','controls'].map(id => { const r = document.getElementById(id).getBoundingClientRect(); return { id, top: Math.round(r.top), bottom: Math.round(r.bottom), h: Math.round(r.height) }; })")
        cs, pm, ht, cl = st
        no_overlap = cs["bottom"] <= pm["top"] + 1 and pm["bottom"] <= cl["top"] + 1 and (ht["h"] == 0 or (pm["bottom"] <= ht["top"] + 1 and ht["bottom"] <= cl["top"] + 1))
        check("(c) 授权卡、卡片、提示叠放不重叠，都在控件上方", no_overlap, str(st))
        hits = p.evaluate(HIT, "#cards .card .acts button, #permit button")
        check("(c) 叠放时所有按钮都点得到", all(x["ok"] for x in hits) and len(hits) >= 5, str([x for x in hits if not x["ok"]]))
        p.screenshot(path=f"{OUT}/wp0-{tag}-stack.png")
        ctx.close()

    # 0.7: the wiki — opens counted by kind only. 61 step 0: the weekly check 「这周的 5 件事」 is gone from the home — even
    # when /api/wiki is routed to carry the old weekCheck fields, the page draws no form and sends no save; the save route is 404
    for vw, vh, tag in [(1280, 720, "laptop"), (390, 844, "phone")]:
        print(f"\n[wiki {tag}]")
        ctx = b.new_context(viewport={"width": vw, "height": vh}); p = ctx.new_page()
        p.on("pageerror", lambda e: errs.append(f"wiki {tag}: {e}"))
        views, saves = [], []
        p.route("**/api/wiki/view", lambda r: (views.append(json.loads(r.request.post_data or "{}")), r.fulfill(status=200, content_type="application/json", body='{"ok":true}')))
        # the old save was POST /api/wiki/week (6e5db34); since ink step 7 B1 (12b9ad8) the home GETs the same URL to read the
        # week, so only a write (any non-GET/HEAD method) counts as a save
        p.on("request", lambda r: "/api/wiki/week" in r.url and r.method not in ("GET", "HEAD") and saves.append(f"{r.method} {r.url}"))
        def wiki_home(route):
            r = route.fetch(); j = r.json()
            j["weekCheck"] = {"week": "2026-11-02", "answered": False, "items": [], "summary": ""}
            j["weekOrigins"] = [{"id": k, "zh": z} for k, z in [("jarvis", "Jarvis"), ("claude_code", "Claude Code / 终端"), ("browser", "浏览器"), ("phone", "手机"), ("other", "别处")]]
            route.fulfill(response=r, body=json.dumps(j))
        p.route("**/api/wiki", wiki_home)
        p.goto(U + "/wiki"); p.wait_for_timeout(1500)
        check("(0.7) 打开维基首页：只记一次「home」，不带页面名", views[:1] == [{"kind": "home"}], str(views))
        check("(61) 「这周的 5 件事」不再出现：没有表单、没有这几个字", p.locator(".weekcheck, [data-wtext], [data-worigin], #weekSave").count() == 0 and "这周的 5 件事" not in (p.inner_text(".inkpage") or ""))
        check("(61) 没有发出保存", not saves, str(saves))
        check("(61) 保存接口已去掉（404）", p.request.post(U + "/api/wiki/week", data={"week": "2026-11-02", "items": []}).status == 404)
        check("(0.7) 维基页不横向溢出", not p.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
        p.screenshot(path=f"{OUT}/wp0-wiki-{tag}.png", full_page=True)
        ctx.close()

    # mic permission denied → 没有麦克风, the text field still there
    print("\n[mic denied 1280×720]")
    ctx = b.new_context(viewport={"width": 1280, "height": 720}); p = ctx.new_page()
    p.add_init_script(SILENT + sc.SILENCE_JS)
    p.add_init_script("navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('denied', 'NotAllowedError'); }; window.speechSynthesis && (window.speechSynthesis.speak = (u) => { setTimeout(() => u.onend && u.onend(), 10); }, window.speechSynthesis.cancel = () => {});")
    p.route("**/api/tts", lambda r: r.fulfill(status=500, body="{}"))
    p.goto(U + "/?debug"); p.wait_for_timeout(800)
    p.click("#startBtn"); p.wait_for_timeout(6000)
    ct = p.text_content("#cText") or ""
    check("麦克风被拒：说「没有麦克风」，输入框还在", "没有麦克风" in ct and p.is_visible("#typeInput"), ct[:40])
    p.screenshot(path=f"{OUT}/wp0-micdenied.png")
    ctx.close(); b.close()

print(f"\npage errors: {errs[:5]}")
print(f"\n{'ALL PASS' if not fails and not errs else 'FAIL'} — {len(fails)} failed: {fails}")
sys.exit(1 if fails or errs else 0)
