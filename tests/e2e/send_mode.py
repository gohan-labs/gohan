"""Silent check of PLAN_VOICE_SEND step 1 on the assistant (isolated server on :4399; an empty temporary SP_DATA_DIR is enough):
manual send is the default — a long pause never sends; 发送 / ⌘↩ do; the mode toggle persists."""
import os
import sys, time
sys.path.insert(0, os.path.dirname(__file__))
import sim_audio as sc
from playwright.sync_api import sync_playwright
U = "http://localhost:4399"; fails = []
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)
with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
    for vw, vh, tag in [(1440, 900, "desktop"), (390, 844, "phone")]:
        # bypass_csp: Playwright evaluates its wait_for_function predicates as strings, which our app-wide CSP
        # (rightly) blocks; the CSP itself is checked by run_scenarios S7 and tests/guard.test.ts
        p = b.new_context(viewport={"width": vw, "height": vh}, bypass_csp=True).new_page(); p.add_init_script(sc.INIT_JS)
        p.add_init_script("localStorage.removeItem('sp_send_mode'); localStorage.removeItem('sp_conversation');")
        sent = []
        p.route("**/api/stt*", lambda r: (sent.append(1), r.fulfill(status=200, content_type="application/json", body='{"raw_transcript":""}')))  # empty → listens again; no model call
        p.goto(U + "/?debug"); time.sleep(1); p.click("#startBtn")
        p.wait_for_function("document.body.dataset.state==='listening'", timeout=30000)
        print(f"\n[{tag}]")
        check("默认手动：按钮说清楚用途", p.text_content("#doneBtn").strip() == "说完了，发送")
        check("没有常驻提示（作者：不需要）", (p.text_content("#hint") or "").strip() == "")
        check("模式按钮显示「手动」", "手动" in p.text_content("#modeBtn"))
        p.wait_for_timeout(8000)
        check("安静 8 秒仍在听、没有发送", p.evaluate("document.body.dataset.state") == "listening" and not sent)
        ov = p.evaluate("(() => { const a = document.getElementById('hint').getBoundingClientRect(), c = document.getElementById('controls').getBoundingClientRect(); return a.bottom <= c.top + 1 && document.documentElement.scrollWidth <= innerWidth; })()")
        check("提示不压到按钮、不横向溢出", ov)
        p.screenshot(path=f"{sys.argv[1]}/send-{tag}.png")
        p.keyboard.press("Meta+Enter"); p.wait_for_timeout(2500)  # (time.sleep would block the route handler)
        # the fake mic is silent, so the app answers "没听到声音" and listens again — either way ⌘↩ ended the turn
        check("⌘↩ 结束了这段话", bool(sent) or "没听到声音" in (p.text_content("#hint") or ""))
        p.click("#modeBtn") if p.is_visible("#modeBtn") else None
        check("切到自动并记住", p.evaluate("localStorage.getItem('sp_send_mode')") == "auto")
        p.click("#modeBtn")  # back to manual
        # long silence (shortened via ?debug): nudge → soft spoken check-in → closing line + mic off
        p.wait_for_function("document.body.dataset.state==='listening'", timeout=15000)
        played = []
        p.on("request", lambda r: "/voice-lines/" in r.url and r.url.endswith(".mp3") and played.append(r.url.rsplit("/", 1)[-1]))
        p.evaluate("window.__as.silence(1500, 3500, 6000)")
        try:
            p.wait_for_function("(document.getElementById('hint').textContent || '').includes('还在想吗')", timeout=15000); ok = True
        except Exception: ok = False
        check("安静一会：屏幕上轻声提醒「还在想吗」", ok)
        p.wait_for_timeout(3000)
        check("再久一点：轻声问一句（播放了 check-in 语音）", any(x.startswith("checkin") for x in played), ",".join(played))
        p.wait_for_function("document.body.dataset.state==='idle'", timeout=15000)
        p.wait_for_timeout(800)
        check("约 2 分钟：说一句收尾的话，然后关麦克风", any(x.startswith("close") for x in played) and p.text_content("#startBtn").strip() == "继续说", ",".join(played))
        check("不会替你发送", p.evaluate("document.body.dataset.state") == "idle")
        p.screenshot(path=f"{sys.argv[1]}/send-{tag}-stopped.png")
        p.click("#startBtn")
        p.wait_for_function("document.body.dataset.state==='listening'", timeout=15000)
        check("点「继续说」重新开始听", True)
        p.context.close()
    b.close()
print("\nALL GREEN" if not fails else f"\n{len(fails)} FAILED: {fails}"); sys.exit(1 if fails else 0)
