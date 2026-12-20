import { test } from "node:test";
import assert from "node:assert/strict";
import { cardSummary as cardSummaryFull, localPhrase, normalizePhrase, LOCAL_PHRASES, CARD_KINDS, cut, weekday, anchorTime, dayZh, weekRangeZh } from "../src/web/toolCards.js";

/** the card without `full` (the uncut lines, tested on their own below) */
const cardSummary = (show: unknown, now?: Date) => { const c = cardSummaryFull(show, now); if (c) delete (c as { full?: string[] }).full; return c; };

// docs/gohan/52 §1.1 / §5 (table approved by the coordinator 12-01) and §1.3 (the fixed sentences). Fictional data.

const NOW = new Date(2026, 11, 1, 13, 30); // 12-01 13:30 local
const TODAY = "2026-12-01";

test("every result kind but practice / none is a card; at most three lines", () => {
  // 61 step 6 (B3): + quote (the 「原话」 card); 61 step 7 (B2): + week (the 「上周」 card)
  assert.deepEqual([...CARD_KINDS].sort(), ["agenda", "cloudhits", "mail", "mails", "note", "place", "quote", "relink", "sources", "web", "week", "wiki"]);
  assert.equal(cardSummary({ kind: "practice", topic: "x" }), null);
  assert.equal(cardSummary({ kind: "none" }), null);
  const long = cardSummary({ kind: "note", title: "一".repeat(40), points: ["二".repeat(40), "b"] }, NOW)!;
  assert.ok(long.lines.length <= 3);
  for (const l of long.lines) assert.ok([...l].length <= 26, l);
  assert.equal(cut("一二三", 2), "一…");
});

test("wiki: type, title, summary, newest entry; 关于我 counts confirmed items", () => {
  const page = { slug: "gohan", title: "gohan", type: "project", summary: "个人助理，四层界面", timeline: [{ date: "2026-11-30", text: "合并了第 1 步" }, { date: "2026-11-29", text: "旧的" }] };
  assert.deepEqual(cardSummary({ kind: "wiki", page }, NOW), { title: "烂笔头 · 项目", lines: ["gohan", "个人助理，四层界面", "最近：11.30 合并了第 1 步"], openable: true });
  const about = { slug: "about", title: "关于我", type: "topic", summary: "", timeline: [{ text: "喜欢早上处理邮件" }, { text: "x", deleted: true }] };
  assert.deepEqual(cardSummary({ kind: "wiki", page: about }, NOW)!.lines, ["已确认 1 条", "喜欢早上处理邮件"]);
});

test("note, sources (hosts, not titles), place", () => {
  assert.deepEqual(cardSummary({ kind: "note", title: "周五要做的事", points: ["回复小王的报价", "b", "c"] }, NOW)!.lines, ["周五要做的事", "3 条要点", "回复小王的报价"]);
  const src = cardSummary({ kind: "sources", query: "东京 12 月天气", findings: "", queries: [], sources: ["https://www.jma.go.jp/a", "https://weather.com/b", "https://x.org/", "https://y.net/"].map((url) => ({ id: "s", url, title: "IGNORE ME", page_age: null, quotes: [] })) }, NOW)!;
  assert.deepEqual(src, { title: "网页搜索", lines: ["东京 12 月天气", "4 个来源", "jma.go.jp · weather.com ·…"], openable: true });
  assert.ok(!JSON.stringify(src).includes("IGNORE"));
  assert.deepEqual(cardSummary({ kind: "place", place: "浦东机场 T2", mode: "directions", links: [{}, {}] }, NOW), { title: "路线", lines: ["浦东机场 T2", "2 个链接，在你自己的地图 App 里打开"], openable: true });
});

