"""What the screen says must be what happened: a failed document save keeps the edit, Stop doesn't claim a stop the server
never confirmed, "麦克风已关" releases the device, a card can always be cancelled, Enter that commits IME text sends nothing.
Own server on a temp data dir, credentials disabled, TTS/turn/stop answered by the test. Silent: speech is replaced and all
audio output muted before the page runs, and the run aborts if speech is still native.
  python3 tests/e2e/trust_patch_ui.py <out-dir>
A fake Chromium microphone, not a real device or a real input method."""
import json, os, socket, subprocess, sys, tempfile, time, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sim_audio import SILENCE_JS
from wp1c_voice_chain_silence import SILENT
ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
fails, errs = [], []
def check(name, ok, detail=""):
    print(("  ✔ " if ok else "  ✖ ") + name + (f"  ({detail})" if detail else ""))
    if not ok: fails.append(name)
TRACKS = """(() => { window.__tracks = []; const md = navigator.mediaDevices, g = md.getUserMedia.bind(md);
  md.getUserMedia = async (c) => { const s = await g(c); s.getTracks().forEach((t) => window.__tracks.push(t)); return s; }; })();"""
live = "window.__tracks.filter((t) => t.readyState === 'live').length"
total = "window.__tracks.length"
text = lambda p, sel: (p.text_content(sel) or "").strip()
def until(p, js, ms=8000):
    try: p.wait_for_function(js, timeout=ms); return True
    except Exception: return False
LISTENING = "document.body.dataset.state === 'listening'"
ACK = {"id": "ack1", "hash": "h", "action": "merge", "tier": "R2", "tainted": False, "expiresAt": 0,
       "preview": {"title": "合并", "fields": [{"label": "改动", "value": "红色文件"}], "ack": "我看过红色文件了"}}
PLAIN = {"id": "c1", "hash": "h1", "action": "about_remember", "tier": "R1", "tainted": False, "expiresAt": 0,
         "preview": {"title": "记住", "fields": [{"label": "内容", "value": "喜欢早起"}]}}

