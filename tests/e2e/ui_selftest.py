"""Silent browser self-test (see STATUS.md handoff). Run against an isolated server on :4399 whose data holds a practice
project — the invented one from tests/e2e/fixture_practice.ts (no real data; the 练习 step needs a project with a topic):
  npx tsx tests/e2e/fixture_practice.ts /tmp/sim        # → /tmp/sim/repo (plain folder) and /tmp/sim/data
  HOME=<temp> SP_DATA_DIR=/tmp/sim/data REPO_PATH=/tmp/sim/repo SP_FAKE_PROVIDERS=1 SP_AGENTS=0 SP_GOOGLE=0 SP_MAIL=0 \
    ANTHROPIC_API_KEY=sk-fake ANTHROPIC_BASE_URL=http://127.0.0.1:9 PORT=4399 npx tsx src/server/index.ts &
  python3 tests/e2e/ui_selftest.py /tmp/sim-out
(The session engine is built with a model client even though starting from the cached plan calls no model; the fake key
and the unreachable base URL keep any stray call local and free.)
Always silent: --mute-audio, speechSynthesis stubbed, the assistant's voice replaced by a silent clip.
"""
import os, subprocess
import sys, time, json
sys.path.insert(0, os.path.dirname(__file__))
import sim_audio as sc
from playwright.sync_api import sync_playwright
S = sys.argv[1]; os.makedirs(S, exist_ok=True)
if not os.path.exists(f"{S}/silence12.wav"):
    subprocess.run(["ffmpeg", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "12", f"{S}/silence12.wav"], check=True)
U = "http://localhost:4399"; errs = []; fails = []
LONG = "你今天在 trip-plan-toolkit 里给虚构的徒步俱乐部做了一个活动报名页，先写了方案文档，然后做了样板页，又和 Codex 一起评审改了三轮。最大的问题是你指出的日期选择器在手机上点不开、封面图太暗，后来封面改成了用文字排出来的三块面板，还修好了表单校验和手机上的溢出问题。最后你验收了样板，使用说明 v1.0 也写好了，同步了一份到 Google Doc。"
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)
def until(p, js, t=60):
    end = time.time() + t
    while time.time() < end:
        if p.evaluate(js): return True
        time.sleep(0.15)
    return False
def open_card(p, r, label=""):
    """docs/gohan/52: a result is a card under the reply and does NOT open the panel; 「打开详情」 opens it (the checks of
    the panel that follow are the same as before). With the details already open, the panel switches to the new result
    (author 12-01 ②). Records the card check, then makes sure the details are open."""
    was_open = p.evaluate("document.body.dataset.docked") == "1"
    p.evaluate("r => { __as.apply(r); }", r)
    if was_open:
        kind = r["show"]["kind"]
        sel = {"sources": "#panel ol.sources", "place": "#panel ol.points", "agenda": "#panel ol.agenda", "mails": "#panel ol.mails", "mail": "#panel .mailbody"}.get(kind, "#panel h2")
        ok = until(p, f"document.body.dataset.docked==='1' && !!document.querySelector('#tcardSlot .tcard') && !!document.querySelector({sel!r})", 10)
        check(f"52 ② {label}：详情开着时，新结果直接换到面板里（卡片也换了）", ok)
        return ok
    shown = until(p, "document.body.dataset.docked==='0' && !!document.querySelector('#tcardSlot .tcard .tc-act')", 10)
    time.sleep(0.6)
    check(f"52 {label}：结果出卡片、不自动打开面板", shown and p.evaluate("document.body.dataset.docked") == "0")
    p.click("#tcardSlot .tcard .tc-act")
    return until(p, "document.body.dataset.docked==='1'", 10)
OVERLAP = """() => { const t = document.getElementById('cText').getBoundingClientRect(); const c = document.getElementById('controls').getBoundingClientRect();
  const cs = document.getElementById('center').getBoundingClientRect();
  return { textBottom: Math.round(Math.min(t.bottom, cs.bottom)), controlsTop: Math.round(c.top), pageOverflowX: document.documentElement.scrollWidth > innerWidth, scrollable: t.scrollHeight > t.clientHeight }; }"""