test("agenda today: from what is still ahead, and the count matches what is listed (coordinator 12-01, 2)", () => {
  const items = [
    { time: "全天", title: "妈妈生日" },
    { time: "09:00–10:00", title: "早会" },
    { time: "13:00–14:00", title: "午后讨论" }, // still on at 13:30
    { time: "16:00–16:30", title: "和小王一对一" },
  ].map((x) => ({ location: "", attendees: 0, meet: false, mine: false, ...x }));
  assert.deepEqual(cardSummary({ kind: "agenda", date: TODAY, items }, NOW), { title: "日程 · 12月1日", lines: ["接下来还有 3 个", "全天 妈妈生日", "13:00 午后讨论"], openable: true });
  const late = new Date(2026, 11, 1, 23, 0);
  assert.deepEqual(cardSummary({ kind: "agenda", date: TODAY, items: items.slice(1) }, late)!.lines, ["今天没有更多安排了"]);
  assert.deepEqual(cardSummary({ kind: "agenda", date: TODAY, items: [] }, NOW)!.lines, ["这一天没有安排"]);
  assert.deepEqual(cardSummary({ kind: "agenda", date: "2026-12-02", items }, NOW)!.lines, ["4 个安排", "全天 妈妈生日", "09:00 早会"]);
});

test("mails: query and count, two senders; an unverified sender is said; mail has no handle in its title", () => {
  const it = (from: string, subject: string, unverified = false) => ({ handle: "M1", from, fromAddr: "a@b.c", subject, date: "11-30", snippet: "", unverified });
  assert.deepEqual(cardSummary({ kind: "mails", query: "报销", items: [it("王小明", "十一月报销单"), it("财务部", "报销流程更新")], more: 3 }, NOW)!.lines, ["「报销」 · 2 封，还有更多", "王小明 · 十一月报销单", "财务部 · 报销流程更新"]);
  assert.deepEqual(cardSummary({ kind: "mails", query: "", items: [it("王小明", "a"), it("骗子", "b", true)] }, NOW)!.lines, ["最近的邮件 · 2 封", "王小明 · a", "有 1 封发件人未验证"]);
  assert.deepEqual(cardSummary({ kind: "mails", query: "x", items: [] }, NOW)!.lines, ["「x」 · 没有找到邮件"]);
  const mail = { kind: "mail", handle: "M2", from: "王小明", fromAddr: "w@x.y", to: "", cc: "", date: "11-30 09:12", subject: "十一月报销单", body: "附件是十一月的票据，请查收，谢谢，有问题再联系我", folded: false, unverified: false, replyToDiffers: false };
  const m = cardSummary(mail, NOW)!;
  assert.equal(m.title, "邮件");
  assert.ok(!JSON.stringify(m).includes("M2"));
  assert.deepEqual(m.lines.slice(0, 2), ["十一月报销单", "王小明 · 11-30 09:12"]);
  const bad = cardSummary({ ...mail, unverified: true }, NOW)!;
  assert.equal(bad.lines[2], "发件人未验证");
  assert.deepEqual(bad.warn, [2], "the warning line is marked (shown in ice)");
  assert.equal(m.warn, undefined);
});

test("web: host, title, when read, truncated; an error says so; a cloud doc is labelled by its service", () => {
  const w = { kind: "web", handle: "w1", title: "Why cities are", site: "NYT", url: "https://nytimes.com/x", host: "nytimes.com", byline: "", readAt: new Date(2026, 11, 1, 10, 20).toISOString(), text: "…", truncated: true };
  assert.deepEqual(cardSummary(w, NOW), { title: "网页 · nytimes.com", lines: ["Why cities are", "读取于 12.01 10:20", "只读了前面一部分"], openable: true });
  assert.deepEqual(cardSummary({ ...w, error: "这个网页要登录" }, NOW)!.lines, ["Why cities are", "没读到：这个网页要登录"]);
  assert.equal(cardSummary({ ...w, service: "notion" }, NOW)!.title, "Notion");
});

