// RFC-007 §6 — THE FIXED MAP from apps and kinds of websites to the baseline buckets. Code, changed
// only by a commit, so week-over-week numbers stay comparable. First match wins. Bundle ids checked on
// the author's Mac (`defaults read …/Info CFBundleIdentifier`).

export const JOB_BUCKETS = ["查", "记", "约", "写", "回"] as const;
export const BUCKETS = [...JOB_BUCKETS, "邮件", "别的助手", "Jarvis", "编程", "会议", "其他", "其他网站", "Chrome 未分类", "系统"] as const;
export type Bucket = (typeof BUCKETS)[number];

export const CHROME = "com.google.Chrome";
/** Chrome itself and its installed web apps (`com.google.Chrome.app.<id>` — the name carries a site, never stored). */
export const isChrome = (id: string) => id === CHROME || id.startsWith(CHROME + ".app.");

/** System UI that can be in front but isn't "an app the author opened" (review R12). */
export const SYSTEM_UI = new Set([
  "com.apple.finder", "com.apple.loginwindow", "com.apple.ScreenSaver.Engine", "com.apple.SecurityAgent",
  "com.apple.UserNotificationCenter", "com.apple.systempreferences", "com.apple.Spotlight", "com.apple.dock",
  "com.apple.controlcenter", "com.apple.notificationcenterui", "com.apple.coreservices.uiagent",
]);

const APPS: [Bucket, string[]][] = [
  ["约", ["com.apple.iCal", "com.flexibits.fantastical2.mac"]],
  ["记", ["com.apple.Notes", "com.apple.reminders", "notion.id", "md.obsidian", "net.shinyfrog.bear"]],
  ["回", ["com.tencent.xinWeChat", "net.whatsapp.WhatsApp", "com.apple.MobileSMS", "com.tinyspeck.slackmacgap", "ru.keepcoder.Telegram", "com.hnc.Discord"]],
  ["邮件", ["com.apple.mail", "com.microsoft.Outlook"]],
  ["写", ["com.apple.iWork.Pages", "com.microsoft.Word", "com.apple.TextEdit"]],
  ["查", ["com.apple.Maps", "com.apple.Dictionary"]],
  ["别的助手", ["com.openai.chat", "com.openai.codex", "com.anthropic.claudefordesktop"]],
  ["编程", ["com.apple.Terminal", "com.googlecode.iterm2", "com.microsoft.VSCode", "com.apple.dt.Xcode", "com.todesktop.230313mzl4w4u92"]],
  ["会议", ["us.zoom.xos", "com.microsoft.teams2", "com.microsoft.teams", "com.apple.FaceTime"]],
];
const APP_INDEX = new Map(APPS.flatMap(([b, ids]) => ids.map((id) => [id, b] as const)));

export function classifyApp(id: string): Bucket {
  if (SYSTEM_UI.has(id)) return "系统";
  return APP_INDEX.get(id) ?? "其他";
}

// Sites: a host rule matches the exact host or a dot-bounded subdomain (notion.so, www.notion.so — never
// notion.so.evil.com); `google.*` style rules match a registrable google domain; `path` is a prefix.
interface SiteRule { bucket: Bucket; host: string | RegExp; path?: string }
const GOOGLE = /^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/;
const SITES: SiteRule[] = [
  { bucket: "约", host: "calendar.google.com" },
  { bucket: "约", host: "outlook.live.com", path: "/calendar" },
  { bucket: "约", host: "outlook.office.com", path: "/calendar" },
  { bucket: "约", host: "calendly.com" },
  { bucket: "记", host: "notion.so" },
  { bucket: "记", host: "keep.google.com" },
  { bucket: "回", host: "web.whatsapp.com" },
  { bucket: "回", host: "web.wechat.com" },
  { bucket: "回", host: "app.slack.com" },
  { bucket: "回", host: "discord.com" },
  { bucket: "邮件", host: "mail.google.com" },
  { bucket: "邮件", host: "outlook.live.com", path: "/mail" },
  { bucket: "邮件", host: "outlook.office.com", path: "/mail" },
  { bucket: "写", host: "docs.google.com", path: "/document" },
  { bucket: "写", host: "word.cloud.microsoft" },
  { bucket: "查", host: GOOGLE, path: "/search" },
  { bucket: "查", host: GOOGLE, path: "/maps" },
  { bucket: "查", host: "maps.google.com" },
  { bucket: "查", host: "bing.com", path: "/search" },
  { bucket: "查", host: "baidu.com", path: "/s" },
  { bucket: "查", host: "duckduckgo.com" },
  { bucket: "查", host: "wikipedia.org" },
  { bucket: "查", host: "linkedin.com" },
  { bucket: "查", host: "indeed.com" },
  { bucket: "查", host: /^(www\.)?glassdoor\.[a-z.]+$/ },
  { bucket: "查", host: "stackoverflow.com" },
  { bucket: "别的助手", host: "chatgpt.com" },
  { bucket: "别的助手", host: "claude.ai" },
  { bucket: "别的助手", host: "perplexity.ai" },
  { bucket: "别的助手", host: "gemini.google.com" },
  { bucket: "编程", host: "github.com" },
  { bucket: "会议", host: "meet.google.com" },
  { bucket: "会议", host: "teams.microsoft.com" },
  { bucket: "会议", host: "zoom.us" },
];

const hostMatches = (host: string, rule: string | RegExp) =>
  typeof rule === "string" ? host === rule || host.endsWith("." + rule) : rule.test(host);

/** A URL → its bucket, in memory only. The URL itself is never stored (§5). */
export function classifySite(raw: string, jarvisPort = 4321): Bucket {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "其他网站";
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "其他网站";
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  if ((host === "localhost" || host === "127.0.0.1") && u.port === String(jarvisPort)) return "Jarvis";
  const p = u.pathname;
  for (const r of SITES) {
    if (!hostMatches(host, r.host)) continue;
    if (r.path && !(p === r.path || p.startsWith(r.path + "/"))) continue;
    return r.bucket;
  }
  return "其他网站";
}