def assistant_suite(vw, vh, tag):
    print(f"\n[助理 {tag} {vw}×{vh}]")
    p = b.new_context(viewport={"width": vw, "height": vh}).new_page(); p.add_init_script(sc.INIT_JS)
    p.on("pageerror", lambda e: errs.append(str(e))); p.on("console", lambda m: m.type == "error" and errs.append(m.text))
    p.add_init_script("window.speechSynthesis && (window.speechSynthesis.speak = () => {}, window.speechSynthesis.cancel = () => {});")  # silent
    p.route("**/api/tts", lambda route: route.fulfill(status=200, content_type="audio/wav", body=open(f"{S}/silence12.wav","rb").read()))  # 12s of silence = a predictable "speaking" window
    p.goto(U + "/?debug"); time.sleep(1.2)
    check("进入时没有设置弹窗（已取消，21 第 10 步）", p.evaluate("document.getElementById('consent') === null"))
    check("导航：左栏「对话」高亮", p.evaluate("document.querySelector('nav.rail a[aria-current=page]')?.dataset.layer") == "talk")  # 49 §1.1
    hh = p.evaluate("Math.round(document.querySelector('header').getBoundingClientRect().height)")
    check("顶栏只占一行（不挤成竖排）", hh <= 32, f"高 {hh}px")
    p.click("#startBtn"); until(p, "document.body.dataset.state==='listening'", 60)
    p.evaluate("r => { __as.apply(r); }", {"reply": LONG, "show": None})
    until(p, "document.body.dataset.state==='speaking'", 30); time.sleep(3)
    shown3 = len(p.text_content("#cText") or "")
    check("字幕跟着声音：3 秒时只出了一部分（不再先于声音打完）", 0 < shown3 < len(LONG) * 0.6, f"{shown3}/{len(LONG)} 字")
    check("字幕：读屏不会逐字播报（aria-live off）", p.get_attribute("#center", "aria-live") == "off")
    p.evaluate("__as.caption()?.finish()"); time.sleep(0.2)  # measure the layout of the FULL reply (review §7.7 #8)
    check("测量时助理仍在说（不是测错时机）", p.evaluate("document.body.dataset.state") == "speaking")
    o = p.evaluate(OVERLAP); p.screenshot(path=f"{S}/st-{tag}-long.png")
    check("长回答：文字不压到输入框", o["textBottom"] <= o["controlsTop"] - 8, f"文字底 {o['textBottom']} / 控件顶 {o['controlsTop']}")
    check("长回答：页面不横向溢出", not o["pageOverflowX"])
    check("长回答：字号自动变小", p.evaluate("document.getElementById('cText').classList.contains('l')"))
    until(p, "document.body.dataset.state==='listening'", 120)
    check("回答结束：读屏节点收到整句回答一次", (p.text_content("#srReply") or "") == LONG)
    check("开始听你说时，上一句回答仍在屏幕上", "助理：" in (p.text_content("#cPrev") or ""))
    p.screenshot(path=f"{S}/st-{tag}-listen-prev.png")
    note = {"reply": LONG, "show": {"kind": "note", "title": "今天的 trip-plan-toolkit", "points": ["做了徒步俱乐部报名页的方案文档和样板页", "和 Codex 一起评审改了三轮", "封面改成文字排的三块面板，修好表单校验和手机溢出", "使用说明 v1.0 写好并同步到 Google Doc"]}}
    # 52: the note is a card; 打开详情 docks it, and a reply while it is open is read beside it (the checks below as before)
    open_card(p, {**note, "reply": "整理好了。"}, "整理卡片"); until(p, "document.body.dataset.state==='listening'", 60)
    p.evaluate("r => { __as.apply(r); }", {"reply": LONG, "show": None}); until(p, "document.body.dataset.state==='speaking'", 30); time.sleep(3)
    check("停靠：字幕跟着声音逐字出（3 秒时未出完）", 0 < len(p.text_content("#sText") or "") < len(LONG), str(len(p.text_content("#sText") or "")))
    flt = p.evaluate("[...document.querySelectorAll('#panel > :not(.corner)')].map(e => getComputedStyle(e).filter)")
    check("内容进场后没有残留模糊（filter: none）", all(f == "none" for f in flt), str(flt))
    p.evaluate("__as.caption()?.finish()"); time.sleep(0.2)
    check("卡片测量时助理仍在说", p.evaluate("document.body.dataset.state") == "speaking")
    p.screenshot(path=f"{S}/st-{tag}-note.png")
    side = p.evaluate("""() => { const s = document.getElementById('sText').getBoundingClientRect(); const pn = document.getElementById('panel').getBoundingClientRect(); const c = document.getElementById('controls').getBoundingClientRect();
      return { sideBottom: Math.round(s.bottom), vh: innerHeight, panelItems: document.querySelectorAll('#panel ol.points li').length, overflowX: document.documentElement.scrollWidth > innerWidth }; }""")
    check("卡片：4 条要点显示在屏幕中间", side["panelItems"] == 4)
    if vw > 900:
        gap = p.evaluate("Math.round(document.querySelector('#side .say').getBoundingClientRect().top - document.getElementById('core').getBoundingClientRect().bottom)")
        check("卡片：左侧回答不碰到核心", gap >= 8, f"间距 {gap}px")
    if vw <= 900:
        strip = p.evaluate("""() => { const s = document.getElementById('side'); const r = s.getBoundingClientRect(); const c = document.getElementById('controls').getBoundingClientRect(); const k = document.getElementById('core').getBoundingClientRect();
          return { shown: getComputedStyle(s).display !== 'none' && r.width > 40, text: (document.getElementById('sText').textContent || '').length, clearOfControls: r.bottom <= c.top - 4, rightOfCore: r.left >= k.right }; }""")
        check("手机：停靠时字幕条在核心右边", strip["shown"] and strip["rightOfCore"] and strip["text"] > 0, str(strip))
        check("手机：字幕条不压到输入区", strip["clearOfControls"], str(strip))
    if vw > 900: check("卡片：侧边回答不超出屏幕", side["sideBottom"] <= side["vh"], f"侧边底 {side['sideBottom']} / 屏高 {side['vh']}")
    check("卡片：不横向溢出", not side["overflowX"])
    until(p, "document.body.dataset.state==='listening'", 120)
    p.evaluate("r => { __as.apply(r); }", {"reply": "我需要你允许我读取 trip-plan-toolkit。", "show": {"kind": "none"}, "permission": {"sourceId": "proj:/x", "label": "trip-plan-toolkit", "path": "/Users/someone/Documents/trip-plan-toolkit", "day": time.strftime('%Y-%m-%d')}})
    until(p, "document.getElementById('permit').classList.contains('open')", 10); time.sleep(3)
    p.screenshot(path=f"{S}/st-{tag}-permit.png")
    pr = p.evaluate("() => { const r = document.getElementById('permit').getBoundingClientRect(); return { inView: r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight, text: document.getElementById('permitText').textContent }; }")
    check("授权卡片：完整显示在屏幕内", pr["inView"], pr["text"])
    # P-S1 sources card / P-S2 map card (search results are untrusted: text only, links checked)
    until(p, "document.body.dataset.state==='listening' || document.body.dataset.state==='idle'", 120)
    p.evaluate("() => document.getElementById('permit').classList.remove('open')")
    src = {"reply": "查到了。", "show": {"kind": "sources", "query": "伦敦明天的天气", "findings": "明天多云 <img src=x onerror=window.__pw=1>", "queries": ["london weather tomorrow"],
           "sources": [{"id": "s1", "url": "https://weather.example/london", "title": "<b>London</b> weather", "page_age": "today", "quotes": ["Cloudy, 12°C"]},
                       {"id": "s2", "url": "javascript:alert(1)", "title": "bad link", "page_age": None, "quotes": []}]}}
    open_card(p, src, "来源"); time.sleep(1)
    p.screenshot(path=f"{S}/st-{tag}-sources.png")
    check("来源卡片：标题里的 HTML 显示成文字、不执行", "<b>London</b>" in (p.text_content("#panel") or "") and p.evaluate("window.__pw === undefined"))
    check("来源卡片：javascript: 链接不是链接", p.locator("#panel a[href^='javascript' i]").count() == 0)
    check("来源卡片：显示实际发出的搜索词", "london weather tomorrow" in (p.text_content("#panel .foot") or ""))
    p.click("#panel .linkbtn >> nth=0"); time.sleep(0.2)
    check("来源卡片：白名单外的网站先显示完整网址", "https://weather.example/london" in (p.text_content("#panel .confirmurl") or ""))
    check("来源卡片：不横向溢出", not p.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    open_card(p, {"reply": "路线在屏幕上。", "show": {"kind": "place", "place": "大英博物馆", "mode": "directions", "links": [{"label": "在 Apple 地图里看路线", "url": "https://maps.apple.com/?daddr=%E5%A4%A7"}, {"label": "在 Google 地图里看路线", "url": "https://www.google.com/maps/dir/?api=1&destination=%E5%A4%A7"}]}}, "地图")
    time.sleep(1)
    check("地图卡片：地图链接直接可点（白名单）", p.locator("#panel a[href^='https://maps.apple.com/']").count() == 1 and p.locator("#panel a[href^='https://www.google.com/maps/']").count() == 1)
    p.screenshot(path=f"{S}/st-{tag}-place.png")
    # P-C agenda card + relink button (calendar titles are other people's text: text only)
    ag = {"reply": "明天有两件事。", "show": {"kind": "agenda", "date": "2026-10-31", "items": [
        {"time": "10:00–10:30", "title": "<img src=x onerror=window.__pw2=1> 周会", "location": "Room 1", "attendees": 3, "meet": True, "mine": False},
        {"time": "全天", "title": "Dentist", "location": "", "attendees": 0, "meet": False, "mine": True}]}}
    open_card(p, ag, "日程"); time.sleep(1)
    p.screenshot(path=f"{S}/st-{tag}-agenda.png")
    check("日程卡片：两条安排，标题当文字显示", p.locator("#panel ol.agenda li").count() == 2 and "<img" in (p.text_content("#panel") or "") and p.evaluate("window.__pw2 === undefined"))
    check("日程卡片：不横向溢出", not p.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    # P2 mail cards (other people's text: text only; no remote request when a mail is shown)
    remote = []
    # the page's OWN web font (its stylesheet, fonts.googleapis.com → fonts.gstatic.com) loads glyph subsets lazily when new
    # characters appear — not caused by mail content; anything else (a tracking pixel, a remote image) still fails
    p.on("request", lambda r: (not r.url.startswith(("http://localhost", "http://127.0.0.1", "data:", "blob:", "https://fonts.gstatic.com/", "https://fonts.googleapis.com/"))) and remote.append(r.url))
    ml = {"reply": "有两封。", "show": {"kind": "mails", "query": "Contoso", "items": [
        {"handle": "m1", "from": "Contoso Recruiting", "fromAddr": "jobs@contoso.example", "subject": "<img src=https://track.example/x.gif onerror=window.__pw3=1> Interview", "date": "2026-10-29", "snippet": "Could you do Thursday 3pm?", "unverified": False},
        {"handle": "m2", "from": "PayPal", "fromAddr": "service@paypa1-security.example", "subject": "[验证码已隐藏] 是你的验证码", "date": "2026-10-28", "snippet": "", "unverified": True}]}}
    open_card(p, ml, "邮件列表"); time.sleep(1)
    p.screenshot(path=f"{S}/st-{tag}-mails.png")
    check("邮件列表：两封，标题当文字显示、发件地址可见", p.locator("#panel ol.mails li").count() == 2 and "<img" in (p.text_content("#panel") or "") and "jobs@contoso.example" in (p.text_content("#panel") or "") and p.evaluate("window.__pw3 === undefined"))
    check("邮件列表：未通过验证的发件人有琥珀色提醒", p.locator("#panel .warnline").count() == 1)
    # PLAN_DEMO_FIXES Fix 1: the fixed job search says what it covered and how many it didn't list
    jl = {"reply": "最近两周有一封求职相关的。", "show": {"kind": "mails", "query": "求职相关邮件（固定条件）", "more": 4,
          "note": "招聘平台 33 个 · 关键词 20 个 · 「示例求职」里在进行的公司 64 家 · 最近 14 天 · 不含你自己发的",
          "items": [{"handle": "m3", "from": "Tailspin", "fromAddr": "people@tailspin.example", "subject": "Re: Product Manager — questionnaire", "date": "2026-10-30", "snippet": "Thanks for your answers, we'll get back to you next week.", "unverified": False}]}}
    open_card(p, jl, "求职邮件"); time.sleep(1)
    p.screenshot(path=f"{S}/st-{tag}-jobmail.png")
    panel = p.text_content("#panel") or ""
    check("求职邮件：写明搜索范围（固定条件、公司数、14 天、不含自己发的）", "搜索范围：招聘平台 33 个" in panel and "在进行的公司 64 家" in panel and "不含你自己发的" in panel)
    check("求职邮件：没列出的写「还有 N 封」", "还有 4 封没列出" in panel)
    check("求职邮件：不横向溢出", not p.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    rd = {"reply": "他问周四下午三点可以吗。", "show": {"kind": "mail", "handle": "m1", "from": "Contoso Recruiting", "fromAddr": "jobs@contoso.example", "to": "alex.rivera@gmail.example", "cc": "", "date": "2026-10-29",
          "subject": "Interview — Contoso", "body": "Hi Alex,\nCould you do Thursday 3pm?\n<img src=https://track.example/y.gif>\n" + "x" * 300, "folded": True, "unverified": False, "replyToDiffers": True,
          "thread": [{"from": "Alex <alex.rivera@gmail.example>", "date": "2026-10-27", "body": "Thanks, attached my CV."}]}}
    open_card(p, rd, "读信"); time.sleep(1)
    p.screenshot(path=f"{S}/st-{tag}-mail.png")
    check("读信：正文纯文本、保留换行；回复地址不同有提醒；带线程", "Thursday 3pm" in (p.text_content("#panel .mailbody") or "") and p.locator("#panel .warnline").count() == 1 and p.locator("#panel .thread > div").count() == 1)
    check("读信：不横向溢出（长串不撑宽）", not p.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    check("邮件卡片：没有任何外部网络请求（不加载图片）", not remote, ", ".join(remote[:3]))
    # P-A Claude Code task card: running (progress + stop) and done (the answer via the safe Markdown renderer).
    # docs/gohan/49 §1.3: tasks are shown on the 任务 page now — the same checks, on /tasks with the task list mocked;
    # on the 对话 page a task result no longer opens the panel.
    def tasks_page(tasks):
        q = p.context.new_page(); q.add_init_script(sc.INIT_JS)
        q.on("pageerror", lambda e: errs.append(str(e)))
        q.route("**/api/agents", lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps({"tasks": tasks})))
        q.route("**/api/relays", lambda route: route.fulfill(status=200, content_type="application/json", body='{"relays": []}'))
        q.goto(U + "/tasks"); q.wait_for_selector(f'.task[data-task="{tasks[0]["id"]}"]', timeout=8000)
        q.click(f'.task[data-task="{tasks[0]["id"]}"] button.more'); time.sleep(0.4)
        return q, f'.task[data-task="{tasks[0]["id"]}"]'
    run = {"id": "t1", "project": "示例求职", "agent": "claude", "mode": "read", "question": "我的求职进度怎么样？", "status": "running", "progress": ["读 LANES.md", "读 job_tracker.csv", "搜索「Interviewing」"], "result": None, "error": None, "startedAt": 0, "endedAt": None, "usage": None, "model": "claude-sonnet-5-5"}
    p.evaluate("r => { __as.apply(r); }", {"reply": "在查了。", "show": {"kind": "agent", "task": run}}); time.sleep(1)
    check("对话页：任务结果不再打开面板（在任务页看）", p.locator("#panel ol.agentprog, #panel .agentstatus").count() == 0)  # (the mail panel from above may still be docked)
    q, T = tasks_page([run])
    q.screenshot(path=f"{S}/st-{tag}-agent-running.png")
    check("任务卡片（进行中）：在任务页的「进行中」，显示进度和「停止这个任务」", q.locator(f"#colRun {T}").count() == 1 and q.locator(f"{T} ol.agentprog li").count() == 3 and q.locator(f"{T} button:has-text('停止这个任务')").count() == 1)
    q.close()
    done = dict(run, status="done", progress=[], result="**4 个在面试**：Contoso、Lamna、Relecloud、Tailspin\n\n- Contoso：10-29 已催问（job_tracker.csv）\n- <img src=x onerror=window.__pw4=1> Tailspin：问卷待回复")
    q, T = tasks_page([done])
    q.screenshot(path=f"{S}/st-{tag}-agent-done.png")
    check("任务卡片（完成）：答案按安全渲染显示、HTML 不执行", "4 个在面试" in (q.text_content(f"{T} .agentresult") or "") and q.locator(f"{T} .agentresult strong").count() == 1 and q.evaluate("window.__pw4 === undefined"))
    check("任务卡片：不横向溢出", not q.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    q.close()
    ch = dict(run, mode="change", status="done", progress=[], result="改了 job_tracker.csv：Fabrikam → Rejected。之后请运行 python3 build_application_assets.py",
              diff={"files": [{"path": "job_tracker.csv", "add": 1, "del": 1}, {"path": "CLAUDE.md", "add": 1, "del": 0, "red": "助手 / 工具 / git 的配置文件"}], "red": 1, "summary": "⚠ CLAUDE.md  +1 −0（助手 / 工具 / git 的配置文件）\njob_tracker.csv · 1 行有改动\n  Fabrikam · PM（fabrikam-pm）\n    status：「Applied」→「Rejected」", "text": "diff --git a/job_tracker.csv b/job_tracker.csv\n-2,Fabrikam,Applied\n+2,Fabrikam,Rejected"}, merged=False, discarded=False, build={"status": "skipped", "command": "python3 build_application_assets.py", "detail": "改动里有不是数据的文件（CLAUDE.md），没有自动构建——合并后请你自己运行"})
    q, T = tasks_page([ch])
    q.screenshot(path=f"{S}/st-{tag}-agent-change.png")
    check("改文件任务卡：在「等你看」（冰蓝）", q.locator(f"#colNeed {T}.need").count() == 1)
    check("改文件任务卡：显示没有自动构建的原因", "没有自动构建" in (q.text_content(T) or ""))
    check("改文件任务卡：按格子列出改动、标红配置文件、有「放弃这些改动」", "status：「Applied」→「Rejected」" in (q.text_content(f"{T} pre.agentdiff") or "") and q.locator(f"{T} pre.agentdiff span.red").count() == 1 and q.locator(f"{T} button:has-text('放弃这些改动')").count() == 1)
    check("改文件任务卡：原始差异收在「看原始差异」里（默认收起）", q.locator(f"{T} details.agentraw").count() == 1 and not q.evaluate(f"document.querySelector('{T} details.agentraw').open"))
    q.close()
    # PLAN_DEMO_FIXES Fix 3 + 4: the demo's shape — a long note prepended, the build ran; the task view AND the merge card show cells
    NOTE = "QUESTIONNAIRE ANSWERED 2026-10-30: 8 answers sent; Tailspin replied they will get back next week. NEXT: wait for their reply (interview invite or not). ||"
    SUM = f"job_tracker.csv · 1 行有改动\n  Tailspin · Product Manager（tailspin-pm）\n    fit_notes：开头新增「{NOTE}」\njobs_data.js（构建生成，随表格一起更新）"
    BUILT = "构建已在副本里跑过（python3 build_application_assets.py），看板数据会和表格一起合并——不用再运行"
    tt = dict(run, mode="change", status="done", progress=[], result="在副本里改好了：job_tracker.csv 里 tailspin-pm 这一行，只改了 fit_notes。",
              diff={"files": [{"path": "job_tracker.csv", "add": 1, "del": 1}, {"path": "jobs_data.js", "add": 1, "del": 1, "generated": True}], "red": 0, "summary": SUM, "text": "-tailspin-pm,A-,Interviewing," + "x" * 3000}, merged=False, discarded=False,
              build={"status": "ran", "command": "python3 build_application_assets.py", "detail": BUILT})
    card = {"id": "act_demo", "action": "agent_merge", "tier": "R2", "hash": "h", "preview": {"title": "把 Claude Code 的改动合并进项目", "fields": [{"label": "项目", "value": "示例求职"}, {"label": "你的要求", "value": "Tailspin 那一行记一下：10-30 已回答问卷，对方说下周答复"}, {"label": "改动", "value": "job_tracker.csv  +1 −1\njobs_data.js  （构建生成）"}, {"label": "构建", "value": BUILT}, {"label": "合并到", "value": "main"}], "body": SUM, "warning": "这个项目提交后会自动推送到 GitHub：这次合并本身不推送，下一次在这个分支上提交时会一起推上去。 如果你在看板网页里手动改过某个岗位的状态（存在浏览器里），网页会优先显示你改的那个。"}, "tainted": True}
    # the merge card needs the author: it stays on the 对话 page (49 §1.3)
    p.evaluate("r => { __as.apply(r); }", {"reply": "改动在副本里准备好了。", "show": {"kind": "agent", "task": tt}, "pending": [card]}); time.sleep(1)
    p.screenshot(path=f"{S}/st-{tag}-agent-cells.png", full_page=True)
    q, T = tasks_page([tt])
    panel = q.text_content(T) or ""
    check("改文件任务卡（演示形状）：只显示新增的那段备注，生成文件一行带过", "开头新增「QUESTIONNAIRE" in panel and "jobs_data.js（构建生成" in panel and "xxxxxxxx" not in q.evaluate(f"document.querySelector('{T} pre.agentdiff').textContent"))
    check("改文件任务卡：构建跑过 → 写「不用再运行」，没有「需要你运行」", "不用再运行" in panel and "需要你运行" not in panel)
    q.close()
    body = p.text_content("#cards .card pre.body") or ""
    check("合并卡片（仍在对话页）：正文是格子摘要，不是原始 CSV 行", "开头新增「QUESTIONNAIRE" in body and not body.startswith("-") and len(body) < 600, f"{len(body)} 字")
    vis = p.evaluate("() => { const c = document.getElementById('cards'); const ok = [...c.querySelectorAll('button')].find(b => b.textContent === '合并'); const r = ok.getBoundingClientRect(), cr = c.getBoundingClientRect(); return r.top >= cr.top && r.bottom <= cr.bottom + 1 && r.bottom <= innerHeight; }")
    check("合并卡片：长卡片里「合并」按钮也在可见区域（不用在卡片里找着滚）", vis)
    check("合并卡片：不横向溢出", not p.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    # PLAN_AGENTS §18 Codex P1b: a Codex 问答 card says Codex, its own limits, and has no 「接手」
    p.evaluate("document.getElementById('cards').replaceChildren()")
    q, T = tasks_page([dict(done, id="tcodex01", agent="codex", model="gpt-6.1-sol", takeover=False)])
    ptxt = q.text_content(T) or ""
    check("Codex 任务卡：标题写 Codex · 只读，说明读不到其他文件、用 ChatGPT 额度，没有「接手」", "Codex · 只读" in ptxt and "读不到你的其他文件" in ptxt and "ChatGPT 额度" in ptxt and q.locator(f"{T} .takeover").count() == 0)
    q.screenshot(path=f"{S}/st-{tag}-codex.png")
    check("Codex 任务卡：不横向溢出", not q.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    q.close()
    # PLAN_AGENTS §17i T2: 「接手」 on a finished task — the real server refuses an unknown task; then a mocked success
    q, T = tasks_page([dict(done, id="tnope0000", takeover=True)])
    check("任务卡：完成后有「接手」和「读过外部内容」的提示", q.locator(f"{T} .takeover button:has-text('接手')").count() == 1 and "读过外部内容" in (q.text_content(f"{T} .takeover") or ""))
    check("「接手」的提示对任何项目都成立，不提求职（67 A3）", not any(w in (q.text_content(f"{T} .takeover") or "") for w in ["招聘", "求职"]))
    q.click(f"{T} .takeover button"); time.sleep(1)
    check("接手：服务器拒绝时显示原因（不存在的任务）", "没有这个任务" in (q.text_content(f"{T} .takeover .warnline") or ""))
    q.close()
    q, T = tasks_page([dict(tt, id="tchange01", takeover=True)])
    q.route("**/api/agents/takeover", lambda route: route.fulfill(status=200, content_type="application/json", body=json.dumps({"session": {"name": "jv-tchange01", "label": "Claude · 把 Fabrikam 标成被拒"}})))
    q.click(f"{T} .takeover button"); time.sleep(0.8)
    q.screenshot(path=f"{S}/st-{tag}-takeover.png", full_page=True)
    tk = q.text_content(f"{T} .takeover") or ""
    check("接手（改动任务）：打开后说明 /exit 和「开着时不能合并」", "已在 Terminal 里打开「Claude · 把 Fabrikam 标成被拒」" in tk and "/exit" in tk and "不能合并" in tk and "只能改这个副本" in tk)
    check("接手：没有被拒的提示残留，不横向溢出", q.locator(f"{T} .takeover .warnline").count() == 0 and not q.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    q.close()
    # docs/gohan/69a §1.5: Claude Code's settings bill an API account → the cost, a tick, 「按 API 计费接手」 with billingOk
    q, T = tasks_page([dict(tt, id="tchange01", takeover=True)])
    tk_posts = []
    def tk_route(route):
        body = json.loads(route.request.post_data or "{}"); tk_posts.append(body)
        if body.get("billingOk"): route.fulfill(status=200, content_type="application/json", body=json.dumps({"session": {"name": "jv-tchange01", "label": "Claude · 把 Fabrikam 标成被拒"}}))
        else: route.fulfill(status=409, content_type="application/json", body=json.dumps({"error": "Claude Code 的设置会按 API 计费——勾选确认后再接手", "billing": ["Claude Code 的设置（~/.claude/settings.json）里配置了 apiKeyHelper"]}))
    q.route("**/api/agents/takeover", tk_route)
    q.click(f"{T} .takeover button"); time.sleep(0.8)
    bt = q.text_content(f"{T} .takeover .billing") or ""
    paid = q.locator(f"{T} .takeover .billing button:has-text('按 API 计费接手')")
    check("接手（设置按 API 计费）：先写明费用和原因，有勾选框，按钮没勾时是灰的", "按 API 用量计费" in bt and "apiKeyHelper" in bt and paid.count() == 1 and paid.is_disabled(), bt)
    q.screenshot(path=f"{S}/st-{tag}-takeover-billing.png", full_page=True)
    q.locator(f"{T} .takeover .billing input[type=checkbox]").check(); paid.click(); time.sleep(0.8)
    check("接手（按 API 计费）：勾选后再点，这一次带 billingOk，然后打开", tk_posts == [{"id": "tchange01"}, {"id": "tchange01", "billingOk": True}] and "已在 Terminal 里打开" in (q.text_content(f"{T} .takeover") or ""), tk_posts)
    q.close()
    q, T = tasks_page([dict(done, takeover=False)])
    # the details really rendered first (independent review of 8018ea6, 4) — a missing 「接手」 means something only then
    check("任务卡：不能接手的任务没有「接手」（详情已经显示）", q.locator(f"{T} .agentresult").count() == 1 and "4 个在面试" in (q.text_content(f"{T} .agentresult") or "") and q.locator(f"{T} .takeover").count() == 0)
    # the terminal list with a Claude row (mocked row; the list/pane rules are unit-tested on real tmux) — on 任务 now
    def term_with_claude(route):
        r = route.fetch(); j = r.json()
        j["sessions"] = j["sessions"] + [{"name": "jv-tchange01", "label": "Claude · 把 Fabrikam 标成被拒，再给 Contoso 记一笔…", "project": "示例求职", "created": 1793483248683, "attached": 1, "activity": 0, "kind": "agent", "task": "tchange01", "manual": "exec '/opt/homebrew/bin/tmux' -S '/x/tmux/jarvis' attach -t '=jv-tchange01'"}]
        route.fulfill(response=r, body=json.dumps(j))
    q.route("**/api/term", term_with_claude)
    q.click("#termBtn"); time.sleep(1.2)
    check("终端（任务页）：Claude 行显示标签和「有窗口在用」", "Claude · 把 Fabrikam 标成被拒" in (q.text_content("#termBox ol.terms") or "") and "有窗口在用" in (q.text_content("#termBox ol.terms") or ""))
    q.screenshot(path=f"{S}/st-{tag}-term-claude.png")
    check("终端（Claude 行）：不横向溢出", not q.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    q.unroute("**/api/term")
    # PLAN_AGENTS §17d T1: the terminal list (real tmux on the data copy's own socket; `open` is only recorded there)
    q.click("#termBtn"); time.sleep(0.3); q.click("#termBtn"); time.sleep(1.2)  # closed and opened again: a fresh list
    before = q.locator("#termBox ol.terms li code.manual").count()
    q.click("#termBox .termnew button"); time.sleep(1.5)
    rows = q.locator("#termBox ol.terms li code.manual")
    check("终端：「新终端」后列表多一行，写着手动接上的命令（精确目标 '=me-N'）", rows.count() == before + 1 and "attach -t '=me-" in (rows.last.text_content() or ""))
    q.locator("#termBox ol.terms li button:has-text('打开')").last.click(); time.sleep(1.5)
    check("终端：「打开」→ 显示已在 Terminal 里打开", "已在 Terminal 里打开" in (q.text_content("#termBox") or ""))
    q.screenshot(path=f"{S}/st-{tag}-term.png")
    check("终端：不横向溢出", not q.evaluate("document.documentElement.scrollWidth > innerWidth + 1"))
    q.close()
    check("对话页：没有终端入口了（在任务页）", p.locator("#termLink").count() == 0)
    p.evaluate("r => { __as.apply(r); }", {"reply": "Google 日历需要重新连接。", "show": {"kind": "relink"}}); time.sleep(0.5)
    # 52: the relink result is a card with 去重新连接 (the same flow as the hint's 去连接 before), no 打开详情
    check("授权失效：一张卡片 · 一句原因 + 「去重新连接」按钮（PLAN_IMPROVE 0.6b → 52）", p.locator("#tcardSlot .tcard button:has-text('去重新连接')").count() == 1 and "Google 需要重新连接" in (p.inner_text("#tcardSlot") or "") and p.locator("#tcardSlot button:has-text('打开详情')").count() == 0)
    p.close()
with sync_playwright() as pw:
    b = pw.chromium.launch(args=["--autoplay-policy=no-user-gesture-required", "--use-fake-ui-for-media-stream", "--mute-audio"])
    assistant_suite(1440, 900, "desktop")
    assistant_suite(1280, 720, "laptop")
    assistant_suite(390, 844, "phone")
    print("\n[设置]")
    p = b.new_page(); p.add_init_script(sc.INIT_JS)  # silent: this page later starts a practice (#begin); with no voice key it reads aloud through speechSynthesis, which --mute-audio does not cover (24 §2)
    p.goto(U + "/?settings=1"); time.sleep(1.5)
    check("?settings=1 打开设置页（弹窗已取消，21 第 10 步）", p.url.endswith("/connections#status"))
    print("\n[导航：每个页面都回得来]")
    # 49 §1.1: the shared left rail on every page (/brief is under 设置 · 高级, so 设置 is lit there)
    for path, want in [("/wiki", "ink"), ("/practice", "talk"), ("/brief", "settings")]:
        p.goto(U + path); p.wait_for_selector("nav.rail", timeout=8000); time.sleep(0.6)
        cur = p.evaluate("document.querySelector('nav.rail a[aria-current=page]')?.dataset.layer || null")
        check(f"{path}：有统一的左栏，「{want}」高亮", cur == want, f"高亮={cur}")
        p.screenshot(path=f"{S}/st-nav{path.replace('/','-')}.png")
        p.click("nav.rail a[data-layer=talk]"); p.wait_for_url(U + "/"); check(f"{path}：点「对话」回到首页", p.url == U + "/")
    p.goto(U + "/practice"); p.wait_for_selector("#begin"); p.click("#begin"); time.sleep(4)
    check("练习进行中：左栏仍在", p.evaluate("!!document.querySelector('nav.rail') && document.body.dataset.view === 'session'"))
    p.screenshot(path=f"{S}/st-nav-practice-session.png")
    p.click("nav.rail a[data-layer=ink]"); p.wait_for_url(U + "/ink"); check("练习中点「烂笔头」能离开", p.url.endswith("/ink"))
    m = b.new_context(viewport={"width": 390, "height": 844}).new_page(); m.add_init_script(sc.INIT_JS)  # silent: /practice loads the voice code
    for path in ["/wiki", "/practice"]:
        m.goto(U + path); time.sleep(1)
        check(f"手机 {path}：导航不溢出", not m.evaluate("document.documentElement.scrollWidth > innerWidth"))
    m.screenshot(path=f"{S}/st-nav-phone-practice.png")
    b.close()
print("\nconsole errors:", errs or "none")
print("FAILED:", fails or "none")
