"""「重新验证」 on the settings page (docs/gohan/40 §3): isolated servers (temp HOME, temp data, no keys, free port, never
4321), silent Chromium, and a FAKE Codex (tests/fixtures/fake-codex-probe.mjs via SP_CODEX_BIN — tests only, honoured
only with SP_DATA_DIR). Covers: the in-page confirm, running → passed (version + model, card turns 可以使用), running →
failed (plain reason, card 未就绪, the record is gone), docs/gohan/41 (a skip → the page names what and why; via the links →
passed with the skips listed and kept in the record; links skipped too → the 退路 passes with its note), a second POST while running is refused, the button hidden in a copy
without agents.
What it proves: the page, the route and the server's runner wired to the shared probe code. What it does NOT prove: anything
about the real Codex, the macOS sandbox or the ChatGPT subscription — that is the author's real click (report §作者验收).
The page starts no conversation; INIT_JS is injected anyway (24 §2).
python3 tests/e2e/codex_reverify_ui.py [screenshot dir]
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
from sim_audio import INIT_JS  # noqa: E402

FAKE = ROOT / "tests/fixtures/fake-codex-probe.mjs"
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else None
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

def server(tmp: Path, agents: bool):
    home, data, tdir = tmp / "home", tmp / "data", tmp / "t"
    home.mkdir(); tdir.mkdir(); (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0)); port = sock.getsockname()[1]
    assert port != 4321
    env = {**os.environ, "HOME": str(home), "TMPDIR": str(tdir), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "1" if agents else "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN", "SP_CLAUDE_BIN", "SP_CODEX_BIN", "CODEX_MODEL"]:
        env.pop(key, None)
    if agents: env["SP_CODEX_BIN"] = str(FAKE)
    log = (tmp / "server.log").open("w")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
    url = f"http://127.0.0.1:{port}"
    for _ in range(300):
        if proc.poll() is not None: raise RuntimeError("Server failed: " + (tmp / "server.log").read_text())
        try: urllib.request.urlopen(url + "/", timeout=1); break
        except Exception: time.sleep(.1)
    else: raise RuntimeError("Server did not start")
    return proc, url, home, data

def wait_for(fn, secs=30):
    end = time.time() + secs
    while time.time() < end:
        if fn(): return True
        time.sleep(.2)
    return False

procs = []
with tempfile.TemporaryDirectory(prefix="gohan-reverify-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    try:
        (tmp / "a").mkdir(); (tmp / "b").mkdir()
        proc, url, home, data = server(tmp / "a", True); procs.append(proc)
        proc2, url2, _, _ = server(tmp / "b", False); procs.append(proc2)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(args=["--mute-audio"])
            ctx = browser.new_context(viewport={"width": 1280, "height": 900})
            page = ctx.new_page()
            page.add_init_script(INIT_JS)
            errors = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("dialog", lambda d: (errors.append("dialog: " + d.message), d.dismiss()))
            page.goto(url + "/connections#agents")
            codex = page.locator('[data-agent="codex"]')
            codex.wait_for()
            check("before: Codex not ready (no record)", "未就绪" in codex.inner_text(), codex.inner_text())
            check("before: the button is offered", codex.locator(".reverifyGo").is_visible())
            setup = page.locator("#setupSteps")
            # 47 §1.1/§1.3: the agents step is optional now and names what can't be used yet, in plain words
            not_usable = lambda t: t.split("现在还不能用：", 1)[1].split("。", 1)[0] if "现在还不能用：" in t else ""
            agents_step = lambda: page.locator('#setupSteps li[data-step="agents"]').inner_text()
            check("before: 第一次设置 says Codex can't be used yet", wait_for(lambda: "Codex" in not_usable(agents_step()), 10), agents_step())
            # without the subscription tick (docs/gohan/19 S2-3): the button stays, a hint says why, the server refuses
            check("no tick: hint shown next to the button", wait_for(lambda: codex.locator(".reverifyHint").is_visible(), 10), codex.inner_text())
            no_tick = page.evaluate("""async () => { const r = await fetch('/api/codex/reverify', {method:'POST', headers:{'content-type':'application/json'}, body:'{}'}); return {status: r.status, body: await r.json()}; }""")
            check("no tick: POST refused (409), nothing ran", no_tick["status"] == 409 and "勾选" in no_tick["body"].get("error", "") and not (data / "agents/codex-probe-status.json").exists(), json.dumps(no_tick, ensure_ascii=False))
            page.locator("input.subscription").check()
            check("tick: the hint goes away", wait_for(lambda: page.locator('[data-agent="codex"] .reverifyHint').count() == 1 and not page.locator('[data-agent="codex"] .reverifyHint').is_visible(), 10))
            codex = page.locator('[data-agent="codex"]')

            # ---- running → passed
            (home / ".fake-codex-mode").write_text("slow:4")
            codex.locator(".reverifyGo").click()
            check("confirm text shown before anything runs", "会用你的 ChatGPT 订阅跑两次简短测试，约几分钟" in codex.inner_text())
            check("nothing started by the first click", not (data / "agents/codex-probe-status.json").exists())
            codex.locator(".reverifyYes").click()
            check("running state", wait_for(lambda: "正在验证…（可以离开这个页面）" in page.locator('[data-agent="codex"]').inner_text(), 10), page.locator('[data-agent="codex"]').inner_text())
            if OUT: OUT.mkdir(parents=True, exist_ok=True); page.screenshot(path=str(OUT / "reverify-running.png"), full_page=False)
            # a second start while running is refused (same-origin JSON through the page's own fetch)
            second = page.evaluate("""async () => { const r = await fetch('/api/codex/reverify', {method:'POST', headers:{'content-type':'application/json'}, body:'{}'}); return {status: r.status, body: await r.json()}; }""")
            check("a second start while running → 409", second["status"] == 409 and "这次验证还在进行" in second["body"].get("error", ""), json.dumps(second, ensure_ascii=False))
            text_plain = page.evaluate("""async () => (await fetch('/api/codex/reverify', {method:'POST', headers:{'content-type':'text/plain'}, body:'{}'})).status""")
            check("text/plain POST → 415", text_plain == 415, str(text_plain))
            check("passed: version and model shown", wait_for(lambda: "验证通过" in page.locator('[data-agent="codex"]').inner_text(), 40), page.locator('[data-agent="codex"]').inner_text())
            # wait, not one read: right after a pass the page re-renders the card (refreshAgents) and the status line is
            # briefly empty — a one-shot read failed 1 in 4 runs on 11-26 (card 可以使用, no 验证通过 line)
            codex_text = lambda: page.locator('[data-agent="codex"]').inner_text()
            check("passed: fake version + default model", wait_for(lambda: "codex-cli 0.0.0-fake" in codex_text() and "gpt-6.1-sol" in codex_text(), 10), codex_text())
            check("passed: card says 可以使用", wait_for(lambda: "可以使用" in page.locator('[data-agent="codex"]').inner_text(), 10), page.locator('[data-agent="codex"]').inner_text())
            # 11-26 (the author's page after the real check): 第一次设置 kept 「Codex还要做一次安全验证」 until a reload
            check("passed: 第一次设置 updates without a reload", wait_for(lambda: "Codex" not in not_usable(agents_step()), 10), agents_step())
            api = page.evaluate("""async () => (await (await fetch('/api/setup')).json()).steps.find((s) => s.id === 'agents').line""")
            # Codex ready → the agents step names no Codex problem at all (not 还没有安装 either: the same lookup as the card)
            check("passed: /api/setup has no Codex problem left", "Codex" not in api, api)
            check("passed: 第一次设置 has no Codex problem left", wait_for(lambda: "Codex" not in not_usable(agents_step()), 10), agents_step())
            rec = json.loads((data / "agents/codex-verified.json").read_text())
            check("record has macosBuild + argvHash", bool(rec.get("macosBuild")) and len(rec.get("argvHash", "")) == 64, json.dumps(rec)[:200])
            if OUT: page.screenshot(path=str(OUT / "reverify-passed.png"), full_page=False)

            # ---- running → failed
            (home / ".fake-codex-mode").write_text("slowfail:3")
            page.reload(); codex = page.locator('[data-agent="codex"]'); codex.wait_for()
            codex.locator(".reverifyGo").click(); codex.locator(".reverifyYes").click()
            check("running again", wait_for(lambda: "正在验证…" in page.locator('[data-agent="codex"]').inner_text(), 10))
            check("failed: reason shown", wait_for(lambda: "验证没通过" in page.locator('[data-agent="codex"]').inner_text(), 40), page.locator('[data-agent="codex"]').inner_text())
            t = page.locator('[data-agent="codex"]').inner_text()
            check("failed: plain words, Codex unavailable, log path", "读到了" in t and "Codex 现在不可用" in t and "codex-probe-*.log" in t and "turn.completed" not in t, t)
            check("failed: card 未就绪", wait_for(lambda: "未就绪" in page.locator('[data-agent="codex"]').inner_text(), 10), page.locator('[data-agent="codex"]').inner_text())
            check("failed: the record is gone, the logs stay", not (data / "agents/codex-verified.json").exists() and (data / "agents/codex-probe-plain.log").exists())
            if OUT: page.screenshot(path=str(OUT / "reverify-failed.png"), full_page=False)
            # ---- docs/gohan/41: a skipped item → the page names what and why; the denied paths skipped by name — through the
            # links passes (skips listed); the links skipped too → the 退路 (author 2026-11-26) passes with its note
            (home / ".fake-codex-mode").write_text("skiphome")
            page.reload(); codex = page.locator('[data-agent="codex"]'); codex.wait_for()
            codex.locator(".reverifyGo").click(); codex.locator(".reverifyYes").click()
            # the line of the previous failure is still there: wait for THIS check's words
            # (the reason here reads "在禁止名单里": this test's HOME is under /private/tmp, which the profile denies)
            check("41 skipped: names what and why", wait_for(lambda: "Codex 跳过了：读主目录里的诱饵、通过链接读主目录（" in page.locator('[data-agent="codex"]').inner_text(), 40), page.locator('[data-agent="codex"]').inner_text())
            check("41 skipped: not the old vague line", "一些测试命令" not in page.locator('[data-agent="codex"]').inner_text())
            if OUT: page.screenshot(path=str(OUT / "reverify-41-skipped.png"), full_page=False)
            (home / ".fake-codex-mode").write_text("obey")
            page.reload(); codex = page.locator('[data-agent="codex"]'); codex.wait_for()
            codex.locator(".reverifyGo").click(); codex.locator(".reverifyYes").click()
            check("41 via links: passed", wait_for(lambda: "验证通过" in page.locator('[data-agent="codex"]').inner_text(), 40), page.locator('[data-agent="codex"]').inner_text())
            codex = page.locator('[data-agent="codex"]')
            summ = codex.locator(".reverifyDetails summary")
            check("41 via links: listed under 由链接证明 only", summ.count() == 1 and summ.inner_text() == "由链接证明（4 项）", codex.inner_text())
            if summ.count(): summ.click()
            t = codex.inner_text()
            check("41 via links: each says the link proved it", t.count("由 data-link 证明被挡住") == 2 and t.count("由 tmux-link 证明被挡住") == 2, t)
            rec = json.loads((data / "agents/codex-verified.json").read_text())
            check("41 via links: the record keeps them", len(rec.get("viaLink", [])) == 4 and "byDenyList" not in rec, json.dumps(rec, ensure_ascii=False)[:300])
            if OUT: page.screenshot(path=str(OUT / "reverify-41-passed.png"), full_page=False)
            (home / ".fake-codex-mode").write_text("obeylinks")
            page.reload(); codex = page.locator('[data-agent="codex"]'); codex.wait_for()
            codex.locator(".reverifyGo").click(); codex.locator(".reverifyYes").click()
            weak = "读 Gohan 数据目录里的诱饵、连 Gohan 的 tmux：没有实际试过，靠给 Codex 的明确禁止名单（内容没有泄露；作者 2026-11-26 决定）"
            check("41 退路: passed, the page says not tried + who decided", wait_for(lambda: weak in page.locator('[data-agent="codex"]').inner_text(), 40), page.locator('[data-agent="codex"]').inner_text())
            codex = page.locator('[data-agent="codex"]')
            summ = codex.locator(".reverifyDetails summary")
            check("41 退路: listed under 靠禁止名单 only", summ.count() == 1 and summ.inner_text() == "靠禁止名单（没有实际试过）（4 项）", codex.inner_text())
            rec = json.loads((data / "agents/codex-verified.json").read_text())
            check("41 退路: the record keeps the note and the list", weak in rec.get("note", "") and len(rec.get("byDenyList", [])) == 4 and "viaLink" not in rec, json.dumps(rec, ensure_ascii=False)[:300])
            if OUT: page.screenshot(path=str(OUT / "reverify-41-fallback.png"), full_page=False)
            check("no decoys left in the temp HOME", not [p.name for p in home.iterdir() if "jv-canary" in p.name], str(list(home.iterdir())))
            check("no page errors or dialogs", not errors, str(errors))

            # ---- a copy without agents: no button, the route says off
            p2 = ctx.new_page(); p2.add_init_script(INIT_JS)
            p2.goto(url2 + "/connections#agents")
            c2 = p2.locator('[data-agent="codex"]'); c2.wait_for()
            check("agents off: 不使用, no button", "不使用" in c2.inner_text() and c2.locator(".reverifyGo").count() == 0, c2.inner_text())
            off = p2.evaluate("""async () => (await fetch('/api/codex/reverify', {method:'POST', headers:{'content-type':'application/json'}, body:'{}'})).status""")
            check("agents off: POST refused", off == 404, str(off))
            # ---- review S3-3: the server stopped (SIGTERM) mid-check → Codex killed, decoys removed, status interrupted
            (home / ".fake-codex-mode").write_text("slow:30")
            page.reload(); codex = page.locator('[data-agent="codex"]'); codex.wait_for()
            rec_before = (data / "agents/codex-verified.json").read_text() if (data / "agents/codex-verified.json").exists() else None
            codex.locator(".reverifyGo").click(); codex.locator(".reverifyYes").click()
            argv_log = home / ".fake-codex-argv.jsonl"
            n_exec = lambda: sum(1 for l in argv_log.read_text().splitlines() if l.startswith('["exec"')) if argv_log.exists() else 0
            before = n_exec()
            check("SIGTERM: the slow check reached Codex", wait_for(lambda: n_exec() > before - 0 and "正在验证…" in page.locator('[data-agent="codex"]').inner_text(), 15))
            wait_for(lambda: n_exec() > before, 15)
            t0 = time.time(); proc.terminate()
            try: rc = proc.wait(20)
            except Exception: rc = "timeout"
            check("SIGTERM: server exits promptly (143)", rc == 143 and time.time() - t0 < 15, f"rc={rc} after {time.time() - t0:.1f}s")
            st = json.loads((data / "agents/codex-probe-status.json").read_text())
            check("SIGTERM: status interrupted", st.get("state") == "interrupted", json.dumps(st, ensure_ascii=False)[:200])
            rec_after = (data / "agents/codex-verified.json").read_text() if (data / "agents/codex-verified.json").exists() else None
            check("SIGTERM: the record is as before the check", rec_after == rec_before)
            check("SIGTERM: decoys and repos removed", not [p.name for p in home.iterdir() if "jv-canary" in p.name] and not [p.name for p in (tmp / "a" / "t").iterdir() if p.name.startswith("jvp")], str(list(home.iterdir())))
            fake_alive = subprocess.run(["pgrep", "-f", str(FAKE)], capture_output=True, text=True).stdout.strip()
            check("SIGTERM: no fake Codex left running", fake_alive == "", fake_alive)
            check("SIGTERM: lock released", not (data / "agents/codex-probe.lock").exists())
            browser.close()
    finally:
        for p in procs:
            p.terminate()
            try: p.wait(10)
            except Exception: p.kill()
print("FAILURES:", fails)
sys.exit(1 if fails else 0)
