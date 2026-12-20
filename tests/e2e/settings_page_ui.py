"""设置 page, step 1 of the redesign (docs/gohan/21 §2, §4, §10 step 1): isolated server, temporary HOME and data, no real
keys (and no .env read — a data copy never reads it), no Keychain, no model, muted Chromium with speech silenced.
python3 tests/e2e/settings_page_ui.py [screenshot-dir]
Proves: the page and its /settings alias, the section anchors, the shared nav, the neutral card surface, the status
colours (ice only where she has to act), errors in ice, no text under 13px, body text 16px, no sideways scroll at three
widths. Does not prove: real providers, real Google, how she reads it.
"""
import json
import re
import os
from pathlib import Path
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
from wp1c_voice_chain_silence import SILENT  # noqa: E402

SHOTS = Path(sys.argv[1]) if len(sys.argv) > 1 else None
ICE = "rgb(143, 227, 240)"
NEED_SURFACE = "rgb(10, 18, 22)"
GOOD = "sk-good-key-0000-abcd"

fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

def session(cc: Path, cwd: Path):
    d = cc / ("-" + str(cwd).strip("/").replace("/", "-").replace(".", "-"))
    d.mkdir(parents=True, exist_ok=True)
    (d / "s1.jsonl").write_text(json.dumps({"type": "user", "cwd": str(cwd), "timestamp": "2026-11-09T09:00:00Z", "message": {"content": "hi"}}, separators=(",", ":")) + "\n")