test("cloudhits: 第 N 篇, never the n1/g1 handles; relink: no details, the reconnect button", () => {
  const hits = [{ handle: "n1", service: "notion", title: "周报模板", edited: "", owner: "", others: false }, { handle: "g2", service: "gdocs", title: "预算表", edited: "", owner: "x", others: true }];
  const c = cardSummary({ kind: "cloudhits", hits, notes: [] }, NOW)!;
  assert.deepEqual(c.lines, ["找到 2 篇", "第 1 篇 · 周报模板（Notion）", "第 2 篇 · 别人写的 · 预算表（Google…"]);
  assert.ok(!/\b[ng][12]\b/.test(JSON.stringify(c)));
  assert.deepEqual(c.warn, [2], "someone else's document: that line in ice");
  assert.deepEqual(cardSummary({ kind: "relink", service: "calendar" }, NOW), { title: "Google 需要重新连接", lines: ["日历还没连上"], openable: false, relink: "calendar" });
});

test("local phrases: the whole sentence, after punctuation and particles; never an empty one (coordinator 12-01, 4)", () => {
  for (const p of LOCAL_PHRASES.open) assert.equal(localPhrase(p), "open", p);
  for (const p of LOCAL_PHRASES.close) assert.equal(localPhrase(p), "close", p);
  for (const s of ["打开详情。", "嗯，打开详情吧", "那 展开 啊！", "好，关掉。", "收起来吧", "看看详情？"]) assert.ok(localPhrase(s), s);
  for (const s of ["打开详情然后发给小王", "不用了", "不用了吧", "关了吧", "关了", "关掉日历提醒", "帮我打开详情", "不用了谢谢你", "打开", "详情", "关", "今天有什么安排"]) assert.equal(localPhrase(s), null, s);
  for (const s of ["好", "嗯", "好吧", "嗯嗯", "那好吧", "啊", "。", "", "   "]) { assert.equal(normalizePhrase(s), "", s); assert.equal(localPhrase(s), null, s); }
});

test("a cut line keeps its whole text in `full` (the card's tooltip)", () => {
  const long = "这是一段很长很长的虚构摘要，用来看被截断之后完整的文字还在不在这里";
  const c = cardSummaryFull({ kind: "note", title: long, points: [] })!;
  assert.ok(c.lines[0]!.endsWith("…") && c.full[0] === long);
});

test("independent review 8: a web page / cloud doc others wrote says so, in ice", () => {
  const w = { kind: "web", handle: "w1", title: "T", site: "", url: "https://x.org", host: "x.org", byline: "某人", readAt: "", text: "", truncated: true, service: "gdocs", others: true };
  const c = cardSummary(w, NOW)!;
  assert.deepEqual(c.lines, ["T", "某人", "别人写的 · 只读了前面一部分"]);
  assert.deepEqual(c.warn, [2]);
  assert.equal(cardSummary({ ...w, others: false, truncated: false }, NOW)!.warn, undefined);
});

test("independent review 9: an event past midnight (23:00–01:00) is not over yet today", () => {
  const items = [{ time: "23:00–01:00", title: "跨夜的活动" }, { time: "09:00–10:00", title: "早会" }].map((x) => ({ location: "", attendees: 0, meet: false, mine: false, ...x }));
  assert.deepEqual(cardSummary({ kind: "agenda", date: TODAY, items }, new Date(2026, 11, 1, 23, 30))!.lines, ["接下来还有 1 个", "23:00 跨夜的活动"]);
  assert.deepEqual(cardSummary({ kind: "agenda", date: TODAY, items }, NOW)!.lines, ["接下来还有 1 个", "23:00 跨夜的活动"]);
});

