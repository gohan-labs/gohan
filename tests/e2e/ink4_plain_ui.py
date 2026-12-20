"""docs/gohan/61 step 4 (B2) — what the nightly really did, on BOTH pages (烂笔头 home and 设置 · 记忆), in a real (muted) browser.
Isolated servers on free ports (never 4321), temp HOME and data folders with FICTIONAL run records and day pages
(tests/e2e/fixture_ink4_plain.ts), keys removed (ANTHROPIC_API_KEY explicitly empty), agents / Google / mail off; the nightly
counts as on through the test-only fake launchd (GOHAN_FAKE_LAUNCHD, nothing installed). Muted Chromium + SILENCE_JS; nothing
here starts a conversation. Removes everything on exit.
PROVES: from files on disk (no rewritten responses), the two pages show the same lines: the last day written; a day that
failed for want of a key, with 去连接; a source that couldn't be read; a day outside the retry window (不会再自动整理); an undone
day; 设置 · 详情 gives kinds and the HTTP code, never the raw error; the nightly card never says 「帮你安装的人」 (only that card
is checked — the other 4 places are ROADMAP 「以后」); with today's page written there is no 「今晚先别写」, one sentence instead;
「今晚先别写」 writes out the day on both pages and in the toast, never 「明晚照常」; an unreadable config says
「整理设置读不了」 on both. REAL CHAIN: the real `src/nightly.ts --review --scheduled` with no key over one fictional sentence,
then both pages say 「没找到 AI 密钥」.
DOES NOT PROVE: the real launchd job or a Mac waking after 23:00, a real key / account / model, the author's data.
python3 tests/e2e/ink4_plain_ui.py [screenshot-dir]
"""
import datetime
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
def _alarm(*_): raise Watchdog("ink4_plain_ui ran over 5 minutes — stopped (servers and temp folders are cleaned up below)")
signal.signal(signal.SIGALRM, _alarm); signal.alarm(300)

KEYS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN", "WIKI_REPOS"]
procs = []

