"""The assistant page leaves room for the conversation at any window size. Added when a 1280×720 window showed 5 px of the
kept line, and a shorter one none, while the three-size UI checks passed: they looked at buttons and sideways overflow.
A real page on an isolated server; the listening state is painted directly, so nothing starts talking.
  python3 tests/e2e/assistant_layout.py <out-dir>"""
import os, socket, subprocess, sys, tempfile, time
from pathlib import Path
from playwright.sync_api import sync_playwright
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from sim_audio import INIT_JS
ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
LONG = "好，接着讲。很多年后，老人走了。镇上的人都以为灯塔会就此熄灭。可是那天傍晚，海边的人抬头一看，灯又亮了。点灯的是当年那个最常陪老人爬上去的孩子，他已经长大了，" * 2
# 601–900 wide was missing, and that is the author's narrow window: the header broke into single characters (2026-11-09)
SIZES = [(1000, 570), (1000, 607), (1280, 720), (1366, 768), (1440, 900), (1000, 800), (1920, 1080), (390, 844), (647, 763), (681, 763), (768, 1024), (900, 700), (901, 800), (1100, 800)]
DOUBLED = "请把408215这六个数字念一遍。" * 2
fails = []
def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + (f" ({detail})" if detail else ""), flush=True)
    if not ok: fails.append(name)
with tempfile.TemporaryDirectory(prefix="gohan-layout-", dir="/tmp") as tmp:
    with socket.socket() as s: s.bind(("127.0.0.1", 0)); port = s.getsockname()[1]
    env = {**os.environ, "PORT": str(port), "SP_DATA_DIR": f"{tmp}/data", "CLAUDE_PROJECTS_DIR": f"{tmp}/n", "REPO_PATH": f"{tmp}/m", "ANTHROPIC_API_KEY": "disabled-for-test", "OPENAI_API_KEY": "disabled-for-test", "SP_AGENTS": "0", "SP_GOOGLE": "0", "SP_MAIL": "0", "JARVIS_DOCS_ROOT": f"{tmp}/docs"}
    os.makedirs(f"{tmp}/data")
    srv = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(40):
            try:
                with socket.create_connection(("127.0.0.1", port), 0.5): break
            except OSError: time.sleep(0.5)
        with sync_playwright() as pw:
            b = pw.chromium.launch(args=["--mute-audio"])
            for w, h in SIZES:
                p = b.new_context(viewport={"width": w, "height": h}).new_page(); p.add_init_script(INIT_JS)
                p.goto(f"http://127.0.0.1:{port}/?debug"); p.wait_for_timeout(900)
                p.evaluate("""(t) => { const q = (i) => document.getElementById(i); document.body.dataset.state = 'listening'; q('cLabel').textContent = '你 · 正在说'; q('cPrev').textContent = '助理：' + t; q('cPrev').classList.add('long');
                  q('cText').className = ''; q('cText').innerHTML = '<span class="caret"></span>'; q('startBtn').hidden = true; q('doneBtn').hidden = false; }""", LONG)
                p.wait_for_timeout(700)  # the dial's own transition settles
                r = p.evaluate("""() => { const R = (i) => { const r = document.getElementById(i).getBoundingClientRect(); return { top: r.top, bottom: r.bottom, h: r.height }; };
                  return { core: R('core'), center: R('center'), prev: R('cPrev'), label: R('cLabel'), text: R('cText'), done: R('doneBtn'), sw: document.documentElement.scrollWidth }; }""")
                tag = f"{w}×{h}"
                check(f"{tag}: both lines of the kept reply are visible", r["prev"]["h"] >= 45, f"{r['prev']['h']:.0f} px")
                check(f"{tag}: the dial doesn't cover the conversation", r["core"]["bottom"] <= r["center"]["top"] + 1, f"{r['core']['bottom']:.0f} / {r['center']['top']:.0f}")
                check(f"{tag}: the conversation fits its area", r["text"]["bottom"] <= r["center"]["bottom"] + 1 and r["text"]["h"] >= 40, f"text {r['text']['bottom']:.0f} / area {r['center']['bottom']:.0f}")
                check(f"{tag}: the conversation clears the buttons", r["text"]["bottom"] <= r["done"]["top"], f"{r['text']['bottom']:.0f} / {r['done']['top']:.0f}")
                check(f"{tag}: no sideways scroll", r["sw"] <= w + 1)
                # the header in every state: one line each, nothing moves when 停止 or the longer labels come and go
                # (49: the links moved to the shared left rail; the header keeps 停止, the state, the 只说/看文字 toggle and the clock)
                hdr = p.evaluate("""() => { const q = (i) => document.getElementById(i), nav = document.querySelector('header .hud'), links = [...nav.querySelectorAll('#viewToggle button')], trail = document.querySelector('header .trail');
                  const out = []; for (const [label, idle] of [['● 待命', true], ['● LISTENING · 正在听', true], ['● THINKING · 正在想', false], ['● SPEAKING · 正在说', false]]) { q('stateLabel').textContent = label; q('stopBtn').hidden = idle;
                    const n = nav.getBoundingClientRect(); out.push({ lefts: links.map((a) => Math.round(a.getBoundingClientRect().left)), tallest: Math.max(...links.map((a) => a.getBoundingClientRect().height), q('stopBtn').getBoundingClientRect().height), navLeft: n.left, navRight: n.right, trailRight: trail.getBoundingClientRect().right }); }
                  return out; }""")
                check(f"{tag}: header labels stay on one line", max(x["tallest"] for x in hdr) < 36, f"{max(x['tallest'] for x in hdr):.0f} px")
                check(f"{tag}: header fits beside the title", all(x["navLeft"] >= x["trailRight"] and x["navRight"] <= w for x in hdr), f"{hdr[-1]['trailRight']:.0f} / {hdr[-1]['navLeft']:.0f} / {hdr[-1]['navRight']:.0f}")
                check(f"{tag}: links don't move between states", all(x["lefts"] == hdr[0]["lefts"] for x in hdr), str([x["lefts"][0] for x in hdr]))
                inp = p.evaluate("""() => { const q = (i) => document.getElementById(i), at = () => Math.round(q('typeInput').getBoundingClientRect().left); q('startBtn').hidden = true; q('doneBtn').hidden = false; const a = at(); q('doneBtn').hidden = true; return [a, at()]; }""")
                check(f"{tag}: the text field doesn't move when 发送 goes", inp[0] == inp[1], str(inp))
                # what happened to the author's transcript: the second line was cut in half
                fit = p.evaluate("""(t) => { const el = document.getElementById('cText'); window.__as.setLastReply('下午好，我在。'); window.__as.center('你', t); return { size: el.className, scroll: el.scrollHeight, client: el.clientHeight, text: el.textContent }; }""", DOUBLED)
                check(f"{tag}: a two-line transcript isn't cut off", fit["text"] == DOUBLED and (fit["scroll"] <= fit["client"] + 1 or "l" in fit["size"]), f"{fit['scroll']} / {fit['client']} class '{fit['size']}'")
                p.screenshot(path=str(OUT / f"{w}x{h}.png")); p.context.close()
            b.close()
    finally:
        srv.terminate()
print("ALL PASS" if not fails else f"FAILED: {len(fails)}")
sys.exit(1 if fails else 0)