with tempfile.TemporaryDirectory(prefix="gohan-trust-") as tmp:
    docs = Path(tmp) / "data" / "Documents-Jarvis" / "docs"; docs.mkdir(parents=True)
    note = docs / "笔记.md"; note.write_text("# 笔记\n\n原来的内容。\n")
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    U = f"http://127.0.0.1:{port}"
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": f"{tmp}/data", "CLAUDE_PROJECTS_DIR": f"{tmp}/n", "REPO_PATH": f"{tmp}/r",
           "ANTHROPIC_API_KEY": "disabled-for-ui-test", "OPENAI_API_KEY": "disabled-for-ui-test", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for k in ["SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "AZURE_SPEECH_KEY"]: env.pop(k, None)
    srv = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=open(OUT / "server.log", "w"), stderr=subprocess.STDOUT)
    try:
        for _ in range(100):
            try: urllib.request.urlopen(U + "/", timeout=1); break
            except Exception: time.sleep(.3)
        with sync_playwright() as pw:
            b = pw.chromium.launch(args=["--mute-audio", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
            def page(w, h):
                p = b.new_context(viewport={"width": w, "height": h}, bypass_csp=True).new_page()
                p.add_init_script(SILENCE_JS); p.add_init_script(SILENT); p.add_init_script(TRACKS)
                p.on("pageerror", lambda e: errs.append(str(e)[:200]))
                p.route("**/api/tts*", lambda r: r.abort())
                return p
            for w, h, tag in [(1440, 900, "desktop"), (390, 844, "phone")]:
                print(f"\n[麦克风与停止 · {tag}]")
                p = page(w, h)
                p.goto(U + "/?debug"); p.wait_for_timeout(800)
                if p.evaluate("String(window.speechSynthesis.speak).includes('native code') || !window.__silentReady"): sys.exit("speech is still native: refusing to start a conversation")
                turns = []
                p.route("**/api/assistant/turn", lambda r: (turns.append(json.loads(r.request.post_data)["text"]), r.fulfill(status=200, content_type="application/json", body=json.dumps({"reply": "这是打字得到的回复。"}))))
                stopMode = {"v": "fail"}
                def stop(r): r.abort() if stopMode["v"] == "fail" else r.fulfill(status=200, content_type="application/json", body="{}")
                p.route("**/api/actions/stop", stop)
                p.click("#startBtn")
                check("开始对话后进入聆听", until(p, LISTENING, 30000))
                check("麦克风确实打开了", p.evaluate(live) > 0, str(p.evaluate(live)))
                p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [PLAIN]}); p.wait_for_selector("#cards .card")
                p.wait_for_function(LISTENING, timeout=8000)
                p.keyboard.press("Meta+.")
                check("停止请求失败：出现持续的警告", until(p, "!document.getElementById('stopWarn').hidden"))
                check("停止请求失败：不说「已全部停止」", text(p, "#cText") != "已全部停止" and "都停了" not in text(p, "#hint"), text(p, "#cText"))
                check("停止请求失败：卡片留着（服务器上还在）", p.locator("#cards .card").count() == 1)
                check("停止后所有麦克风音轨都结束了", p.evaluate(total) > 0 and p.evaluate(live) == 0, f"{p.evaluate(live)}/{p.evaluate(total)}")
                p.screenshot(path=str(OUT / f"stop-unconfirmed-{tag}.png"))
                c = p.evaluate("(() => { const a = document.getElementById('hint').getBoundingClientRect(), c = document.getElementById('controls').getBoundingClientRect(); return document.documentElement.scrollWidth <= innerWidth && a.bottom <= c.top + 1 })()")
                check("警告不压到别的内容、不横向溢出", c)
                p.click("#stopRetry"); p.wait_for_timeout(500)
                check("再试仍失败：警告还在", p.is_visible("#stopWarn"))
                p.click("#startBtn")
                check("点「继续说」：重新拿到麦克风并聆听", until(p, LISTENING) and p.evaluate(live) == 1, str(p.evaluate(live)))
                check("重新聆听后警告还在", p.is_visible("#stopWarn"))
                stopMode["v"] = "ok"; p.click("#stopRetry")
                check("再试成功：警告消失、卡片作废", until(p, "document.getElementById('stopWarn').hidden && !document.querySelector('#cards .card')"))
                check("麦克风开着时不说「已全部停止」", p.evaluate("document.body.dataset.state") == "listening" and text(p, "#cText") != "已全部停止", text(p, "#cText"))
                p.keyboard.press("Meta+.")
                check("停止成功：说已全部停止", until(p, "document.getElementById('cText').textContent === '已全部停止'"))
                check("停止成功：麦克风结束", p.evaluate(live) == 0)
                p.fill("#typeInput", "你好"); p.press("#typeInput", "Enter")
                check("麦克风关着时打字仍可发送", until(p, "document.getElementById('hint').textContent.includes('麦克风已关')") and turns == ["你好"], str(turns))
                check("回复后不被「点开始对话」盖掉，麦克风不自己打开", "开始对话" not in text(p, "#cText") and "没有麦克风" not in text(p, "#cText") and p.evaluate(live) == 0, text(p, "#cText"))
                print(f"\n[输入法 · {tag}]")
                n = len(turns)
                p.fill("#typeInput", "nihao")
                for init in ["{key:'Enter',isComposing:true,bubbles:true,cancelable:true}", "{key:'Enter',keyCode:229,bubbles:true,cancelable:true}"]:
                    p.evaluate(f"document.getElementById('typeInput').dispatchEvent(new KeyboardEvent('keydown',{init}))"); p.wait_for_timeout(250)
                check("输入法确认用的回车不发送", len(turns) == n and p.input_value("#typeInput") == "nihao", str(turns))
                p.press("#typeInput", "Enter"); p.wait_for_timeout(600)
                check("普通回车照常发送", len(turns) == n + 1)
                print(f"\n[安静后自动关麦 · {tag}]")
                p.click("#startBtn")
                check("再次聆听", until(p, LISTENING))
                p.evaluate("window.__as.silence(300, 600, 1000)")
                check("安静后收音结束", until(p, "document.getElementById('hint').textContent.includes('麦克风已关')", 15000), text(p, "#hint"))
                check("说麦克风已关时音轨确实结束", p.evaluate(live) == 0 and p.evaluate(total) > 2, f"{p.evaluate(live)}/{p.evaluate(total)}")
                p.close()
            print("\n[确认卡]")
            p = page(1440, 900); posts = []
            p.route("**/api/actions/reject", lambda r: (posts.append(json.loads(r.request.post_data)), r.fulfill(status=200, content_type="application/json", body="{}")))
            p.goto(U + "/?debug"); p.wait_for_timeout(800)
            p.evaluate("r => window.__as.apply(r)", {"reply": "", "show": None, "pending": [ACK]}); p.wait_for_selector("#cards .card"); p.wait_for_timeout(900)
            check("没勾选时确认不可点", p.locator("#cards .card button.amber").is_disabled())
            p.locator("#cards .card .btn.ghost").first.click(); p.wait_for_timeout(400)
            check("没勾选时也能取消", p.locator("#cards .card").count() == 0 and [x["id"] for x in posts] == ["ack1"], str(posts))
            p.close()
            print("\n[文档保存]")
            p = page(1440, 900)
            p.goto(U + "/tools#/docs"); p.wait_for_selector(".doccard"); p.click(".doccard"); p.wait_for_selector("article.doc")
            EDIT = "article.doc ~ aside button:has-text('编辑'), button:has-text('编辑')"
            p.locator(EDIT).first.click(); ta = p.locator(".doceditor textarea")
            p.route("**/api/docs/edit", lambda r: r.fulfill(status=500, content_type="application/json", body='{"error":"disk full"}'))
            ta.fill("# 笔记\n\n第一次修改。\n")
            check("保存失败：说明修改还在、显示未保存", until(p, "(document.querySelector('.docnotice')?.textContent||'').includes('还在编辑框') && document.querySelector('.savestate').textContent === '未保存'"), text(p, ".docnotice"))
            p.locator("button:has-text('完成')").first.click(); p.wait_for_timeout(500)
            check("保存失败时点完成：不关编辑器、内容还在", p.is_visible(".doceditor") and "第一次修改" in ta.input_value())
            check("磁盘上还是原文（失败是真的）", "原来的内容" in note.read_text())
            p.reload(); p.wait_for_selector("article.doc"); p.wait_for_timeout(500)
            p.unroute("**/api/docs/edit")
            check("刷新后提示有没保存的修改", "没保存成功" in text(p, ".docnotice"), text(p, ".docnotice"))
            p.locator(".docnotice button").click(); ta = p.locator(".doceditor textarea")
            check("放回编辑框", "第一次修改" in ta.input_value())
            check("恢复后自动保存成功", until(p, "document.querySelector('.savestate').textContent === '已保存'") and "第一次修改" in note.read_text(), note.read_text()[:40])
            check("保存成功后草稿清掉", p.evaluate("Object.keys(sessionStorage).filter(k => k.startsWith('gohan.docDraft')).length") == 0)
            held = []
            p.route("**/api/docs/edit", lambda r: held.append(r))
            ta.fill("甲"); 
            for _ in range(40):
                if held: break
                p.wait_for_timeout(100)
            check("第二次保存已发出", len(held) == 1)
            ta.fill("甲乙"); p.unroute("**/api/docs/edit"); held[0].continue_()
            p.wait_for_timeout(300)
            check("保存途中又打字：不显示已保存", text(p, ".savestate") in ("未保存", "正在保存…"), text(p, ".savestate"))
            check("保存途中打的字最后也存上", until(p, "document.querySelector('.savestate').textContent === '已保存'") and note.read_text().endswith("\n甲乙\n"), repr(note.read_text()[-12:]))
            p.locator("button:has-text('完成')").first.click(); p.wait_for_timeout(400)
            check("成功时点完成：回到阅读，显示新内容", not p.is_visible(".doceditor") and "甲乙" in text(p, ".mdbody"))
            p.close(); b.close()
    finally:
        srv.terminate()
        try: srv.wait(10)
        except Exception: srv.kill()
check("页面没有脚本错误", not errs, "; ".join(errs[:3]))
print(f"\n{'FAILED ' + str(len(fails)) if fails else 'ALL PASS'}"); sys.exit(1 if fails else 0)
