"""团队文件夹 on 连接服务 (docs/gohan/16 §5, §13 B20 — S9; optional since F6, 2026-11-11): isolated server, a FAKE Drive (SP_FAKE_CLOUD), synthetic
project cards and a synthetic Claude Code project; no Google, no Keychain, no model, no sound. Removes everything on exit.
python3 tests/e2e/drive_folders_ui.py
Also checks two leftovers on the same pages: the hooks / MCP / allow-rule counts in 项目授权 (16 §13), and the relink hint
naming the Google items she added (S5). Real shared drives and real OAuth are only verifiable with her account.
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

TEAM, DOC = "fold_team_root01", "doc_root_000001"
FAKE = {"drive": {"files": [
    {"id": TEAM, "name": "设计团队资料", "markdown": "", "ownedByMe": False, "folder": True, "drive": "drv_team_000001"},
    {"id": "fold_team_sub0001", "name": "周会", "markdown": "", "ownedByMe": False, "folder": True, "parents": [TEAM], "drive": "drv_team_000001"},
    {"id": DOC, "name": "周报", "markdown": "本周上线。", "ownedByMe": False, "parents": [TEAM], "drive": "drv_team_000001"},
]}}
CARDS = """
import path from "node:path";
import { JsonWikiStore } from "__ROOT__/src/core/wikiStore.ts";
const w = new JsonWikiStore(path.join(process.argv[2], "wiki"));
for (const title of ["纸鹤", "灯塔"]) await w.upsertPage({ title, type: "project", origin: "test", summary: "合成的项目卡片", summarySources: [] }, "test fixture");
"""

def session(cc: Path, cwd: Path):
    d = cc / ("-" + str(cwd).strip("/").replace("/", "-").replace(".", "-"))
    d.mkdir(parents=True, exist_ok=True)
    (d / "s1.jsonl").write_text(json.dumps({"type": "user", "cwd": str(cwd), "timestamp": "2026-11-09T09:00:00Z", "message": {"content": "hi"}}, separators=(",", ":")) + "\n")

with tempfile.TemporaryDirectory(prefix="gohan-s9-", dir="/tmp") as tmp:
    tmp = Path(tmp).resolve()
    home, data, cc = tmp / "home", tmp / "data", tmp / "cc"
    app = home / "code" / "app"
    (app / ".git").mkdir(parents=True)
    (app / ".claude").mkdir()
    (app / ".claude/settings.json").write_text(json.dumps({"hooks": {"PreToolUse": [], "Stop": []}, "permissions": {"allow": ["Bash(ls)", "Read", "Grep"]}}))
    (app / ".mcp.json").write_text(json.dumps({"mcpServers": {"a": {}, "b": {}}}))
    session(cc, app)
    (data / "nightly").mkdir(parents=True)
    (data / "nightly/config.json").write_text('{"enabled":false}')
    fake = tmp / "fake-cloud.json"
    fake.write_text(json.dumps(FAKE))
    fx = tmp / "cards.mts"
    fx.write_text(CARDS.replace("__ROOT__", str(ROOT)))
    subprocess.run(["node", "--import", "tsx", str(fx), str(data)], cwd=ROOT, check=True)
    folders_file = data / "cloud/team-folders.json"
    folders = lambda: json.loads(folders_file.read_text()) if folders_file.exists() else []
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    env = {**os.environ, "HOME": str(home), "PORT": str(port), "SP_DATA_DIR": str(data), "CLAUDE_PROJECTS_DIR": str(cc), "SP_FAKE_CLOUD": str(fake),
           "SP_FAKE_PROVIDERS": "1", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0"}
    for key in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "AZURE_SPEECH_KEY", "AZURE_SPEECH_REGION", "TTS_PROVIDER", "REPO_PATH", "SP_FAKE_GMAIL", "JARVIS_DOCS_ROOT", "SP_FIRST_RUN"]:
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
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))

                page.goto(url + "/connections")
                card = page.locator("#teamFolders")
                card.wait_for(state="visible")
                check("团队文件夹默认折叠（21 §18）", card.locator("details.fold").count() == 1 and not card.locator("input[name=folder-link]").is_visible())
                card.locator("details.fold > summary").click()
                text = card.inner_text()
                check("团队文件夹卡片在云端硬盘连上时出现，写明可选", "团队文件夹" in text and "可选" in text, text)
                check("写明只用于绑定到维基里的项目页", "绑定到维基里的项目页（可选）：让项目页显示团队资料最近谁改了什么" in text and "项目卡片" not in text, text)
                check("写明不绑定也能搜索整个云端硬盘", "不绑定也能搜索整个云端硬盘" in text, text)
                check("团队文件夹部分不再说只看选定文件夹", "只看" not in text and "选定" not in text and "不是 Google 的限制" not in text, text)
                drive_text = page.locator('[data-google="drive"]').inner_text()
                check("云端硬盘卡片不再说只看选定文件夹", "只看选定文件夹" not in drive_text and "选定" not in drive_text and "Gohan 自己加的限制" not in drive_text, drive_text)
                check("云端硬盘卡片写明全部文件、包括共享云端硬盘", "全部文件" in drive_text and "共享云端硬盘" in drive_text and "表格" in drive_text and "PDF" in drive_text, drive_text)
                check("云端硬盘卡片仍写明上传的 Office 文件暂时读不了", "Word、Excel、PowerPoint" in drive_text and "暂时读不了" in drive_text, drive_text)

                link = card.locator("input[name=folder-link]")
                add = lambda v: (link.fill(v), card.locator("button[type=submit]").click(), page.wait_for_timeout(600))
                add("https://example.com/drive/folders/" + TEAM)
                alert = card.locator(".alert")
                check("不是云端硬盘的链接被拒绝", alert.is_visible() and "不像云端硬盘文件夹的链接" in alert.inner_text(), alert.inner_text())
                check("被拒的链接留在输入框里", link.input_value().startswith("https://example.com"), link.input_value())
                check("被拒时什么都没写", folders() == [])
                add(f"https://drive.google.com/open?id={DOC}")
                check("文档链接（不是文件夹）被拒绝", "不是文件夹" in card.locator(".alert").inner_text(), card.locator(".alert").inner_text())
                add(f"https://drive.google.com/drive/u/0/folders/{TEAM}")
                li = card.locator(f'li[data-folder="{TEAM}"]')
                check("粘贴文件夹链接后列出来，名字来自云端硬盘", li.count() == 1 and "设计团队资料" in li.inner_text() and "共享云端硬盘" in li.inner_text(), card.inner_text())
                f = folders()
                check("记录写进 team-folders.json（S8 读的格式）", len(f) == 1 and f[0]["id"] == TEAM and f[0]["driveId"] == "drv_team_000001" and f[0]["project"] is None and set(f[0]) == {"id", "name", "driveId", "project", "addedAt"}, f)
                check("输入框清空、状态写已绑定 1 个", link.input_value() == "" and "已绑定 1 个" in card.inner_text())
                add(TEAM)
                check("重复添加被拒绝", "已经选过了" in card.locator(".alert").inner_text() and len(folders()) == 1)

                opts = li.locator("select.bind option").all_inner_texts()
                check("可以绑定的是项目卡片", opts[0] == "不绑定" and {"纸鹤", "灯塔"} <= set(opts), opts)
                li.locator("select.bind").select_option(label="纸鹤")
                page.wait_for_timeout(500)
                slug = folders()[0]["project"]
                check("绑定写进记录", isinstance(slug, str) and slug, folders())
                status, r = page.request.post(url + "/api/drive/folders/bind", data={"id": TEAM, "project": "no-such-card"}).status, None
                check("服务器拒绝不存在的卡片", status == 400 and folders()[0]["project"] == slug, status)

                # the card is deleted outside this page: shown as gone, counted as not bound, never moved to another card
                (data / "wiki/pages" / f"{slug}.json").unlink()
                page.reload()
                page.locator("#teamFolders details.fold > summary").click()
                li = page.locator(f'#teamFolders li[data-folder="{TEAM}"]')
                li.wait_for()
                check("卡片不在了：写明“绑定的项目页已不存在”", "绑定的项目页已不存在" in li.inner_text(), li.inner_text())
                check("卡片不在了：下拉框显示不绑定，也没换绑", li.locator("select.bind").input_value() == "" and folders()[0]["project"] == slug, folders())
                j = page.request.get(url + "/api/drive/folders").json()
                check("接口里也当作没有绑定", j["folders"][0]["project"] is None and j["folders"][0]["projectMissing"] is True, j)

                page.set_viewport_size({"width": 390, "height": 844})
                page.wait_for_timeout(200)
                over = page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")
                check("手机宽度没有横向滚动", over <= 0, over)
                page.set_viewport_size({"width": 1440, "height": 900})

                li.locator("button", has_text="移除").click()
                page.wait_for_timeout(500)
                check("移除后记录清空、列表不见", folders() == [] and page.locator("#teamFolders li").count() == 0, folders())

                # 16 §13 (S4 leftover): hooks / plugins counts of the project's own Claude Code setup, in 项目授权
                proj = page.locator("#projects li").filter(has_text="app")
                pt = proj.inner_text()
                check("项目区显示钩子、MCP 插件、自动允许规则的数量，并说明 Gohan 不加载", "钩子 2 个" in pt and "MCP 插件 2 个" in pt and "自动允许规则 3 条" in pt and "不加载" in pt, pt)

                # S5 leftover: the relink hint names the items she added, not a fixed 日历和 Gmail
                page.route("**/api/google/status", lambda rt: rt.fulfill(json={"linked": True, "expiresInDays": 0, "ageDays": 7, "items": ["drive"], "linking": True}))
                page.route("**/api/google/relink", lambda rt: rt.fulfill(json={"started": True}))
                page.goto(url + "/")
                btn = page.locator("#hint button", has_text="去连接")
                btn.wait_for(timeout=10000)
                check("过期提示不再只说日历", "Google 的授权已过期" in page.locator("#hint").inner_text(), page.locator("#hint").inner_text())
                btn.click()
                page.wait_for_timeout(300)
                h = page.locator("#hint").inner_text()
                check("重新连接提示按已添加的项目说明", "勾选云端硬盘的方框" in h and "日历和 Gmail" not in h, h)
                check("没有页面错误", not errors, errors)
                browser.close()
        finally:
            proc.terminate()
            proc.wait(timeout=10)
    print("all passed" if not fails else f"{fails} failed")
    sys.exit(1 if fails else 0)