def env_for(tmp):
    env = {k: v for k, v in os.environ.items() if k not in KEYS}
    env.update({"HOME": str(tmp / "home"), "SP_DATA_DIR": str(tmp / "data"), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"), "SP_FAKE_PROVIDERS": "1",
                "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "GOHAN_FAKE_LAUNCHD": str(tmp / "launchd"), "ANTHROPIC_API_KEY": ""})
    return env

def serve(tmp):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    assert port != 4321
    home, data, fake = tmp / "home", tmp / "data", tmp / "launchd"
    (home / "Documents").mkdir(parents=True); (data / "nightly").mkdir(parents=True); (fake / "LaunchAgents").mkdir(parents=True)
    # a plist naming a node and tsx that exist (the shape status() reads) — so the job counts as able to run
    node = os.path.realpath(shutil.which("node"))
    (fake / "LaunchAgents/com.speakingpractice.nightly.plist").write_text(f"<plist><array><string>{node}</string><string>{ROOT}/node_modules/tsx/dist/cli.mjs</string></array></plist>")
    (fake / "loaded.json").write_text('["com.speakingpractice.nightly"]')
    (data / "nightly/config.json").write_text('{"enabled":true}')
    env = env_for(tmp); env["PORT"] = str(port)
    log = (tmp / "server.log").open("w")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log); procs.append(proc)
    url = f"http://127.0.0.1:{port}"
    for _ in range(300):
        if proc.poll() is not None: raise RuntimeError("server failed: " + (tmp / "server.log").read_text())
        try: urllib.request.urlopen(url + "/ink", timeout=1); break
        except Exception: time.sleep(.1)
    else: raise RuntimeError("server did not start")
    return url, data

def fixture(data, mode, today):
    subprocess.run(["npx", "tsx", "tests/e2e/fixture_ink4_plain.ts", str(data), mode, today], cwd=ROOT, check=True, capture_output=True)

def reset(data, cfg='{"enabled":true}'):
    shutil.rmtree(data / "wiki", ignore_errors=True)
    (data / "nightly/state.json").unlink(missing_ok=True)
    (data / "nightly/config.json").write_text(cfg)

def stop():
    for proc in procs:
        proc.terminate()
        try: proc.wait(timeout=10)
        except Exception: proc.kill()

WEEK = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
def label(today, n):
    d = datetime.date.fromisoformat(today) - datetime.timedelta(days=n)
    if n == 0: return "今天"
    if n == 1: return "昨天"
    if 2 <= n <= 6: return WEEK[d.weekday()]
    return f"{d.month} 月 {d.day} 日"

with tempfile.TemporaryDirectory(prefix="gohan-ink4-", dir="/tmp") as tmp:
  try:
    with sync_playwright() as pw:
        tmp = Path(tmp).resolve()
        browser = pw.chromium.launch(args=["--mute-audio"])
        errors = []
        today = time.strftime("%Y-%m-%d")
        day_words = f"{int(today[5:7])} 月 {int(today[8:10])} 日"

        def open_page(url, path, name=None):
            ctx = browser.new_context(viewport={"width": 1280, "height": 900}); p = ctx.new_page()
            p.add_init_script(SILENCE_JS); p.clock.set_fixed_time(f"{today}T10:00:00")
            p.on("pageerror", lambda e: errors.append(f"{name}: {e}"))
            p.on("console", lambda m: m.type == "error" and "Failed to load resource" not in m.text and errors.append(f"{name}: {m.text}"))
            p.goto(url + path)
            if path == "/ink": p.wait_for_selector(".card.nightly", timeout=15000)
            else: p.wait_for_selector('[data-memory="nightly"]', timeout=15000)
            p.wait_for_timeout(400)
            return ctx, p

        def home_lines(url, name):
            ctx, p = open_page(url, "/ink", name)
            lines = [t.strip() for t in p.locator(".card.nightly [data-line]").all_inner_texts()]
            card = p.text_content(".card.nightly") or ""
            if SHOTS and name: p.screenshot(path=f"{SHOTS}/b2-home-{name}.png", full_page=True)
            return ctx, p, lines, card

        def settings_lines(url, name):
            ctx, p = open_page(url, "/connections#memory", name)
            night = p.locator('[data-memory="nightly"]')
            lines = [t.strip() for t in night.locator("[data-line]").all_inner_texts()]
            card = night.text_content() or ""  # includes the closed 详情
            if SHOTS and name:
                night.locator("details#nightlyDetails").evaluate("d => d.open = true")
                night.screenshot(path=f"{SHOTS}/b2-settings-{name}.png")
            return ctx, p, lines, card

        url, data = serve(tmp / "a")

        # 1 · mix: written / no key / a source / undone / outside the window
        reset(data); fixture(data, "mix", today)
        want = [
            "昨天的日记写好了，写了 5 条 · 去看看",
            f"{label(today, 2)}的日记没写成：没找到 AI 密钥。连上以后，下次整理会补上 · 去连接",
            f"日历读不了，{label(today, 3)}的日记先没写，下次整理会再试 · 详情",
            f"{label(today, 9)}的日记没写成，不会再自动整理了 · 详情",
            f"{label(today, 4)}的日记已撤回",
        ]
        ctx, p, hl, hcard = home_lines(url, "mix")
        check("首页（几种情况一起）：整理卡说的就是这几句", hl == want, json.dumps(hl, ensure_ascii=False))
        check("  首页：「去连接」去设置的 AI 和语音，「详情」去设置 · 记忆", p.locator('.card.nightly [data-line="retry-no-key"] a').get_attribute("href") == "/connections#keys" and p.locator('.card.nightly [data-line="lost"] a').get_attribute("href") == "/connections#memory")
        check("  首页：「去看看」打开昨天那页", p.locator('.card.nightly [data-line="latest"] a').get_attribute("href") == f"/ink#/d/{(datetime.date.fromisoformat(today) - datetime.timedelta(days=1)).isoformat()}")
        check("  首页：不显示原始错误", all(x not in hcard for x in ["{", "/tmp", "rate_limit", "Anthropic 密钥（.env"]), hcard)
        ctx.close()
        ctx, p, sl, scard = settings_lines(url, "mix")
        check("设置（几种情况一起）：和首页同样的几句", sl == want, json.dumps(sl, ensure_ascii=False))
        check("  设置：整理卡片里没有“帮你安装的人”", "帮你安装的人" not in scard, scard[:200])
        check("  设置 · 详情：类别和状态码（HTTP 429）、补写命令，不显示原始错误", "其他原因，HTTP 429" in scard and "没找到 AI 密钥" in scard and "--date" in scard and all(x not in scard for x in ["{", "/tmp", "rate_limit", "Anthropic 密钥（.env"]), scard)
        p.locator('[data-memory="nightly"] [data-line="lost"] a').click(); p.wait_for_timeout(300)
        check("  设置：点「详情」打开下面的详情", p.locator("details#nightlyDetails").evaluate("d => d.open"))
        ctx.close()

        # 2 · today's page written: no 「今晚先别写」, one sentence on both pages (decision 2)
        reset(data); fixture(data, "today-written", today)
        ctx, p, hl, hcard = home_lines(url, "today-written")
        check("今天已有日页（首页）：第一句“今天的日记写好了”", hl[:1] == ["今天的日记写好了，写了 3 条 · 去看看"], json.dumps(hl, ensure_ascii=False))
        check("  首页：没有「今晚先别写」，换成“今天的日记已经写好了。要撤回，见详情”", p.locator("[data-night='skip_tonight']").count() == 0 and "今天的日记已经写好了。要撤回，见详情" in hcard, hcard)
        ctx.close()
        ctx, p, sl, scard = settings_lines(url, "today-written")
        check("今天已有日页（设置）：同一句、没有「今晚先别写」，详情里有撤回命令", sl[:1] == hl[:1] and p.locator('[data-memory="nightly"] [data-night="skip_tonight"]').count() == 0 and "今天的日记已经写好了。要撤回，见详情" in scard and f"--undo {today}" in scard, scard)
        ctx.close()

        # 3 · 「今晚先别写」: the day written out on both pages and in the toast; never 「明晚照常」 (3a, decision 4)
        reset(data)
        ctx, p, hl, hcard = home_lines(url, None)
        check("没写过、没跑过：首页整理卡不编任何一句", hl == [], json.dumps(hl, ensure_ascii=False))
        check(f"  按钮旁的说明写出日期（{day_words}），说“以后也不会”", f"{day_words}说的话就不会写进日记，以后也不会" in hcard and "明晚照常" not in hcard, hcard)
        p.click("[data-night='skip_tonight']"); p.wait_for_selector("[data-night='resume']")
        toast = p.text_content("#toastMsg") or ""
        hcard = p.text_content(".card.nightly") or ""
        check(f"  点了以后（首页）：“{day_words}说的话不写进日记”", f"{day_words}说的话不写进日记" in hcard and "明晚照常" not in hcard, hcard)
        check(f"  提示也写日期", f"{day_words}说的话不写进日记" in (toast or ""), toast or "(no toast)")
        if SHOTS: p.screenshot(path=f"{SHOTS}/b2-home-paused.png", full_page=True)
        ctx.close()
        ctx, p, sl, scard = settings_lines(url, "paused")
        check(f"  设置：同样写“{day_words}说的话不写进日记”，按钮“今晚还是写吧”", f"{day_words}说的话不写进日记" in scard and "明晚照常" not in scard and p.locator('[data-memory="nightly"] [data-night="resume"]').count() == 1, scard)
        check("  设置 · 详情：说过不写的日子和改回的命令", f"你说过不写进日记的日子：{today}" in scard and f"--unskip {today}" in scard, scard)
        p.locator('[data-memory="nightly"] [data-night="resume"]').click(); p.wait_for_selector('[data-memory="nightly"] [data-night="skip_tonight"]')
        check("  “今晚还是写吧”撤回今天", json.loads((data / "nightly/config.json").read_text()).get("skippedDays") == [])
        ctx.close()

        # 3b · postreview S2-2: 今晚先别写, then the switch off and on again — today stays excluded (B1 §7.1), and both pages say
        # so (not 「开着 · 今晚 11 点写」 with 「今晚先别写」, not 「今晚的日记还没写好」 past the hour)
        reset(data)
        ctx, p, hl, hcard = home_lines(url, None)
        p.click("[data-night='skip_tonight']"); p.wait_for_selector("[data-night='resume']")
        ctx.close()
        ctx, p = open_page(url, "/connections#memory", None)
        nsw = '[data-memory="nightly"] button[data-switch="nightly"]'
        p.click(nsw); p.wait_for_selector(f'{nsw}[aria-checked="false"]', timeout=15000)
        p.click(nsw); p.wait_for_selector(f'{nsw}[aria-checked="true"]', timeout=15000)
        cfg = json.loads((data / "nightly/config.json").read_text())
        check("  关了再开：pausedUntil 已清，今天仍在 skippedDays（B1 的规则）", "pausedUntil" not in cfg and cfg.get("skippedDays") == [today], json.dumps(cfg))
        ctx.close()
        ctx, p, sl, scard = settings_lines(url, "off-on")
        check(f"  关了再开（设置）：“{day_words}说的话不写进日记”、按钮“今晚还是写吧”", f"{day_words}说的话不写进日记" in sl and p.locator('[data-memory="nightly"] [data-night="resume"]').count() == 1 and p.locator('[data-memory="nightly"] [data-night="skip_tonight"]').count() == 0 and "还没写过" not in scard, json.dumps(sl, ensure_ascii=False))
        ctx.close()
        ctx, p, hl, hcard = home_lines(url, "off-on")
        check(f"  关了再开（首页）：同一句、按钮“今晚还是写吧”，不说“今晚 11 点写”", f"{day_words}说的话不写进日记" in hl and p.locator("[data-night='resume']").count() == 1 and "今晚 11 点写" not in (p.text_content(".card.nightly .nstate") or ""), json.dumps(hl, ensure_ascii=False) + " | " + (p.text_content(".card.nightly .nstate") or ""))
        ctx.close()
        ctx = browser.new_context(viewport={"width": 1280, "height": 900}); p = ctx.new_page()
        p.add_init_script(SILENCE_JS); p.clock.set_fixed_time(f"{today}T23:30:00")
        p.goto(url + "/ink"); p.wait_for_selector(".card.nightly", timeout=15000); p.wait_for_timeout(400)
        bt = p.text_content(".firstpage") or ""
        check("  关了再开（首页大卡，23:30）：不说“今晚的日记还没写好”", "还没写好" not in bt and f"{day_words}说的话不写进日记" in bt, bt)
        if SHOTS: p.screenshot(path=f"{SHOTS}/b2-home-off-on-2330.png", full_page=True)
        p.click("[data-night='resume']"); p.wait_for_selector("[data-night='skip_tonight']")
        check("  “今晚还是写吧”撤回今天（关了再开之后也行）", json.loads((data / "nightly/config.json").read_text()).get("skippedDays") == [])
        ctx.close()

        # 3c · postreview S2-1: a page opened before midnight, clicked after it → refused, redrawn, said why (server's words)
        reset(data)
        ctx, p, hl, hcard = home_lines(url, None)
        p.route("**/api/nightly", lambda route: route.continue_(post_data=json.dumps({**json.loads(route.request.post_data), "day": "2000-01-01"})) if route.request.method == "POST" else route.continue_())
        p.click("[data-night='skip_tonight']"); p.wait_for_timeout(800)
        check("  跨午夜点按钮（首页）：服务器拒绝，提示“已经过了 0 点，页面已刷新，请再点一次”，什么都没写", "已经过了 0 点，页面已刷新，请再点一次" in (p.text_content("#toastMsg") or "") and "skippedDays" not in json.loads((data / "nightly/config.json").read_text()), p.text_content("#toastMsg") or "")
        ctx.close()
        ctx, p = open_page(url, "/connections#memory", None)
        p.route("**/api/nightly", lambda route: route.continue_(post_data=json.dumps({**json.loads(route.request.post_data), "day": "2000-01-01"})) if route.request.method == "POST" else route.continue_())
        p.click('[data-memory="nightly"] [data-night="skip_tonight"]'); p.wait_for_timeout(800)
        check("  跨午夜点按钮（设置）：同样的提示，按钮仍是“今晚先别写”", "已经过了 0 点，页面已刷新，请再点一次" in (p.text_content('[data-memory="nightly"]') or "") and p.locator('[data-memory="nightly"] [data-night="skip_tonight"]').count() == 1, p.text_content('[data-memory="nightly"]') or "")
        ctx.close()

        # 4 · the config can't be read: its own state on both pages
        reset(data, cfg="{not json")
        ctx, p, hl, hcard = home_lines(url, "broken")
        check("整理设置读不了（首页）：“整理设置读不了 · 详情”，没有按钮", hl == ["整理设置读不了 · 详情"] and p.locator("[data-night]").count() == 0, json.dumps(hl, ensure_ascii=False))
        ctx.close()
        ctx, p, sl, scard = settings_lines(url, "broken")
        check("整理设置读不了（设置）：同一句，详情说明后果", sl == ["整理设置读不了 · 详情"] and "修好之前每晚不整理，搜索也不送日记" in scard, scard)
        ctx.close()

        # 5 · REAL CHAIN: the real nightly, no key, one fictional sentence today → both pages
        # The night runs with TZ=UTC (the assistant's log is named by UTC day), so it reviews the UTC day; between 00:00 and
        # 08:00 in UTC+8 that is a day before the local `today`. enabledOn = the earlier of the two, else that day counts as
        # "before the switch-on day" and nothing is written (failed at 01:17 CST on 12-12).
        utc_day = datetime.datetime.now(datetime.timezone.utc).date().isoformat()
        reset(data, cfg=json.dumps({"enabled": True, "enabledOn": min(today, utc_day)})); fixture(data, "spoke", today)
        env = env_for(tmp / "a"); env["TZ"] = "UTC"
        assert env["ANTHROPIC_API_KEY"] == "" and env["SP_DATA_DIR"].startswith(str(tmp))
        r = subprocess.run(["node", "--import", "tsx", "src/nightly.ts", "--review", "--scheduled"], cwd=ROOT, env=env, capture_output=True, text=True, timeout=60)
        (tmp / "night.log").write_text(r.stdout + r.stderr)
        if SHOTS: Path(SHOTS, "b2-real-night.txt").write_text(r.stdout.replace(str(tmp), "<tmp>") + r.stderr.replace(str(tmp), "<tmp>"))
        check("真实链路：整理跑完、没有密钥（keys: anthropic 没有），退出码 1", r.returncode == 1 and "keys: anthropic 没有" in r.stdout, r.stdout[-400:] + r.stderr[-400:])
        n = (datetime.date.fromisoformat(today) - datetime.date.fromisoformat(utc_day)).days
        want_real = [f"{label(today, n)}的日记没写成：没找到 AI 密钥。连上以后，下次整理会补上 · 去连接"]
        ctx, p, hl, hcard = home_lines(url, "real")
        check("真实链路（首页）：说没找到 AI 密钥、去连接", hl == want_real, json.dumps(hl, ensure_ascii=False))
        ctx.close()
        ctx, p, sl, scard = settings_lines(url, "real")
        check("真实链路（设置）：同一句；没有“帮你安装的人”、没有原始错误", sl == want_real and "帮你安装的人" not in scard and ".env 和钥匙串" not in scard, scard)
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
