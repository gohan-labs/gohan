"""Silent browser check of the M5-P0 cards, Stop and Esc on the assistant (isolated server on :4399; an empty temporary SP_DATA_DIR is enough).
The server side (ids, hashes, sessions, CAS, log) is unit-tested in tests/actions.test.ts; here the
confirm/reject/undo/stop endpoints are observed (and answered) by the test so no model is needed."""
import os
import sys, time, json
sys.path.insert(0, os.path.dirname(__file__))
import sim_audio as sc
from playwright.sync_api import sync_playwright
U = "http://localhost:4399"; fails = []; OUT = sys.argv[1]
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)
CARD = {"id": "a1", "hash": "h1", "action": "about_remember", "tier": "R1", "tainted": False, "expiresAt": 0,
        "preview": {"title": "记住关于你的一条", "fields": [{"label": "类型", "value": "偏好"}, {"label": "内容", "value": "<img src=x onerror=alert(1)>喜欢早上练口语"}]}}
R2 = {"id": "a2", "hash": "h2", "action": "send_x", "tier": "R2", "tainted": True, "expiresAt": 0,
      "preview": {"title": "发送", "fields": [{"label": "收件人", "value": "grace@example.com"}], "body": "正文\n第二行"}}
with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
    for vw, vh, tag in [(1440, 900, "desktop"), (390, 844, "phone")]:
        print(f"\n[{tag}]")
        p = b.new_context(viewport={"width": vw, "height": vh}).new_page(); p.add_init_script(sc.INIT_JS)
        posts = []
        def handle(route):
            body = json.loads(route.request.post_data or "{}"); kind = route.request.url.rsplit("/", 1)[-1]; posts.append((kind, body))
            route.fulfill(status=200, content_type="application/json", body=json.dumps({"ok": True, "executionId": "x1"} if kind == "confirm" else {"ok": True}))
        p.route("**/api/actions/*", handle)
        p.goto(U + "/?debug"); p.wait_for_timeout(800)
        p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [CARD, R2]})
        p.wait_for_selector("#cards .card", timeout=5000)
        cards = p.locator("#cards .card")
        check("两张确认卡，后来的排在下面", cards.count() == 2 and cards.nth(1).get_attribute("data-id") == "a2")
        check("卡片内容按纯文本显示（不执行里面的 HTML）", p.locator("#cards img").count() == 0 and "<img" in cards.nth(0).inner_text())
        check("R2 卡写明「对外 · 不可撤销」、显示正文和外部内容提醒", "对外" in cards.nth(1).inner_text() and "第二行" in cards.nth(1).inner_text() and "外部内容" in cards.nth(1).inner_text())
        check("可撤销的卡有「以后这类不用问」，对外的没有", cards.nth(0).locator("input[type=checkbox]").count() == 1 and cards.nth(1).locator("input[type=checkbox]").count() == 0)
        check("刚出现的卡 0.7 秒内按钮不可点", cards.nth(0).locator("button.amber").is_disabled())
        p.screenshot(path=f"{OUT}/cards-{tag}.png")
        ov = p.evaluate("document.documentElement.scrollWidth <= innerWidth")
        check("不横向溢出", ov)
        p.wait_for_timeout(800)
        cards.nth(0).locator("button.amber").click(); p.wait_for_timeout(500)
        conf = [x for x in posts if x[0] == "confirm"]
        check("点「确认」只发 id + hash（不发内容）", conf and set(conf[0][1].keys()) <= {"sessionId", "id", "hash", "alwaysAllow"} and conf[0][1]["id"] == "a1")
        check("确认后出现「撤销」", p.is_visible("#undoBar"))
        p.click("#undoBtn"); p.wait_for_timeout(300)
        check("点「撤销」发出撤销请求", any(x[0] == "undo" and x[1].get("executionId") == "x1" for x in posts))
        p.locator("#cards .card .btn.ghost").first.click(); p.wait_for_timeout(300)
        check("点「取消」发出拒绝、卡片消失", any(x[0] == "reject" and x[1]["id"] == "a2" for x in posts) and p.locator("#cards .card").count() == 0)
        # a calendar invite (PLAN_CALENDAR §2.1): the R2 button says what it does
        p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [dict(R2, id="a4", hash="h4", action="calendar_create", tainted=False)]})
        p.wait_for_selector("#cards .card", timeout=5000)
        check("日历邀请卡的按钮是「发送邀请」", p.locator("#cards .card button.amber").inner_text().strip() == "发送邀请")
        p.locator("#cards .card .btn.ghost").first.click(); p.wait_for_timeout(300)
        # P-A merge card: red files need the tick before 确认执行; the tick is sent as choice "ack"
        mg = dict(R2, id="a5", hash="h5", action="agent_merge", tainted=False, preview={"title": "把 Claude Code 的改动合并进项目", "fields": [{"label": "改动", "value": "⚠ CLAUDE.md  +1 −0（配置文件）"}], "body": "diff --git a/CLAUDE.md", "warning": "有 1 个标红的文件", "ack": "我看过标红的文件，也要合并它们"})
        posts.clear()
        p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [mg]})
        p.wait_for_selector("#cards .card", timeout=5000); p.wait_for_timeout(900)
        btn = p.locator("#cards .card button.amber")
        check("合并卡：没勾「我看过标红的文件」时不能确认", btn.is_disabled())
        p.screenshot(path=f"{OUT}/merge-{tag}.png")
        p.locator("#cards .card .ackbox input").check(); p.wait_for_timeout(100)
        check("合并卡：勾上之后能确认", not btn.is_disabled())
        btn.click(); p.wait_for_timeout(400)
        check("合并卡：确认时带上 choice=ack", any(x[0] == "confirm" and x[1].get("choice") == "ack" and x[1]["id"] == "a5" for x in posts))
        # docs/gohan/69a §1.4: a Claude Code run billed to an API account — the cost on the card, the tick before 「开始」
        bill = dict(R2, id="a6", hash="h6", action="agent_ask_confirm", tainted=False, preview={"title": "让 Claude Code 查一下（只读）", "fields": [{"label": "项目", "value": "示例求职"}, {"label": "费用", "value": "这次不用你的 Claude 订阅，而是按 API 用量计费，钱从你的 API 账户里扣。原因：你启动 Gohan 的环境里设置了 ANTHROPIC_API_KEY。"}], "warning": "按用量收费，Gohan 看不到余额，也算不出这次要花多少。不想付这笔钱就点「取消」，然后把 Claude Code 改回用订阅登录。", "ack": "我知道这次按 API 计费"})
        posts.clear()
        p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [bill]})
        p.wait_for_selector("#cards .card", timeout=5000); p.wait_for_timeout(900)
        btn = p.locator("#cards .card button.amber"); txt = p.locator("#cards .card").inner_text()
        check("计费卡：写明按 API 用量计费、原因和余额提醒", "按 API 用量计费" in txt and "ANTHROPIC_API_KEY" in txt and "看不到余额" in txt, txt)
        check("计费卡：没勾「我知道这次按 API 计费」时不能确认", btn.is_disabled() and "我知道这次按 API 计费" in txt)
        p.screenshot(path=f"{OUT}/billing-{tag}.png")
        p.locator("#cards .card .ackbox input").check(); p.wait_for_timeout(100)
        check("计费卡：勾上之后能确认", not btn.is_disabled())
        btn.click(); p.wait_for_timeout(400)
        check("计费卡：确认时带上 choice=ack", any(x[0] == "confirm" and x[1].get("choice") == "ack" and x[1]["id"] == "a6" for x in posts))
        # ⌘. stops everything
        p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [dict(CARD, id="a3", hash="h3")]})
        p.wait_for_selector("#cards .card", timeout=5000)
        p.keyboard.press("Meta+Period"); p.wait_for_timeout(500)
        check("⌘. 全部停止：请求发出、卡片作废、显示「继续说」", any(x[0] == "stop" for x in posts) and p.locator("#cards .card").count() == 0 and p.text_content("#startBtn").strip() == "继续说")
        p.context.close()
    b.close()
print("\nALL GREEN" if not fails else f"\n{len(fails)} FAILED: {fails}"); sys.exit(1 if fails else 0)