with tempfile.TemporaryDirectory(prefix="gohan-settings-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data, cc = tmp / "home", tmp / "data", tmp / "cc"
    app = home / "code" / "client-site"
    (app / ".git").mkdir(parents=True)
    session(cc, app)
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    (data / "actions").mkdir(parents=True)
    (data / "actions/always.json").write_text("{broken")  # a record that can't be read → a repair row in 需要处理
    (data / "wiki" / "runs").mkdir(parents=True)  # a synthetic finished night for 记忆 (step 8)
    (data / "wiki/runs/2026-11-10.json").write_text(json.dumps({"date": "2026-11-10", "runId": "r1", "status": "done", "reason": "", "fingerprint": "f", "counts": {}, "truncated": 0, "errors": [], "at": "2026-11-10T23:01:00.000Z",
        "review": {"model": "m", "fingerprint": "f", "items": 7, "dropped": 0, "usd": 0, "at": "2026-11-10T23:04:00.000Z"}}))
    # 61 step 4: 「写好了」 is decided by the day page (a record alone says nothing) — the page that night wrote
    (data / "wiki" / "days").mkdir(parents=True)
    (data / "wiki/days/2026-11-10.json").write_text(json.dumps({"date": "2026-11-10", "summary": "11-10 的一天", "questions": [], "answers": [], "created_at": "2026-11-10T23:04:00", "status": "done",
        "items": [{"id": f"i_{n}", "kind": "did", "text": f"虚构的第 {n + 1} 件事", "sources": [f"chat:2026-11-10:{n}"]} for n in range(7)]}))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    assert port != 4321
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(cc),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "ANTHROPIC_API_KEY": "", "OPENAI_API_KEY": ""}
    for key in ["AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN", "SP_DOTENV"]:
        env.pop(key, None)
    log_path = tmp / "server.log"
    with log_path.open("w") as log:
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(300):
                if proc.poll() is not None:
                    raise RuntimeError("Server failed: " + log_path.read_text())
                try:
                    urllib.request.urlopen(url + "/connections", timeout=1)
                    break
                except Exception:
                    time.sleep(.1)
            else:
                raise RuntimeError("Server did not start")
            with sync_playwright() as pw:
                browser = pw.chromium.launch(args=["--mute-audio"])
                page = browser.new_page(viewport={"width": 1440, "height": 900})
                page.add_init_script(SILENCE_JS)
                page.add_init_script(SILENT)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))

                alias = page.request.get(url + "/settings")
                check("/settings 是设置页的别名", alias.status == 200 and "<title>Gohan · 设置</title>" in alias.text(), alias.status)
                page.goto(url + "/connections")
                page.wait_for_selector('[data-provider="anthropic"]')
                if page.evaluate("String(window.speechSynthesis && window.speechSynthesis.speak).includes('[native code]')"):
                    raise SystemExit("speech is still native — not silenced; aborting")
                check("标题和大标题是“设置”", page.title() == "Gohan · 设置" and page.inner_text("h1") == "设置", page.title())
                anchors = page.eval_on_selector_all("nav.toc a", "as => as.map(a => a.getAttribute('href'))")
                check("分区目录的每个链接都有对应的区块", len(anchors) >= 4 and all(page.locator(a).count() == 1 for a in anchors), anchors)
                check("有共用的导航，设置是当前页", page.locator("nav.rail a[aria-current=page]").get_attribute("data-layer") == "settings")  # 49: the shared left rail

                card = '[data-provider="anthropic"]'
                bg = page.eval_on_selector(card, "e => getComputedStyle(e).backgroundColor")
                check("卡片底色是中性色，不是冰蓝底", bg != NEED_SURFACE, bg)
                color = lambda sel: page.eval_on_selector(sel, "e => getComputedStyle(e).color")
                check("必需而没连接：冰蓝", color(f"{card} .state") == ICE, color(f"{card} .state"))
                check("可选而没连接：不是冰蓝", color('[data-provider="azure"] .state') != ICE, color('[data-provider="azure"] .state'))
                check("这份副本不使用 Claude Code、Codex：写“不使用”，不是冰蓝", all(color(f'[data-agent="{a}"] .state') != ICE and page.inner_text(f'[data-agent="{a}"] .state') == "不使用" for a in ["claude", "codex"]))
                check("Google 各项没连接（可选）：不是冰蓝", all(color(f'[data-google="{g}"] .state') != ICE for g in ["gmail", "calendar", "drive"]))

                page.fill(f"{card} input[type=password]", "bad-key-1234567890-wxyz")
                page.click(f"{card} button[type=submit]")
                page.wait_for_selector(f"{card} .alert:not([hidden])")
                check("错误文字是冰蓝", color(f"{card} .alert") == ICE, color(f"{card} .alert"))
                page.fill(f"{card} input[type=password]", GOOD)
                page.click(f"{card} button[type=submit]")
                page.wait_for_selector(f"{card} .state.ok")
                check("连好以后：不是冰蓝，带 ✓", color(f"{card} .state") != ICE and page.eval_on_selector(f"{card} .state", "e => getComputedStyle(e, '::before').content").startswith('"✓'))

                # ---- step 3 (21 §2): AI 和语音 — connected is one line; the purpose stays readable before connecting
                check("连好以后：用途收进「做什么、数据去哪」", page.locator(f"{card} details.purpose").count() == 1 and not page.locator(f"{card} details.purpose p").is_visible())
                check("连好以后：有「更换密钥」和「断开」，表单默认收起", page.locator(f"{card} button.change").is_visible() and page.locator(f"{card} button.off").is_visible() and not page.locator(f"{card} input[type=password]").is_visible())
                page.click(f"{card} button.change")
                check("点「更换密钥」才出现新密钥的输入框", page.locator(f"{card} input[type=password]").is_visible())
                check("没连接的必需项：用途直接可见", "发给 OpenAI" in page.inner_text('[data-provider="openai"]') and page.locator('[data-provider="openai"] input[type=password]').is_visible())
                az = '[data-provider="azure"]'
                check("可选项没连接：先看到用途和「连接」，表单收起", "Azure" in page.inner_text(az) and page.locator(f"{az} button.reveal").is_visible() and not page.locator(f"{az} input[type=password]").is_visible())
                page.click(f"{az} button.reveal")
                check("点「连接」后出现密钥和区域", page.locator(f"{az} input[type=password]").is_visible() and page.locator(f"{az} input[name=azure-region]").is_visible())
                check("正文 16px", page.evaluate("getComputedStyle(document.body).fontSize") == "16px")
                small = page.evaluate("""() => {
                  const out = [];
                  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                  for (let n; (n = walk.nextNode());) {
                    if (!n.textContent.trim()) continue;
                    const e = n.parentElement; if (!e || !(e.offsetWidth || e.offsetHeight)) continue;
                    const px = parseFloat(getComputedStyle(e).fontSize);
                    if (px < 13) out.push(`${px}px ${n.textContent.trim().slice(0, 30)}`);
                  }
                  return out;
                }""")
                check("没有小于 13px 的文字", not small, small[:5])

                # ---- step 2 (21 §5.5): 需要处理 lists every problem, each with its own fix
                for _ in range(60):  # until the server's stores check has seen the broken file (it is cached for 10 s)
                    snap = page.request.get(url + "/api/health").json()
                    if any(c["id"] == "stores" and not c["ok"] and c["level"] != "checking" for c in snap["checks"]):
                        break
                    time.sleep(.5)
                else:
                    raise SystemExit("the stores check never reported the broken file — this test would prove nothing")
                page.goto(url + "/connections#status")
                row = page.locator('#healthBox .row[data-key="always"]')
                row.wait_for()
                page.wait_for_timeout(2500)  # the list redraws once the checks still running have finished (every 1.5 s)
                page.wait_for_function("() => !document.querySelector('#healthBox').innerText.includes('正在检查')")
                check("读不了的记录只列一次（没有重复的总括行）", page.locator('#healthBox .row[data-check="stores"]').count() == 0, page.inner_text("#healthBox"))
                check("需要处理：读不了的记录有一行，两步修复", row.get_by_role("button", name="修复", exact=True).count() == 1)
                row.get_by_role("button", name="修复", exact=True).click()
                check("第一次点：先说会怎么修", "另存一份" in row.inner_text() and row.get_by_role("button", name="确认修复").count() == 1, row.inner_text())
                row.get_by_role("button", name="确认修复").click()
                page.wait_for_function("() => !document.querySelector('#healthBox .row[data-key=\"always\"]')")
                check("修好以后这一行消失，坏文件另存了一份", bool(list((data / "actions").glob("always.json.corrupt-*"))))
                two = {"ok": False, "checking": False, "checks": [
                    {"id": "google", "ok": False, "level": "warning", "line": "Google 授权明天到期（Google 测试模式的授权每 7 天过期一次）", "action": {"label": "重新连接 Google", "href": "/connections#google"}},
                    {"id": "codex", "ok": False, "level": "warning", "line": "Codex 验证已超过 14 天，请重新验证", "action": {"label": "查看设置", "href": "/connections#agents"}},
                    {"id": "notion", "ok": True, "level": "ok", "line": "Notion 尚未连接（可选）"}]}
                page.route("**/api/health", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(two)))
                # an expiring grant has items to renew (the data copy itself never connects Google)
                gstat = {"linked": True, "email": "her@example.com", "items": ["calendar"], "expiresInDays": 1, "ageDays": 6, "linking": False, "client": True, "canLink": True, "needs": None}
                page.route("**/api/google/status", lambda r: r.fulfill(status=200, content_type="application/json", body=json.dumps(gstat)))
                page.goto(url + "/connections#status")
                page.reload()  # the same address with only a #hash would not load the page again
                page.wait_for_selector('#healthBox .row[data-check]')
                page.wait_for_timeout(500)
                check("两个问题都列出来，不是只有第一条", page.locator("#healthBox .row[data-check]").count() == 2, page.inner_text("#healthBox"))
                check("Google 那一行就地有「重新连接 Google」", page.locator('#healthBox .row[data-check="google"] button', has_text="重新连接 Google").count() == 1)
                # 21 §18.2: connected with NOTHING granted, relink has nothing to renew (409) — the row sends her to the card
                gstat.update({"items": []})
                page.reload()
                page.wait_for_selector('#healthBox .row[data-check="google"]')
                page.wait_for_timeout(500)
                grow = '#healthBox .row[data-check="google"]'
                check("已连接但没授权任何项目：Google 那一行跳到 Google 卡，不就地 relink", page.locator(f"{grow} button").count() == 0 and page.get_attribute(f"{grow} a", "href") == "#google", page.inner_html(grow))
                gstat.update({"items": ["calendar"]})
                page.reload()
                page.wait_for_selector('#healthBox .row[data-check]')
                page.wait_for_timeout(500)
                check("Codex 那一行跳到 Claude Code 和 Codex 区", page.get_attribute('#healthBox .row[data-check="codex"] a', "href") == "#agents")
                check("分区目录写明有 2 项", page.inner_text("#tocStatus .n") == "2", page.inner_text("#tocStatus"))
                page.click('#healthBox .row[data-check="codex"] a')
                check("跳转后焦点在目标区块上", page.evaluate("document.activeElement && document.activeElement.id") == "agents")
                page.emulate_media(reduced_motion="reduce")
                page.click('nav.toc a[href="#services"]')
                check("减少动态效果时：静态描边，没有渐变", page.eval_on_selector("#services", "e => e.classList.contains('flash') && getComputedStyle(e).animationName === 'none' && getComputedStyle(e).outlineStyle !== 'none'"))
                page.emulate_media(reduced_motion="no-preference")
                page.unroute("**/api/google/status")  # the home page's own Google hint is not what is checked below
                # setup counts as finished here: an unfinished setup would go first on that line (21 §21, its own test)
                page.route("**/api/setup", lambda r: r.fulfill(status=200, content_type="application/json", body='{"steps":[],"remaining":0,"complete":true}'))
                # 49 §5 ②: problems that don't stop a conversation are the shared rail's 设置 dot now (every page), not the
                # 对话 page's setup line
                page.goto(url + "/")
                try:
                    page.wait_for_selector("#railSettings[data-notices='2']", timeout=15000)
                except Exception:
                    pass
                check("主页：左栏「设置」旁出现提醒点（不再是对话页的提示行）", page.is_visible("#setDot") and page.is_hidden("#setupWarn"), page.text_content("#setDotText"))
                warn = page.text_content("#setDotText") or ""
                check("提醒点：第一条问题 + 共 2 项", warn.startswith("有 2 项需要处理：Google 授权明天到期") and page.text_content("#setCount") == "2", warn)
                check("提醒点的链接直接去 Google 那一行", page.get_attribute("#railSettings", "href") == "/connections#google")
                check("健康问题不再出现在提示行", "Google" not in page.inner_text("#hint"))
                page.unroute("**/api/health"); page.unroute("**/api/setup")

                # ---- step 8 (21 §5.6; 25 A 6.6): 记忆 — the nightly run and 关于我, no model call
                for kind, text in [("goal", "下季度把 Acme 续约下来"), ("fact", "公司 12 个人")]:
                    page.request.post(url + "/api/wiki/about", data={"action": "add", "kind": kind, "text": text})
                page.goto(url + "/connections#memory")
                night = page.locator('[data-memory="nightly"]')
                night.wait_for()
                nt = night.inner_text()
                sw = night.locator("button[data-switch=nightly]")
                # 47 §1.2–1.3: the state is the switch alone; a data copy installs nothing, so it is off and can't be switched
                check("记忆：每晚帮你写日记 — 开关是关，数据副本里不能打开", sw.get_attribute("aria-checked") == "false" and sw.is_disabled() and "数据副本" in nt, nt)
                check("记忆：不再显示“已关掉 / 还没安装”这类状态词，命令只在「详情」里", all(w not in nt for w in ["已关掉", "还没安装", "npm"]), nt)
                check("记忆：上次写的时间和条数", "11 月 10 日的日记写好了，写了 7 条" in nt, nt)  # 61 step 4: was 「上次：11-10 那晚写了 7 条」
                check("记忆：「去看看」打开那一天的维基页", night.locator("a", has_text="去看看").get_attribute("href") == "/ink#/d/2026-11-10")  # 49: /wiki → /ink
                check("记忆：还没有「清空」（等作者决定）", "清空" not in page.inner_text("#memory"))
                ab = page.inner_text('[data-memory="about"]')
                check("记忆：关于我显示条数和内容，去维基编辑", "2 条" in ab and "公司 12 个人" in ab and page.locator('[data-memory="about"] a[href="/ink#/about"]').count() == 1, ab)  # 49: /wiki → /ink; 61 step 5: opens on 关于我
                page.goto(url + "/wiki")
                page.wait_for_selector(".card.about")
                about_card = page.inner_text(".card.about")
                check("维基：分组叫“事实”，不再和整节同名；占位文字不提作者的项目", "事实" in about_card and not re.search(r"[A-Za-z0-9]+-[A-Za-z0-9]+", page.get_attribute("#aboutText", "placeholder") or ""), about_card)
                check("维基：每晚整理没装好时只说没安装", "尚未安装或加载" not in page.inner_text(".inkpage"), page.inner_text(".card.nightly"))  # 61 step 5: the whole 烂笔头 (the alert line is also on top of the middle)
                check("维基：每晚整理卡链到设置", page.locator('.card.nightly a[href="/connections#memory"]').count() == 1)
                eb = page.locator(".card.about button[data-edit-about]").first
                eb.focus()
                page.keyboard.press("Enter")
                check("维基：「编辑」按钮能用键盘进入编辑", page.evaluate("document.activeElement && document.activeElement.isContentEditable"))
                page.keyboard.press("Escape")

                for w, h in [(1440, 900), (1280, 800), (390, 844)]:
                    page.set_viewport_size({"width": w, "height": h})
                    page.goto(url + "/connections")
                    page.wait_for_selector('[data-google="drive"]')
                    page.wait_for_selector("#projects .plist, #projects p")
                    over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                    check(f"{w}×{h} 没有横向滚动", over <= 0, str(over))
                    if w == 390:
                        rows = page.eval_on_selector_all("nav.toc a", "as => new Set(as.map(a => Math.round(a.getBoundingClientRect().top))).size")
                        check("390 宽度：分区目录是一行", rows == 1, rows)
                    if SHOTS:
                        SHOTS.mkdir(parents=True, exist_ok=True)
                        page.screenshot(path=str(SHOTS / f"settings-{w}.png"), full_page=True)
                page.goto(url + "/connections#projects")
                page.wait_for_selector("#projects .plist")
                top = page.eval_on_selector("#projects", "e => Math.round(e.getBoundingClientRect().top)")
                check("锚点 #projects 打开时跳到项目区", 0 <= top < 200, top)
                check("页面没有脚本错误", not errors, "; ".join(errors))
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
print("all passed" if not fails else f"{fails} failed")
sys.exit(1 if fails else 0)