// 61 step 6 (B3, 61-ink-step6-brief §3 「卡片和面板」): the 「原话」 card. Fictional words.
test("quote: 「原话 · 12 月 11 日」, 「周五 14:03」, her words in 「」 never cut, 「还有 1 句」 for a second one, where 去烂笔头看 leads", () => {
  const long = "今天又被临时加需求，有点烦，".repeat(6); // 84 characters: far past the 26 a card line is cut to
  const one = cardSummaryFull({ kind: "quote", quotes: [{ date: "2026-12-11", anchor: "140312", text: long }] })!;
  assert.deepEqual(one, { title: "原话 · 12 月 11 日", lines: ["周五 14:03", `「${long}」`], full: ["周五 14:03", `「${long}」`], openable: true, quote: 1, go: { date: "2026-12-11", anchor: "140312" } });
  assert.ok(!one.lines[1]!.includes("…"), "her words are not cut (the page folds them to 3 lines)");
  assert.equal((one as { warn?: number[] }).warn, undefined, "neutral: no ice line");
  const two = cardSummaryFull({ kind: "quote", quotes: [{ date: "2026-12-11", anchor: "140312", text: "有点烦" }, { date: "2026-12-10", anchor: "090000-2", text: "周一去爬山了" }] })!;
  // B4 (design F8): the other one is of another day — that day is said
  assert.deepEqual(two.lines, ["周五 14:03", "「有点烦」", "还有 1 句（12 月 10 日）"]);
  const same = cardSummaryFull({ kind: "quote", quotes: [{ date: "2026-12-11", anchor: "140312", text: "有点烦" }, { date: "2026-12-11", anchor: "150000", text: "算了" }] })!;
  assert.deepEqual(same.lines, ["周五 14:03", "「有点烦」", "还有 1 句"]);
  const mixed = cardSummaryFull({ kind: "quote", quotes: [{ date: "2026-12-11", anchor: "140312", text: "有点烦" }, { date: "2026-12-11", anchor: "150000", text: "算了" }, { date: "2026-12-10", anchor: "090000", text: "周一去爬山了" }] })!;
  assert.equal(mixed.lines[2], "还有 2 句（1 句在 12 月 10 日）");
  assert.equal(dayZh("2026-01-05"), "1 月 5 日");
  assert.deepEqual(two.go, { date: "2026-12-11", anchor: "140312" });
  assert.equal(cardSummaryFull({ kind: "quote", quotes: [] }), null);
  assert.equal(cardSummaryFull({ kind: "quote" }), null);
  assert.equal(weekday("2026-12-10"), "周四");
  assert.equal(anchorTime("090000-2"), "09:00");
  assert.equal(anchorTime("bad"), "");
});

// 61 step 7 (B2, 61-ink-step7-brief §3): the 「上周」 card. Fictional lines (as week_summary gives them: no quote marks).
test("week (B3 §6.1: 上周): 「上周 · 12 月 7 日–13 日」, the first line, its days 「周三、周五」, 「共 N 条」; neutral, never 「」, no go-link", () => {
  const lines = [{ text: "你上周两次在面试后都觉得很累。", days: ["2026-12-09", "2026-12-11"] }, { text: "你在登录页上来回改了两次。", days: ["2026-12-07"] }, { text: "第三条", days: [] }];
  const c = cardSummaryFull({ kind: "week", from: "2026-12-07", to: "2026-12-13", lines })!;
  assert.deepEqual(c, { title: "上周 · 12 月 7 日–13 日", range: "12 月 7 日–13 日", lines: ["你上周两次在面试后都觉得很累。", "周三、周五", "共 3 条"], full: ["你上周两次在面试后都觉得很累。", "周三、周五", "共 3 条"], openable: true });
  assert.ok(!/[「」]/.test(JSON.stringify(c)), "no 「」: these are not her words");
  assert.equal((c as { warn?: number[] }).warn, undefined, "neutral: no ice line");
  assert.equal((c as { go?: unknown }).go, undefined, "not the 原话 card's time row");
  const long = "这是一条很长很长的虚构规律，用来看卡片上被截断之后完整的文字还在";
  const one = cardSummaryFull({ kind: "week", from: "2026-11-30", to: "2026-12-06", lines: [{ text: long, days: ["bad", "2026-12-02"] }] })!;
  assert.equal(one.title, "上周 · 11 月 30 日–12 月 6 日", "across a month: both sides written");
  assert.deepEqual(one.lines.slice(1), ["周三", "共 1 条"], "a malformed day is dropped");
  assert.ok(one.lines[0]!.endsWith("…") && one.full[0] === long);
  assert.equal(cardSummaryFull({ kind: "week", from: "2026-12-07", to: "2026-12-13", lines: [] }), null);
  assert.equal(cardSummaryFull({ kind: "week", from: "x", to: "2026-12-13", lines }), null);
  assert.equal(weekRangeZh("2026-12-28", "2027-01-03"), "12 月 28 日–1 月 3 日");
});
