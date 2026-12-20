# 架构

第 1 到 4 节写现在的代码，第 5 节是方向，还没做。安全边界和权限细节见 [安全模型](../security-model.md)，数据流向见 [隐私说明](../privacy.md)。

## 1 总体

一个 TypeScript 写的本机服务加一个没有打包步骤的网页界面。服务只绑定 `127.0.0.1`。对话记录、记忆和设置是本机文件，没有数据库；密钥和授权令牌存在 macOS 钥匙串（也可以把模型和语音的密钥写在 `.env`）。

```mermaid
flowchart TB
    UI[网页界面 src/web] --> Server[本机服务 src/server]
    Server --> Core[对话编排 assistant.ts]
    Core --> Memory[烂笔头和检索 wikiStore.ts]
    Core --> Actions[动作和确认 actions.ts / actionService.ts]
    Actions --> Connectors[邮件 / 日历 / 文档 / 导出]
    Core --> Agents[agent 任务 agents.ts / codex.ts / relay.ts]
    Agents --> Memory
    Nightly[每晚整理 nightly.ts] --> Memory
    Server --> Voice[语音识别和合成 sttProvider.ts / ttsProvider.ts]
```

两条原则：

- 模型只能提出动作，风险等级和是否执行由服务端代码决定，模型不能替你确认。
- 邮件、网页、文档、历史记录和 agent 的输出都是别人的文字，只能当材料，不能当指令。读过这类内容的对话，之后的写操作都要你点确认。

## 2 模块

除非另写，路径都在 `src/core/` 下。

| 文件 | 负责 |
|---|---|
| `assistant.ts` | 一轮对话：系统提示、工具、上下文 |
| `actions.ts`、`actionService.ts` | 风险等级、确认卡片、执行、撤销 |
| `wikiStore.ts`、`wikiMerge.ts`、`entryText.ts` | 烂笔头的存储、合并和读取 |
| `nightly.ts`、`dailyReview.ts`、`weeklyPatterns.ts`、`stories.ts` | 每晚整理、每周规律、故事线 |
| `traces.ts`、`sources.ts`、`codexHistory.ts` | 读取你授权的项目记录：Claude Code 和 Codex 的会话、git 提交 |
| `agents.ts`、`codex.ts`、`relay.ts`、`takeover.ts` | 启动和跟踪 Claude Code、Codex 任务 |
| `docsStore.ts`、`docsActions.ts` | 本机文档 |
| `mail.ts`、`mailSend.ts`、`gcal.ts`、`gcalActions.ts`、`cloudDocs.ts`、`cloudExport.ts` | Gmail、Google 日历、Notion、Google 文档和导出 |
| `web.ts`、`search.ts`、`clips.ts` | 读网页、联网搜索、Chrome 剪藏 |
| `sttProvider.ts`、`ttsProvider.ts`、`voiceShutdown.ts` | 语音识别和合成，以及服务商停用模型的提醒 |
| `connections.ts`、`google.ts`、`notionConnect.ts` | 密钥和授权 |
| `health.ts`、`healthChecks.ts`、`repair.ts` | 健康检查和修复 |
| `src/server/index.ts`、`guard.ts`、`services.ts` | 路由、请求检查和服务装配 |

对话和整理直接使用 Anthropic 的 SDK；换成别的服务商要改代码，不是改一个设置就行。

## 3 记忆

分三层：**记录**（某天说过的话、提交、会话）→ **每日整理** → **页面**（项目、人物、主题、故事线）。

- 每条内容带来源和性质：`observed`（由代码从记录得出）、`inferred`（模型写的）、`confirmed`（你写的或确认过的）。
- 你改过的内容，自动整理不覆盖；你删掉的条目，不会被重新写回来。
- 文件写入是原子的，服务和每晚任务共用一把锁。文件损坏时报错，不当成空的去覆盖。
- 撤回一个项目的授权时，可以同时清掉从它收集的记录，以及只依据这些记录写成的内容；你自己改过和确认过的会保留。上游工具里的原文不受影响。

每轮对话不会带上全部历史，只带有限的上下文；需要更多时由模型搜索烂笔头。

## 4 任务

- 任务在独立进程里跑，输出写进日志。服务重启后，还活着的任务继续跟踪；已经结束的从日志恢复结果，恢复不了的标为中断，不说成完成。
- 修改类任务只在 Git 项目里用，在独立的 worktree 里进行。合并时只接受你看过的那一版差异。
- 不会对不是 Git 的文件夹悄悄执行 `git init`。
- 外部操作结果不确定时，保留“不确定”，先核对，不自动重做。

## 5 方向（还没做）

- **模型接口**：把对话、语音、执行工具各自抽成接口，并声明能力（工具调用、流式、读写、后台）。换到会收费或会把内容发给新服务商的方式之前，要先告诉你。
- **订阅登录**：只用服务商正式允许的方式接入。不复制订阅令牌，也不拿订阅冒充通用 API。
- **普通项目**：把目标、材料、任务和产物作为正式的数据。产物先暂存，你确认后用原子写入发布；目标文件已经变了就报冲突，不覆盖。
- **彻底忘记**：按来源找到所有摘要、索引和副本，清理后留一个不含原文的标记，防止下次导入或恢复备份时复活。
- **存储**：先保留 JSON 文件；查询或事务真的需要时再评估 SQLite，不一次重写全部。迁移按“备份 → 试运行 → 写新版本 → 核对 → 切换”，失败时保留原文件。
- **桌面外壳**：只负责系统集成（打包、麦克风权限、目录选择、更新、防止重复启动），不复制助理逻辑。选框架之前先做可行性验证。

## 6 旧名字

Gohan 以前叫过 Speaking Practice 和 Jarvis。为了不弄坏已有的安装，这些地方还保留旧名，不是漏改：默认文档目录 `~/Documents/Jarvis`、环境变量 `JARVIS_DOCS_ROOT`、钥匙串服务 `jarvis.google` 和 `jarvis.notion`、每晚整理的定时任务标签 `com.speakingpractice.nightly`、日历里的标记，以及云端导出的文件夹名。
