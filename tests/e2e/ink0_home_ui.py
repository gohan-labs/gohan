"""docs/gohan/61 step 0 — the 烂笔头 home after 收口, in a real (muted) browser.
Isolated servers on free ports (never 4321), temp HOME and data folders with FICTIONAL data (tests/e2e/fixture_ink_home.ts),
keys removed, agents / Google / mail off; the nightly counts as on through the test-only fake launchd (GOHAN_FAKE_LAUNCHD,
nothing installed). Sunday / Monday servers run on the test-only clock (tests/e2e/fixed_now.mjs); the browser's clock is
fixed with Playwright. Muted Chromium + SILENCE_JS; nothing here starts a conversation. Removes everything on exit.
PROVES: the big card says the right thing for: nightly off / on before its hour / on after its hour (61 step 4: read from
/api/nightly's `plain` state — not yet / nothing to write / failed, with a known cause named / running / a job problem) /
tonight skipped (the day written out), with
no day page (and a day holding only answers counts as none); the hour comes from /api/nightly (never written in the page;
「今晚」 when missing); 「从你以前的记录生成」 shows only when the seed would import something and works; with a day page
there is no big card and the middle column shows the newest day in full, marked in the left column (61 step 5); no 「过去 7 天」, 「维基」, 「这周的 5 件事」 (also on a Sunday and a
Monday), no /api/wiki/habit request; no horizontal overflow at 390.
DOES NOT PROVE: the real launchd job, a real night's run, the author's data, or a screen reader.
python3 tests/e2e/ink0_home_ui.py [screenshot-dir]
"""
import json
import os
from pathlib import Path
import shutil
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
def _alarm(*_): raise Watchdog("ink0_home_ui ran over 4 minutes — stopped (servers and temp folders are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(240)

OVERFLOW = "document.documentElement.scrollWidth > innerWidth + 1"
KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN", "WIKI_REPOS"]
procs = []

def serve(tmp, now=None, extra=None):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    assert port != 4321
    home, data, fake = tmp / "home", tmp / "data", tmp / "launchd"
    (home / "Documents").mkdir(parents=True); (data / "nightly").mkdir(parents=True); (fake / "LaunchAgents").mkdir(parents=True)
    (fake / "LaunchAgents/com.speakingpractice.nightly.plist").write_text("<plist/>"); (fake / "loaded.json").write_text('["com.speakingpractice.nightly"]')
    env = {k: v for k, v in os.environ.items() if k not in KEYS}
    env.update({"HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"), "SP_FAKE_PROVIDERS": "1",
                "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "GOHAN_FAKE_LAUNCHD": str(fake), **(extra or {})})
    args = ["node", "--import", "tsx"]
    if now: args += ["--import", "./tests/e2e/fixed_now.mjs"]; env["GOHAN_TEST_NOW"] = now
    log = (tmp / "server.log").open("w")
    proc = subprocess.Popen(args + ["src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log); procs.append(proc)
    url = f"http://127.0.0.1:{port}"
    for _ in range(300):
        if proc.poll() is not None: raise RuntimeError("server failed: " + (tmp / "server.log").read_text())
        try: urllib.request.urlopen(url + "/ink", timeout=1); break
        except Exception: time.sleep(.1)
    else: raise RuntimeError("server did not start")
    return url, data

def fixture(data, mode, today, repo=None):
    subprocess.run(["npx", "tsx", "tests/e2e/fixture_ink_home.ts", str(data), mode, today] + ([str(repo)] if repo else []), cwd=ROOT, check=True, capture_output=True)

def reset(data, enabled=True):
    shutil.rmtree(data / "wiki", ignore_errors=True)
    (data / "consent.json").unlink(missing_ok=True)
    (data / "nightly/config.json").write_text(json.dumps({"enabled": enabled}))

def stop():
    for proc in procs:
        proc.terminate()
        try: proc.wait(timeout=10)
        except Exception: proc.kill()

with tempfile.TemporaryDirectory(prefix="gohan-ink0-", dir="/tmp") as tmp:
  try:
    with sync_playwright() as pw:
        tmp = Path(tmp).resolve()
        repo = tmp / "outside" / "repo"
        browser = pw.chromium.launch(args=["--mute-audio"])
        errors = []

        def open_home(url, clock, name=None, width=1280, nightly=None, patch=None):
            """Opens /ink with the browser's clock fixed at `clock`; `nightly` rewrites /api/nightly's `next`, `patch` merges more fields."""
            ctx = browser.new_context(viewport={"width": width, "height": 900}); p = ctx.new_page()
            p.add_init_script(SILENCE_JS); p.clock.set_fixed_time(clock)
            p.on("pageerror", lambda e: errors.append(f"{name}: {e}"))
            p.on("console", lambda m: m.type == "error" and "Failed to load resource" not in m.text and errors.append(f"{name}: {m.text}"))
            reqs = []; p.on("request", lambda r: reqs.append(r.url.split("?")[0]))
            if nightly is not None or patch:
                def rewrite(route):
                    r = route.fetch(); j = r.json()
                    if nightly is not None: j["next"] = nightly
                    j.update(patch or {}); route.fulfill(response=r, body=json.dumps(j))
                p.route("**/api/nightly", rewrite)
            p.goto(url + "/ink"); p.wait_for_selector("#side h2", timeout=15000); p.wait_for_timeout(500)
            if SHOTS and name: p.screenshot(path=f"{SHOTS}/after-{name}.png", full_page=True)
            return ctx, p, reqs

        def common(p, reqs, tag):
            text = p.inner_text(".inkpage") or ""  # 61 step 5: the whole 烂笔头 (three columns)
            check(f"{tag}: 没有“过去 7 天”统计", "过去 7 天" not in text and p.locator(".habit").count() == 0, text[:80])
            check(f"{tag}: 没有发出 /api/wiki/habit", not any(r.endswith("/api/wiki/habit") for r in reqs))
            check(f"{tag}: 页面上没有“维基”", "维基" not in text, text[:80])
            check(f"{tag}: 没有「这周的 5 件事」", "这周的 5 件事" not in text and p.locator(".weekcheck").count() == 0)
            check(f"{tag}: 没有「今天在别处做的事」", "今天在别处做的事" not in text and p.locator(".tally").count() == 0)

        # 61 step 5: the middle column shows a day in full (title 「12 月 11 日 周五」) and the left column marks it
        WEEK = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
        def day_n(d, n):
            import datetime
            return (datetime.date.fromisoformat(d) + datetime.timedelta(days=n)).isoformat()
        def title_of(d):
            import datetime
            x = datetime.date.fromisoformat(d)
            return f"{x.month} 月 {x.day} 日 {WEEK[x.weekday()]}"
        def shows_day(p, d):
            h = p.locator("#view h1.ptitle")
            cur = p.locator('#days a[aria-current="page"]')
            return h.count() == 1 and h.inner_text().strip() == title_of(d) and cur.count() == 1 and cur.get_attribute("data-day") == d
        def no_day(p):
            return p.locator("#view h1.ptitle").count() == 0 and p.locator("#days a[data-day]").count() == 0 and "第一页写好后，日期会出现在这里" in p.inner_text("#days")

        def big(p):
            c = p.locator(".firstpage")
            return (c.locator(".big").inner_text().strip(), c.inner_text()) if c.count() == 1 else (None, "")

        today = time.strftime("%Y-%m-%d")
        url, data = serve(tmp / "a", extra={"WIKI_REPOS": f"搬家清单={repo}"})

        # 1 · nightly off, nothing yet
        reset(data, enabled=False)
        ctx, p, reqs = open_home(url, f"{today}T10:00:00", "off-empty")
        b, t = big(p)
        check("整理没开、没有日页：大卡“还没有日记”", b == "还没有日记", b)
        check("  说明（61 第 5 步不再说“下面”）：打开「每晚帮你写日记」，Gohan 每晚 11 点把你当天说的话写成一页。", "打开「每晚帮你写日记」，Gohan 每晚 11 点把你当天说的话写成一页。" in t and "下面" not in t, t)
        check("  导入不了：没有「从你以前的记录生成」", p.locator("[data-seed]").count() == 0 and "以前的记录" not in t)
        check("  没有主题页：不出“页面”这一节", p.locator("h2", has_text="页面").count() == 0)
        check("  中栏没有日记、左栏没有日期", no_day(p))
        check("  下面就是「每晚帮你写日记」，写着没有打开", "没有打开" in (p.text_content(".nightly") or ""))
        common(p, reqs, "整理没开")
        check("  /api/wiki/habit 已去掉（404）", p.request.get(url + "/api/wiki/habit").status == 404)
        ctx.close()
        ctx, p, reqs = open_home(url, f"{today}T10:00:00", "off-empty-390", width=390)
        check("390 宽：不横向滚动", not p.evaluate(OVERFLOW)); ctx.close()

        # 2 · nightly on, before its hour
        reset(data, enabled=True)
        ctx, p, reqs = open_home(url, f"{today}T10:00:00", "on-empty")
        b, t = big(p)
        check("整理开着、没有日页（10:00）：大卡“今晚 11 点写第一页”", b == "今晚 11 点写第一页", b)
        check("  说明：今天和 Gohan 说几句，明早来这里看。", "今天和 Gohan 说几句，明早来这里看。" in t, t)
        check("  「每晚帮你写日记」也按配置说 11 点", "开着 · 今晚 11 点写" in (p.text_content(".nightly") or ""))
        common(p, reqs, "整理开着")
        ctx.close()
        # the hour comes from /api/nightly — not written in the page; missing → 「今晚」
        ctx, p, _ = open_home(url, f"{today}T10:00:00", nightly=f"{today} 22:30")
        check("时间取自整理配置（22:30 → 今晚 10 点 30 分）", big(p)[0] == "今晚 10 点 30 分写第一页", big(p)[0]); ctx.close()
        ctx, p, _ = open_home(url, f"{today}T10:00:00", nightly="")
        check("取不到时间：只写“今晚”", big(p)[0] == "今晚写第一页", big(p)[0]); ctx.close()

        # 3 · nightly on, its hour passed, nothing written yet
        # post-review S2-2, moved to 61 step 4 (lastRun is gone): past the hour, /api/nightly's `plain` state of TODAY decides
        # the words (routed here; what each run record makes of it is tests/inkStep4Plain.test.ts)
        OK = {"ok": True, "level": "ok"}; BAD = {"ok": False, "level": "error", "line": "没有最近两天的运行记录", "cause": "stale"}
        def plain(state, latest=None, trouble=False, lines=None, cause=None):
            pl = {"today": today, "todayLabel": "今天", "configBroken": False, "running": state == "running", "latest": latest, "retry": [], "lost": [], "undone": [], "excluded": [],
                  "todayState": state, "trouble": trouble, "lines": lines or [], "details": []}
            if cause: pl["todayCause"] = cause
            return pl
        ctx, p, reqs = open_home(url, f"{today}T23:30:00", "on-after-hour", patch={"plain": plain("pending"), "health": OK})
        b, t = big(p)
        check("整理开着、23:30 还没跑：大卡“今晚的日记还没写好”", b == "今晚的日记还没写好", b)
        check("  说明：11 点开始整理，写好就会出现在这里。明早来这里看。", "11 点开始整理，写好就会出现在这里。明早来这里看。" in t, t)
        check("  不说“电脑合着”（61 §8 S1-4）", "电脑合着" not in t, t)
        ctx.close()
        ctx, p, _ = open_home(url, f"{today}T23:30:00", patch={"plain": plain("pending", latest={"date": "2026-01-01", "items": 3, "late": False}), "health": OK})
        check("  上次是以前的日子、今天还没跑：仍是“还没写好”", big(p)[0] == "今晚的日记还没写好", big(p)[0]); ctx.close()
        # skipped / done 0 条 are both todayState "empty" (tests/inkStep4Plain.test.ts) — one page check (postreview: the loop ran the same input twice)
        ctx, p, _ = open_home(url, f"{today}T23:30:00", "on-ran-empty", patch={"plain": plain("empty"), "health": OK})
        b, t = big(p)
        check("今天跑过、没写出日页（skipped / done 0 条）：“今天没有要写进日记的话”", b == "今天没有要写进日记的话" and "明天和 Gohan 说几句，后天早上来这里看。" in t, f"{b} | {t}")
        ctx.close()
        ctx, p, _ = open_home(url, f"{today}T23:30:00", "on-ran-failed", patch={"plain": plain("failed"), "health": OK})
        b, t = big(p)
        check("今天跑了但失败：“今晚的日记没写成”，不承诺写好", b == "今晚的日记没写成" and "记录都还在。到设置里看看详情。" in t and "写好就会出现" not in t, f"{b} | {t}")
        ctx.close()
        ctx, p, _ = open_home(url, f"{today}T23:30:00", patch={"plain": plain("failed"), "health": OK})  # done with items, no page → "failed"
        check("今天跑过、写了条目却没有能显示的日页（分不清）：按没写成说", big(p)[0] == "今晚的日记没写成", big(p)[0]); ctx.close()
        trouble = [{"key": "trouble", "text": "最近没能按时写，记录都还在", "link": {"label": "详情", "href": "#details"}, "alert": True}]
        ctx, p, _ = open_home(url, f"{today}T23:30:00", "on-health-bad", patch={"plain": plain("pending", latest={"date": "2026-01-01", "items": 2, "late": False}, trouble=True, lines=trouble), "health": BAD})
        b, t = big(p)
        nt = p.text_content(".nightly") or ""
        check("整理状态不正常：“今晚的日记没写成”，和下面整理卡一致", b == "今晚的日记没写成" and "写好就会出现" not in t and "最近没能按时写，记录都还在 · 详情" in nt, f"{b} | {nt}")
        check("  整理卡的「详情」去设置", p.locator('.nightly [data-line="trouble"] a').get_attribute("href") == "/connections#memory")
        ctx.close()
        # 61 step 4: today failed for a cause a person can fix → the big card names it, with its one action
        ctx, p, _ = open_home(url, f"{today}T23:30:00", "on-ran-nokey", patch={"plain": plain("failed", cause={"text": "没找到 AI 密钥。连上以后，下次整理会补上。", "link": {"label": "去连接", "href": "/connections#keys"}}), "health": OK})
        b, t = big(p)
        check("今天没写成、原因能确认（没有密钥）：大卡说原因和去哪里", b == "今晚的日记没写成" and "没找到 AI 密钥。连上以后，下次整理会补上。去连接" in t and p.locator('.firstpage a[href="/connections#keys"]').count() == 1, f"{b} | {t}")
        ctx.close()
        ctx, p, _ = open_home(url, f"{today}T23:30:00", patch={"plain": plain("running", lines=[{"key": "running", "text": "正在写日记，写好就会出现在这里"}]), "health": OK})
        check("正在整理：大卡“今晚的日记正在写”", big(p)[0] == "今晚的日记正在写", big(p)[0]); ctx.close()

        # 3b · tonight skipped
        ctx, p, _ = open_home(url, f"{today}T10:00:00")
        p.click("[data-night='skip_tonight']"); p.wait_for_selector("[data-night='resume']")
        b, t = big(p)
        check("今晚先别写：大卡“明晚 11 点写第一页”", b == "明晚 11 点写第一页", b)
        day_words = f"{int(today[5:7])} 月 {int(today[8:10])} 日"
        check(f"  61 第 4 步：写出日期（“{day_words}说的话不写进日记”），不再说“明晚照常”", f"{day_words}说的话不写进日记" in t and "明晚照常" not in (p.inner_text(".inkpage") or ""), t)
        if SHOTS: p.screenshot(path=f"{SHOTS}/after-skipped.png", full_page=True)
        p.click("[data-night='resume']"); p.wait_for_selector("[data-night='skip_tonight']")
        ctx.close()

        # 4 · the seed would import something (a linked project with a commit)
        fixture(data, "seedable", today, repo)
        ctx, p, reqs = open_home(url, f"{today}T10:00:00", "seedable")
        b, t = big(p)
        check("能导入时：大卡里有「从你以前的记录生成」", p.locator(".firstpage [data-seed]").count() == 1 and "从你以前的记录生成" in t, t)
        check("  说明：从口语练习记录和你在设置里关联的项目提交生成，不调用 AI，每一条注明来源。", "从口语练习记录和你在设置里关联的项目提交生成，不调用 AI，每一条注明来源。" in t, t)
        p.click(".firstpage [data-seed]"); p.wait_for_selector("h2:has-text('页面')", timeout=15000)
        check("  点了以后：生成了页面，大卡里的按钮收起", p.locator(".pagecard").count() >= 1 and p.locator(".firstpage [data-seed]").count() == 0)
        ctx.close()

        # 5 · a day holding only the person's answers counts as no day
        reset(data, enabled=True); fixture(data, "answers-only", today)
        ctx, p, reqs = open_home(url, f"{today}T10:00:00", "answers-only")
        check("只有回答的一天：仍出大卡（不算日记）", big(p)[0] == "今晚 11 点写第一页", big(p)[0])
        check("  中栏没有日记、左栏没有日期（只有回答的一天不进左栏）", no_day(p))
        ctx.close()

        # 6 · one day page, no topic page
        reset(data, enabled=True); fixture(data, "one-day", today)
        ctx, p, reqs = open_home(url, f"{today}T10:00:00", "one-day")
        check("只有一篇日记、没有主题页：不出大卡", p.locator(".firstpage").count() == 0)
        check("  中栏显示那一天（昨天），左栏标着它", shows_day(p, day_n(today, -1)) and p.locator("h2", has_text="最近的复盘").count() == 0, p.inner_text("#view h1") if p.locator("#view h1").count() else "")
        check("  没有主题页：不出“页面”这一节", p.locator("h2", has_text="页面").count() == 0)
        common(p, reqs, "一篇日记")
        ctx.close()

        # 7 · a week of days and a topic page
        reset(data, enabled=True); fixture(data, "week", today)
        ctx, p, reqs = open_home(url, f"{today}T10:00:00", "week")
        check("一周日记 + 主题页：不出大卡，中栏是最新一天（今天），有“页面”，左栏七天", p.locator(".firstpage").count() == 0 and shows_day(p, today) and p.locator("h2", has_text="页面").count() == 1 and p.locator("#days a[data-day]").count() == 7)
        common(p, reqs, "一周")
        ctx.close()

        # 8 · Sunday and Monday (server and browser clocks): no 「这周的 5 件事」, no record created
        for label, day in [("sunday", "2026-12-13"), ("monday", "2026-12-14")]:
            u2, d2 = serve(tmp / label, now=f"{day}T10:00:00")
            (d2 / "nightly/config.json").write_text('{"enabled":true}'); fixture(d2, "week", day)
            ctx, p, reqs = open_home(u2, f"{day}T10:00:00", label)
            common(p, reqs, label)
            check(f"{label}: 没有建周记录", not (d2 / "wiki" / "weeks").exists())
            # the server really thinks it is that day. 61 step 4: today's page is already written (the fixture's week ends
            # today), so there is no 「今晚先别写」 to press any more (decision 2) — the server's own `today` and the plain
            # state say it instead
            st = p.evaluate("fetch('/api/nightly').then(r => r.json())")
            check(f"{label}: 服务器的“今天”是 {day}（测试时钟生效）", st.get("today") == day and (st.get("plain") or {}).get("todayState") == "written", f"{st.get('today')} {(st.get('plain') or {}).get('todayState')}")
            check(f"{label}: 今天已有日页：没有「今晚先别写」，换成一句话", p.locator("[data-night='skip_tonight']").count() == 0 and "今天的日记已经写好了。要撤回，见详情" in (p.text_content(".nightly") or ""), p.text_content(".nightly") or "")
            ctx.close()

        check("没有页面错误", not errors, "; ".join(errors[:3]))
        browser.close()
  except Watchdog as e:
    check("watchdog", False, str(e))
  finally:
    signal.alarm(0)
    stop()

print(f"\n{'ALL PASS' if not fails else f'{len(fails)} FAILED: {fails}'}")
sys.exit(1 if fails else 0)
