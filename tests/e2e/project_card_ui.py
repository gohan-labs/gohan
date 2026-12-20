"""S6 project cards on /wiki (docs/gohan/16 §4.3, §13 B13): isolated server, synthetic HOME and data, an invented
project replayed over two nights, no keys, no Keychain, no model, no sound. Removes everything on exit.
python3 tests/e2e/project_card_ui.py [screenshot-dir]
"""
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tests/e2e"))
from sim_audio import SILENCE_JS  # noqa: E402

SHOTS = sys.argv[1] if len(sys.argv) > 1 else None
if SHOTS: os.makedirs(SHOTS, exist_ok=True)
fails = 0
def check(name, ok, detail=""):
    global fails
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" — {detail}"))
    fails += 0 if ok else 1

P = urllib.parse.quote("纸鹤")
OVERFLOW = "document.documentElement.scrollWidth > innerWidth + 1"

with tempfile.TemporaryDirectory(prefix="gohan-card-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data = tmp / "home", tmp / "data"
    (home / "Documents").mkdir(parents=True)
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    subprocess.run(["npx", "tsx", "tests/e2e/fixture_project_card.ts", str(data)], cwd=ROOT, check=True, capture_output=True)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(tmp / "cc"),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_CLOUD", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN"]:
        env.pop(key, None)
    log_path = tmp / "server.log"
    with log_path.open("w") as log:
        proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=log, stderr=log)
        try:
            for _ in range(200):
                if proc.poll() is not None:
                    raise RuntimeError("Server failed: " + log_path.read_text())
                try:
                    urllib.request.urlopen(url + "/wiki", timeout=1)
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
                page.on("console", lambda m: m.type == "error" and errors.append(m.text))

                # home: the project card shows its goal and how many things wait
                page.goto(url + "/wiki"); page.wait_for_selector("#side a.pagecard")
                card = page.locator(f"#side a.pagecard[href='#/p/{P}']")
                check("首页：项目卡片显示目标", "目标：做一个离线优先的记账应用" in (card.text_content() or ""), card.text_content())
                check("首页：项目卡片显示待处理件数", "2 件等你处理" in (card.text_content() or ""), card.text_content())

                api_before = page.request.get(url + f"/api/wiki/page?slug={P}").json()
                seen_before = api_before.get("lastSeenAt")
                page.goto(url + f"/wiki#/p/{P}"); page.wait_for_selector("#goal")
                check("卡片：目标", "做一个离线优先的记账应用" in page.text_content("#goal"))
                check("卡片：现状带更新日期", "冲突改用合并策略" in page.text_content("#summary") and page.locator(".leadhead:has-text('更新于')").count() == 1)
                head = page.text_content("#changes") or ""
                check("最近变化：从上次看过之后算", "上次看过之后" in head, head)
                changes = [t.strip() for t in page.locator(".entry.change .text").all_text_contents()]
                check("最近变化：只有第二晚的内容", sorted(changes) == sorted(["冲突合并策略实现了", "现状更新：冲突改用合并策略，原型可用", "新的待处理：确认合并策略的边界情况"]), changes)
                check("最近变化：写明谁改的", page.locator(".entry.change .src:has-text('助理整理')").count() == 3)
                check("等我处理：两件，带来源", page.locator("#view .card.pending .row").count() == 2 and page.locator("#view .card.pending .row .src").count() == 2)
                check("故事线：共享记录的故事线", page.locator("#view a:has-text('纸鹤的同步')").count() == 1)
                if SHOTS: page.screenshot(path=f"{SHOTS}/card-desktop.png", full_page=True)

                # 来源可点回: a chip in 最近变化 → the stored original record
                page.locator(".entry.change .srcbtn").first.click()
                page.wait_for_selector(".tracebox")
                tb = page.text_content(".tracebox") or ""
                check("来源可点回：最近变化里的来源打开原始记录", "merge strategy" in tb or "合并策略" in tb, tb[:80])
                page.locator("#view .card.pending .srcbtn").first.click()
                page.wait_for_selector("#view .card.pending .tracebox")
                check("来源可点回：待处理的来源打开原始记录", len((page.text_content("#view .card.pending .tracebox") or "").strip()) > 10)
                page.locator("#goal + .src .srcbtn").first.click()
                page.wait_for_selector("#goal + .src + .tracebox")
                check("来源可点回：目标的来源打开原始记录", "离线优先" in (page.text_content("#goal + .src + .tracebox") or ""))

                after = page.request.get(url + f"/api/wiki/page?slug={P}").json()
                check("打开卡片后记下 lastSeenAt", after.get("lastSeenAt") and after["lastSeenAt"] != seen_before, after.get("lastSeenAt"))
                check("看一眼不算编辑：updated_at 不变", after["updated_at"] == api_before["updated_at"])

                # close one: it leaves 等我处理; the visit keeps its 最近变化 list; undo brings it back
                page.locator("#view .card.pending .row:has-text('确认合并策略') [data-op='done']").click()
                page.wait_for_selector("#view .card.pending .row:has-text('确认合并策略')", state="detached")
                check("处理好了：从等我处理里移走", page.locator("#view .card.pending .row:has-text('确认合并策略')").count() == 0)
                check("同一次打开里最近变化不清空", page.locator(".entry.change").count() == 3)
                page.click("#toastUndo")
                page.wait_for_selector("#view .card.pending .row:has-text('确认合并策略')")
                check("撤销：重新出现在等我处理", page.locator("#view .card.pending .row").count() == 2)

                # the author's goal wins
                page.click("#goal"); page.keyboard.press("Meta+A"); page.keyboard.type("离线优先的家庭记账"); page.keyboard.press("Enter")
                page.wait_for_selector("#goal:has-text('家庭记账')")
                g = page.request.get(url + f"/api/wiki/page?slug={P}").json()
                check("改目标：保存为作者的", g.get("goal") == "离线优先的家庭记账" and g.get("goalUserEdited") is True, g.get("goal"))

                # next visit: nothing new since
                page.goto(url + "/wiki"); page.wait_for_selector("#side a.pagecard")
                page.goto(url + f"/wiki#/p/{P}"); page.wait_for_selector("#goal")
                check("再次打开：最近变化为暂无", page.locator(".entry.change").count() == 0 and "暂无" in (page.text_content("#changes + .timeline") or ""))

                # an old page: every new field reads 暂无
                page.goto(url + "/wiki#/p/" + urllib.parse.quote("旧项目")); page.wait_for_selector("#goal")
                check("旧页：目标暂无", "暂无" in page.text_content("#goal"))
                check("旧页：最近 7 天、最近变化暂无", "最近 7 天" in page.text_content("#changes") and page.locator(".entry.change").count() == 0)
                check("旧页：等我处理暂无", page.locator("#view .card.pending").count() == 0 and "暂无" in (page.text_content("#pendingHead + div") or ""))
                check("旧页：原来的经历还在", page.locator(".entry:not(.change) .text:has-text('很久以前的一条')").count() == 1)

                # a topic page: no card
                page.goto(url + "/wiki#/p/" + urllib.parse.quote("一个主题")); page.wait_for_selector("#summary")
                check("主题页：没有项目卡片", page.locator("#goal").count() == 0 and page.locator("#changes").count() == 0)

                for (w, h, tag) in [(1280, 900, "desktop"), (768, 1000, "tablet"), (390, 844, "phone")]:
                    page.set_viewport_size({"width": w, "height": h})
                    page.goto(url + f"/wiki#/p/{P}"); page.wait_for_selector("#goal"); time.sleep(.3)
                    check(f"{tag}：不横向溢出", not page.evaluate(OVERFLOW))
                    if SHOTS: page.screenshot(path=f"{SHOTS}/card-{tag}.png", full_page=True)
                check("没有页面错误", not errors, errors)
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)

print("ALL PASS" if not fails else f"{fails} FAILED")
sys.exit(1 if fails else 0)
