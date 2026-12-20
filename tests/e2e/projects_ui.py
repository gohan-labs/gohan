"""项目授权 on /connections (docs/gohan/16 §3, §13 B1–B5): isolated server, a synthetic HOME and synthetic Claude Code
projects, no keys, no Keychain, no model, no sound. Removes everything on exit.
python3 tests/e2e/projects_ui.py
"""
import json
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

fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

def session(cc: Path, cwd: Path, name="s1"):
    d = cc / ("-" + str(cwd).strip("/").replace("/", "-").replace(".", "-"))
    d.mkdir(parents=True, exist_ok=True)
    (d / f"{name}.jsonl").write_text(json.dumps({"type": "user", "cwd": str(cwd), "timestamp": "2026-11-09T09:00:00Z", "message": {"content": "hi"}}, separators=(",", ":")) + "\n")  # Claude Code's compact form

def post(page, url, body):
    """Through the page's own session (the API needs its cookie, like any request from the app)."""
    r = page.request.post(url, data=body)
    return r.status, r.json()

with tempfile.TemporaryDirectory(prefix="gohan-proj-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home = tmp / "home"
    data = tmp / "data"
    cc = tmp / "cc"
    app = home / "code" / "app"
    notes = home / "notes"
    (app / ".git").mkdir(parents=True)
    notes.mkdir(parents=True)
    (home / "Documents").mkdir(parents=True)
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    for p in [app, notes, home, home / "Documents"]:
        session(cc, p)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(cc),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0",
           # docs/gohan/19 re-review S3-d: raised caps — the page must say these, not fixed numbers
           "SP_AGENT_PER_DAY": "17", "SP_RELAY_PER_DAY": "5"}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN"]:
        env.pop(key, None)
    consent_file = data / "consent.json"
    consent = lambda: json.loads(consent_file.read_text()) if consent_file.exists() else {}
    log_path = tmp / "server.log"
    with log_path.open("w") as log:
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(200):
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
                page = browser.new_page(viewport={"width": 1280, "height": 900})
                page.add_init_script(SILENCE_JS)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))

                page.goto(url + "/connections#projects")
                page.wait_for_selector("#projects .plist")
                text = page.inner_text("#projects")
                listed = page.request.get(url + "/api/sources").json()["sources"]
                ids = [x["id"] for x in listed]
                check("合成项目都被发现", all(f"proj:{p}" in ids for p in [app, notes, home, home / "Documents"]), ids)
                usable = [x for x in listed if not x.get("forbidden") and not x.get("own")]
                own = [x for x in listed if x.get("own")]
                check("写明找到的项目数（禁读的和 Gohan 自己的不算）", f"找到了 {len(usable)} 个" in text and len(usable) == len(listed) - 3, text[:200])
                check("写明会发给 AI", "发给 AI" in text, text[:200])
                check("每晚整理写明用 API 额度", "API 额度" in text)
                pid = lambda p: f'#projects li[data-id="proj:{p}"]'
                for p in [home, home / "Documents"]:
                    row = page.locator(pid(p))
                    check(f"禁读目录显示原因且没有开关：{p.name}", "永远不读" in row.inner_text() and row.locator("input").count() == 0, row.inner_text())
                check("第一次：读取预先勾好", page.is_checked(pid(app) + " input.read") and page.is_checked(pid(notes) + " input.read"))
                check("第一次：记忆预先勾好", page.is_checked(pid(app) + " input.memory") and page.is_checked(pid(notes) + " input.memory"))
                # 21 §17.1 S2-3: no 授权方式 is shown as chosen until she chooses one
                check("第一次：全部 / 只选 都没有预先选", not page.is_checked("#projects input[value=all]") and not page.is_checked("#projects input[value=some]"))
                check("固定说明在项目列表上方，写明发给 AI、API 额度、只存在本机", all(w in page.inner_text("#projectsNotice") for w in ["发给 AI", "API 额度", "这台电脑上"]) and page.is_visible("#projectsNotice"))
                # author 2026-11-10: "all" means her projects, not Gohan itself — listed, never pre-ticked, still tickable by hand
                check("Gohan 自己的程序在列表里且被标出", len(own) == 1 and not own[0].get("forbidden"), own)
                own_sel = f'#projects li[data-id="{own[0]["id"]}"]'
                check("第一次：Gohan 自己的程序没有预先勾上", not page.is_checked(own_sel + " input.read") and not page.is_checked(own_sel + " input.memory"))
                check("写明为什么没勾", "这是 Gohan 自己的程序，不会自动勾上" in page.inner_text(own_sel), page.inner_text(own_sel))
                page.uncheck("#projects input.night")
                page.check("#projects input.night")
                check("每晚整理总开关不会勾上 Gohan 自己的程序", not page.is_checked(own_sel + " input.memory") and page.is_checked(pid(notes) + " input.memory"))
                check("还没确认时没有修改开关", page.locator("#projects input.agents").count() == 0)
                check("确认之前什么都没写", consent() == {}, consent())

                # integration review S3: taking a project out (untick 读取) takes it out of the nightly too
                page.uncheck(pid(notes) + " input.read")
                check("第一次：取消读取时，整理也一起取消", not page.is_checked(pid(notes) + " input.memory"))
                page.check(pid(notes) + " input.read")
                page.uncheck(pid(notes) + " input.memory")
                page.click("#projects button:has-text('确认')")
                check("没选授权方式就确认：提示先选，什么都没写", "先选一种" in page.inner_text("#projects") and consent() == {}, list(consent()))
                page.check("#projects input[value=all]")
                page.click("#projects button:has-text('确认')")
                page.wait_for_selector("#projects > [role=status]:has-text('已保存')")
                c = consent()
                check("记下“全部”的选择和记忆默认", c.get("policy:projects", {}).get("scope") == "all" and c["policy:projects"].get("memory") is True, c.get("policy:projects"))
                check("两个项目都可以读取", c.get(f"proj:{app}", {}).get("granted") is True and c.get(f"proj:{notes}", {}).get("granted") is True)
                check("记忆单独记录：notes 关、app 开", c.get(f"memory:proj:{notes}", {}).get("granted") is False and c.get(f"memory:proj:{app}", {}).get("granted") is True)
                check("禁读目录没有写进记录", f"proj:{home}" not in c and f"proj:{home / 'Documents'}" not in c, list(c))
                check("确认之后 Gohan 自己的程序没有被授权", c.get(own[0]["id"], {}).get("granted") is not True and c.get(f"memory:{own[0]['id']}", {}).get("granted") is not True, c.get(own[0]["id"]))
                # after the first 确认 every switch saves as it changes (21 §17)
                check("确认之后没有「保存」按钮", page.locator("#projects button:has-text('保存')").count() == 0)
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.check(own_sel + " input.read")
                page.wait_for_timeout(300)
                check("手动勾选后可以授权 Gohan 自己的程序", consent().get(own[0]["id"], {}).get("granted") is True, consent().get(own[0]["id"]))
                # review of 7b2817d: ticking only "read" must not switch memory on behind the unticked box (S2-1) ...
                check("只勾读取时记忆仍是关的（写明关）", consent().get(f"memory:{own[0]['id']}", {}).get("granted") is False, consent().get(f"memory:{own[0]['id']}"))
                check("勾上之后不再显示“不会自动勾上”", "不会自动勾上" not in page.inner_text(own_sel), page.inner_text(own_sel))
                # after the first 确认 the default only concerns projects created later: it changes no row (21 §17.1 S3)
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.uncheck("#projects input.night")
                page.wait_for_timeout(300)
                c = consent()
                check("“以后新建的项目默认整理”只改默认，不动已有项目", c["policy:projects"].get("memory") is False and c.get(f"memory:proj:{app}", {}).get("granted") is True, c.get("policy:projects"))
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.check("#projects input.night")
                page.wait_for_timeout(300)
                page.reload()
                page.wait_for_selector("#projects .plist")

                # docs/gohan/19 S2-3: the subscription tick — plain words, off on a fresh install, saved on its own
                sub_text = page.inner_text("#subscription")
                check("订阅勾选：白话写明程序调用和账号风险", "由程序调用" in sub_text and "账号可能因此受限" in sub_text, sub_text)
                check("订阅勾选：全新安装默认不勾", not page.is_checked("#subscription input.subscription"))
                check("订阅勾选：确认项目时没有顺带写入", "subscription-automation" not in consent(), list(consent()))
                check("订阅勾选：上限是服务器现在的数字", "每天最多 17 个任务、5 次接力" in sub_text and "10 个任务" not in sub_text, sub_text)
                # re-review new S2-1: the 修改和 Codex switch can't be switched on before the tick — page and server
                check("没勾订阅时修改开关不能打开", page.is_disabled(pid(app) + " input.agents"))
                code, body = post(page, url + "/api/sources/agents", {"id": f"proj:{app}", "allowed": True})
                check("没勾订阅时服务器拒绝打开修改开关", code == 400 and "先在「设置 · Claude Code 和 Codex」里勾选" in body.get("error", ""), (code, body))
                page.reload()
                page.wait_for_selector("#projects .plist")
                check("刷新后订阅仍然没勾（没有自动迁移）", not page.is_checked("#subscription input.subscription") and "subscription-automation" not in consent(), consent().get("subscription-automation"))
                check("订阅同意在「Claude Code 和 Codex」区，不在项目区", page.locator("#agents #subscription").count() == 1 and page.locator("#projects #subscription").count() == 0)
                check("没勾时没有“已允许”的常驻标记", page.locator("#subscriptionMark").is_hidden())
                page.check("#subscription input.subscription")
                page.wait_for_selector("#subscription [role=status]:has-text('已允许')")
                check("勾上后有常驻标记", page.locator("#subscriptionMark").is_visible())
                check("写明撤回什么时候生效", "取消后立即生效" in page.inner_text("#subscription"))
                check("订阅勾选单独记录", consent().get("subscription-automation", {}).get("granted") is True, consent().get("subscription-automation"))
                page.uncheck("#subscription input.subscription")
                page.wait_for_selector("#subscription [role=status]:has-text('已关闭')")
                check("取消订阅勾选也记录", consent().get("subscription-automation", {}).get("granted") is False)
                check("取消订阅后关着的修改开关又不能打开", page.is_disabled(pid(app) + " input.agents"))
                page.check("#subscription input.subscription")
                page.wait_for_selector("#subscription [role=status]:has-text('已允许')")
                page.wait_for_timeout(300)
                page.reload()
                page.wait_for_selector("#subscription")
                check("刷新后：订阅勾着，常驻标记仍在", page.is_checked("#subscription input.subscription") and page.locator("#subscriptionMark").is_visible())
                page.wait_for_selector("#projects .plist")
                check("勾了订阅后修改开关可以打开", page.is_enabled(pid(app) + " input.agents"))

                check("Git 项目出现修改和 Codex 开关", page.locator(pid(app) + " input.agents").count() == 1)
                check("普通文件夹没有修改开关", page.locator(pid(notes) + " input.agents").count() == 0)
                # switching change ON is confirmed in the row first (design review S1-3)
                page.click(pid(app) + " input.agents")
                ask = page.locator(pid(app) + " .confirm", has_text="每次修改都先给你看改动")
                check("打开“允许修改”前在这一行确认，重复“每次修改都先给你看改动”", ask.is_visible() and not page.is_checked(pid(app) + " input.agents"))
                ask.locator("button", has_text="取消").click()
                check("点「取消」什么都不写", f"agents:proj:{app}" not in consent())
                page.click(pid(app) + " input.agents")
                page.click(pid(app) + " button.agentsyes")
                page.wait_for_selector(pid(app) + " [role=status]:has-text('修改和使用 Codex')")
                check("修改和 Codex 单独记录", consent().get(f"agents:proj:{app}", {}).get("granted") is True)
                page.wait_for_selector(pid(app) + " .mark:has-text('可以改文件')")
                check("开着时这一行有常驻标记“可以改文件”", page.locator(pid(app) + " .mark", has_text="可以改文件").is_visible())
                # review test 8 (D8 for now: still mergeable, said plainly)
                with page.expect_response(lambda r: r.url.endswith("/api/sources/agents")):
                    page.uncheck(pid(app) + " input.agents")
                page.wait_for_selector(pid(app) + " [role=status]:has-text('已关掉修改')")
                check("关掉修改时写明：正在进行的会做完，改动仍要你点「合并」", "改动仍要你点「合并」" in page.inner_text(pid(app)), page.inner_text(pid(app)))
                page.click(pid(app) + " input.agents"); page.click(pid(app) + " button.agentsyes")
                page.wait_for_selector(pid(app) + " .mark:has-text('可以改文件')")
                # review test 5: reading off also switches change off; reading on again does NOT bring change back
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.uncheck(pid(app) + " input.read")
                page.wait_for_selector(pid(app) + " [role=status]:has-text('已关掉读取')")
                check("关掉读取时修改也一起关掉", consent().get(f"agents:proj:{app}", {}).get("granted") is False, consent().get(f"agents:proj:{app}"))
                check("关掉读取时写明撤回什么时候生效", "新的任务不再读这个项目" in page.inner_text(pid(app)), page.inner_text(pid(app)))
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.check(pid(app) + " input.read")
                page.wait_for_timeout(600)
                check("再打开读取：修改没有自己回来", consent().get(f"agents:proj:{app}", {}).get("granted") is False and consent().get(f"proj:{app}", {}).get("granted") is True)

                # B5: the server refuses a forbidden folder whatever the page sends
                before = consent_file.read_text()
                code, body = post(page, url + "/api/sources/consent", {"grant": [f"proj:{home}"]})
                check("服务器拒绝授权主目录", code == 400 and "永远不读" in body.get("error", ""), (code, body))
                code, body = post(page, url + "/api/sources/consent", {"memoryOn": [f"proj:{home / 'Documents'}"]})
                check("服务器拒绝给文稿根目录开记忆", code == 400, (code, body))
                check("被拒绝时记录没动", consent_file.read_text() == before)
                code, body = post(page, url + "/api/sources/agents", {"id": f"proj:{notes}", "allowed": True})
                check("服务器拒绝给普通文件夹开修改", code == 400, (code, body))

                # B1: a project created later is included by the "all" choice, explicitly and audited
                later = home / "code" / "later"
                later.mkdir(parents=True)
                session(cc, later, "s2")
                page.reload()
                page.wait_for_selector(pid(later))
                c = consent()
                check("以后新建的项目自动纳入（显式记录）", c.get(f"proj:{later}", {}).get("granted") is True and c.get(f"memory:proj:{later}", {}).get("granted") is True, c.get(f"proj:{later}"))
                audit = [json.loads(l) for l in (data / "consent-audit.jsonl").read_text().splitlines() if l]
                check("自动纳入记了审计", any(a.get("by") == "policy:all" and f"proj:{later}" in a["ids"] for a in audit))
                check("新项目显示为已勾选", page.is_checked(pid(later) + " input.read"))

                # turning one off under "all" is an explicit refusal, never flipped back. Review test 4: read off FIRST, then
                # memory off, then 删除 — what was collected is deleted whatever the order
                traces = data / "wiki" / "traces"
                traces.mkdir(parents=True, exist_ok=True)
                (traces / "2026-11-10.json").write_text(json.dumps({"date": "2026-11-10", "sources": [], "traces": [{"id": "cc:later-1", "projectId": f"proj:{later}", "kind": "claude-code", "text": "synthetic"}]}))
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.uncheck(pid(later) + " input.read")
                page.wait_for_selector(pid(later) + " [role=status]:has-text('已关掉读取')")
                check("只关读取时不出现删除", page.locator(pid(later) + " button.purgeask").count() == 0)
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.uncheck(pid(later) + " input.memory")
                page.wait_for_selector(pid(later) + " button.purgeask")
                check("两项都关掉后出现「删除已经收集的记录」，作为单独一步", page.locator(pid(later) + " button.purgeask").is_visible())
                page.click(pid(later) + " button.purgeask")
                page.click(pid(later) + " button.purgeyes")
                page.wait_for_selector(pid(later) + " [role=status]:has-text('已删除')")
                left = json.loads((traces / "2026-11-10.json").read_text())["traces"]
                check("先关读取、再关整理，删除仍然删掉了收集的记录", not any(t.get("projectId") == f"proj:{later}" for t in left), left)
                page.reload()
                page.wait_for_selector(pid(later))
                check("拒绝过的项目不会被重新纳入", consent().get(f"proj:{later}", {}).get("granted") is False)

                # review tests 1 + 2: "only these" → "all" names the undecided projects and asks first; a memory choice made
                # meanwhile survives the switch
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.check("#projects input[value=some]")
                page.wait_for_timeout(300)
                later2 = home / "code" / "later2"
                later2.mkdir(parents=True)
                session(cc, later2, "s3")
                page.reload()
                page.wait_for_selector(pid(later2))
                check("“只选”时新项目没勾、也没写记录", not page.is_checked(pid(later2) + " input.read") and f"proj:{later2}" not in consent())
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.check(pid(later2) + " input.memory")
                page.wait_for_timeout(300)
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.uncheck(pid(later2) + " input.memory")
                page.wait_for_timeout(300)
                check("（她把整理开了又关，记录写成关）", consent().get(f"memory:proj:{later2}", {}).get("granted") is False)
                page.check("#projects input[value=all]")
                ask = page.locator("#projects .confirm", has_text="还没决定的项目")
                ask.wait_for(timeout=5000)  # the list is read again before it is shown
                check("切到“全部”先确认，写出会被纳入的项目", ask.is_visible() and "later2" in ask.inner_text(), page.inner_text("#projects")[:300])
                ask.locator("button", has_text="取消").click()
                page.wait_for_timeout(300)
                c = consent()
                check("点「取消」：没有授权，仍是“只选”", f"proj:{later2}" not in c and c["policy:projects"]["scope"] == "some" and page.is_checked("#projects input[value=some]"), c.get("policy:projects"))
                # integration review S3: a project found after the page was drawn is named in the 「纳入」 list too
                found_late = home / "code" / "found-late"
                found_late.mkdir(parents=True)
                session(cc, found_late, "s-late")
                page.check("#projects input[value=all]")
                ask.wait_for(timeout=5000)
                check("「纳入」列表在点之前重新读取：画页面之后新找到的项目也列出", "found-late" in ask.inner_text(), ask.inner_text())
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.locator("#projects .confirm button", has_text="纳入").click()
                page.wait_for_timeout(400)
                c = consent()
                check("点「纳入」才授权", c.get(f"proj:{later2}", {}).get("granted") is True and c["policy:projects"]["scope"] == "all")
                check("她设过的“整理关”在切到“全部”后保留", c.get(f"memory:proj:{later2}", {}).get("granted") is False, c.get(f"memory:proj:{later2}"))

                # review of b3d2769, S1: the default box saved while a scope change is still in flight must keep that scope
                held = []
                def hold_first(route):  # hold the 「只选」 save in flight; anything after it goes straight through
                    if held: route.continue_()
                    else: held.append(route)
                page.route("**/api/sources/consent", hold_first)
                page.check("#projects input[value=some]")
                page.wait_for_timeout(300)
                page.uncheck("#projects input.night")  # queued behind the held 「只选」 save
                page.wait_for_timeout(300)
                check("（「只选」的保存确实被拦在半路）", len(held) == 1 and consent()["policy:projects"]["scope"] == "all", len(held))
                held[0].continue_()
                page.wait_for_timeout(2500)  # the queued default save goes out after the first one finishes
                page.unroute("**/api/sources/consent")
                c = consent()
                check("在途的「只选」之后改默认值：授权方式仍是「只选」", c["policy:projects"]["scope"] == "some" and c["policy:projects"]["memory"] is False, c.get("policy:projects"))
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                    page.check("#projects input.night")
                page.wait_for_timeout(300)

                # review of a7fb2e2, S1: 「纳入」 saves the default as the confirm said it, whatever she ticks while it is queued
                if not page.is_checked("#projects input[value=some]"):
                    with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                        page.check("#projects input[value=some]")
                if page.is_checked("#projects input.night"):
                    with page.expect_response(lambda r: r.url.endswith("/api/sources/consent")):
                        page.uncheck("#projects input.night")
                check("（准备：只选、默认不整理）", consent()["policy:projects"]["scope"] == "some" and consent()["policy:projects"]["memory"] is False, consent().get("policy:projects"))
                later3 = home / "code" / "later3"
                later3.mkdir(parents=True)
                session(cc, later3, "s4")
                page.reload()
                page.wait_for_selector(pid(later3))
                held2 = []
                def hold_first2(route):
                    if held2: route.continue_()
                    else: held2.append(route)
                page.route("**/api/sources/consent", hold_first2)
                page.click(pid(notes) + " input.memory")  # a row save, held in flight
                page.wait_for_timeout(300)
                page.check("#projects input[value=all]")
                ask = page.locator("#projects .confirm", has_text="还没决定的项目")
                check("「纳入」确认写明这些项目不会每晚整理", "不会每晚整理" in ask.inner_text() and "later3" in ask.inner_text(), ask.inner_text())
                check("确认打开时默认整理锁住", page.is_disabled("#projects input.night"))
                ask.locator("button", has_text="纳入").click()
                check("点「纳入」后默认整理解锁", page.is_enabled("#projects input.night"))
                page.check("#projects input.night")  # queued after 「全部」
                check("（第一次保存确实被拦在半路）", len(held2) == 1 and f"proj:{later3}" not in consent(), len(held2))
                with page.expect_response(lambda r: r.url.endswith("/api/sources/consent") and r.request.post_data and '"memory": true' in r.request.post_data.replace('"memory":true', '"memory": true')):
                    held2[0].continue_()
                page.unroute("**/api/sources/consent")
                c = consent()
                check("「全部」那次保存按确认时说的：新纳入的项目不整理", c.get(f"proj:{later3}", {}).get("granted") is True and c.get(f"memory:proj:{later3}", {}).get("granted") is False, (c.get(f"proj:{later3}"), c.get(f"memory:proj:{later3}")))

                # review of a7fb2e2, S3-3: the 授权方式 and the decisions are ONE write at the request level too — with the audit
                # file unwritable the request fails AFTER the store write, so both must be there
                audit_file = data / "consent-audit.jsonl"
                audit_file.rename(data / "consent-audit.jsonl.keep")
                audit_file.mkdir()
                code, _ = post(page, url + "/api/sources/consent", {"policy": {"scope": "some", "memory": False}, "deny": [f"proj:{later3}"], "memoryOff": [f"proj:{later3}"]})
                c = consent()
                check("授权方式和决定是同一次写入（审计失败时两者都已写入）", code >= 400 and c["policy:projects"]["scope"] == "some" and c.get(f"proj:{later3}", {}).get("granted") is False, (code, c.get("policy:projects"), c.get(f"proj:{later3}")))
                audit_file.rmdir()
                (data / "consent-audit.jsonl.keep").rename(audit_file)

                # review test 6: a 总是允许 from a chat card before the first 确认 still leaves the first-time view
                saved = consent_file.read_text()
                rec = json.loads(saved)
                rec.pop("policy:projects")
                consent_file.write_text(json.dumps(rec))
                page.reload()
                page.wait_for_selector("#projects .plist")
                check("没有授权方式记录时仍是第一次：有「确认」按钮", page.locator("#projects button:has-text('确认')").count() == 1)
                consent_file.write_text(saved)
                # the settings dialog is gone (21 step 10): an old link to it opens the 设置 page
                page.goto(url + "/?settings=1")
                try:
                    page.wait_for_url("**/connections#status", timeout=10000)
                except Exception:
                    pass
                check("旧的设置弹窗链接改为打开设置页", page.url.endswith("/connections#status"), page.url)

                page.set_viewport_size({"width": 390, "height": 844})
                page.goto(url + "/connections#projects")
                page.wait_for_selector("#projects .plist")
                check("手机宽度没有横向滚动", page.evaluate("document.documentElement.scrollWidth <= window.innerWidth"))
                # review test 7: the subscription tick still shows (and says why it can't change) with a broken consent file
                consent_file.write_text("{broken")
                page.reload()
                page.wait_for_selector("#subscription")
                check("授权文件坏了：订阅同意仍然显示，写明为什么改不了", page.is_visible("#subscription") and page.is_disabled("#subscription input.subscription") and "读不了" in page.inner_text("#subscription"), page.inner_text("#subscription")[:120])

                check("没有页面错误", not errors, errors)
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)

print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
