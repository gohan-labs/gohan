// The first-time setup checklist (docs/gohan/21 §5.1, §21; reordered by layer in docs/gohan/47 §1.1, author 11-27):
// two required steps — the keys, a first sentence — then the optional ones: the nightly diary (optional since 70 A10,
// author 12-29: the docs say it is optional, and it spends API credit) and the mood choice in the same group, then the
// layers (工具: Google; 任务: Claude Code and Codex, the projects). Pure — the server gathers the facts, the 设置 page and
// the home page show the result. Nothing here grants anything. Only the required steps count toward 「还差 N 步」.

export type SetupStepId = "keys" | "nightly" | "talk" | "agents" | "google" | "projects" | "memory";
/** core = the two required steps, the optional nightly diary and the optional mood choice that belongs with it; tools / tasks = the layers */
export type SetupGroup = "core" | "tools" | "tasks";
export interface SetupFacts {
  /** the required keys that aren't connected yet (labels) */
  missingKeys: string[];
  /** 47 §1.1: the nightly switch is on (config enabled) AND its scheduled job is really there (the plist exists) */
  nightly: { enabled: boolean; installed: boolean };
  /** 47 §1.1: at least one user turn in the conversation records of today or earlier (firstWords.ts) */
  spoken: boolean;
  agents: { id: string; label: string; state: string }[];
  subscription: boolean;
  googleLinked: boolean;
  /** a 授权方式 is on record (the first 「确认」 was made) */
  policy: boolean;
  /** HER projects found on this Mac — not Gohan's own code, not a forbidden folder (21 §23.3 S2-1) */
  projects: number;
  /** she chose 「以后再说」 for the projects */
  later: boolean;
  /** 30 ui plan U7 (author 11-24): whether the home page may show mood and life was chosen yet — false adds an optional step */
  homeMoodAsked?: boolean;
}
export interface SetupStep { id: SetupStepId; group: SetupGroup; title: string; done: boolean; optional: boolean; later?: boolean; line: string; note?: string; action: string; href: string }
export interface SetupState { steps: SetupStep[]; remaining: number; complete: boolean }

export function setupSteps(f: SetupFacts): SetupState {
  const keysDone = !f.missingKeys.length;
  const nightlyDone = f.nightly.enabled && f.nightly.installed;
  // a data copy doesn't use the agents ("off"): nothing to set up there
  const notReady = f.agents.filter((a) => a.state !== "ready" && a.state !== "off");
  const agentsDone = !notReady.length;
  const projectsDone = f.policy || f.projects === 0;
  const steps: SetupStep[] = [
    { id: "keys", group: "core", title: "连上你的 AI 账号", done: keysDone, optional: false, action: "去连接", href: "#keys",
      line: keysDone ? "已连好，Gohan 能听、能想、也能说了"
        : `Gohan 用你自己的 AI 账号来听懂你的话、想回答、再读给你听。还需要连接：${f.missingKeys.join("、")}。Claude、ChatGPT 的会员不能代替这里的密钥。` },
    { id: "talk", group: "core", title: "和 Gohan 说第一句话", done: f.spoken, optional: false, action: "去说一句", href: "/",
      line: f.spoken ? "已经说过了" : "回到首页，点一下麦克风，随便说一句，比如“今天有点累”。打开了每晚写日记的话，说过的话当晚会写进日记。" },
    // 70 A10 (author 12-29): optional — after the required steps, not counted in 「还差 N 步」
    { id: "nightly", group: "core", title: "每晚帮你写日记（可选）", done: nightlyDone, optional: true, action: "去打开", href: "#memory",
      line: nightlyDone ? "开着，每天晚上 11 点写"
        : "每天晚上 11 点，把你当天说过的话整理到「烂笔头」，第二天就能翻看。会用一点你的 AI 额度。不开也照样能用。" },
  ];
  // U7: optional, a jump only (the switch lives in 记忆); not chosen = not shown on the home page
  if (f.homeMoodAsked === false) steps.push({ id: "memory", group: "core", title: "烂笔头首页要不要显示心情（可选）", done: false, optional: true, action: "去选", href: "#memory",
    line: "选一下「烂笔头」首页要不要显示你自己说过的心情和生活里的事。不显示也照样会记下来；没选之前先不显示。" });
  steps.push(
    { id: "google", group: "tools", title: "Google（可选）", done: f.googleLinked, optional: true, action: "去连接", href: "#google",
      line: f.googleLinked ? "已连接" : "连上以后，Gohan 能帮你看邮件、日程和云端硬盘里的文件，可以只选其中几项。不连也照样能用。" },
    { id: "agents", group: "tasks", title: "Claude Code 和 Codex（可选）", done: agentsDone, optional: true, action: "查看", href: "#agents",
      line: agentsDone ? "两个都能用"
        : `想让 Gohan 在电脑上替你动手做事、改代码时才需要；只聊天、写日记的话不用管。现在还不能用：${notReady.map((a) => a.label).join("、")}。`,
      // the subscription tick is NOT part of this step (5.1): only a pointer to where it lives
      // optional and risky (21 §23.3 S2-5, gohan-bc 11-11 revision of 5.1): said as a choice, never as a to-do
      ...(f.subscription ? {} : { note: "可选：要让 Gohan 用你的 Claude、ChatGPT 订阅来做事，需要你自己在「Claude Code 和 Codex」里勾选同意。" }) },
    { id: "projects", group: "tasks", title: "选 Gohan 能看的项目（可选）", done: projectsDone, optional: true, action: "去选", href: "#projects",
      ...(!projectsDone && f.later ? { later: true } : {}),
      line: projectsDone ? (f.policy ? "已选好" : "这台电脑上没有找到你的项目（Gohan 自己的程序不算）") : f.later
        ? "以后再说：现在 Gohan 一个项目也不看，每晚写日记也不会用到项目。"
        : "你在这台电脑上有自己的项目文件夹的话，可以选哪些让 Gohan 看，点一次「确认」。" },
  );
  const remaining = steps.filter((s) => !s.optional && !s.done && !s.later).length;
  return { steps, remaining, complete: remaining === 0 };
}
