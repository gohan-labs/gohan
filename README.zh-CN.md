# Gohan

[English](README.md)

Gohan 是一个可以用说话来用的个人助理。它运行在你自己的 Mac 上，在浏览器里打开，用的是你自己提供的 AI 账号。你可以只跟它聊天，它会把你说过的话整理成日记和笔记。你提出要求时，它也能看你的邮件、日程、文档和代码项目。

**现状：早期开发者预览版。** 要用终端安装，还没有在一台全新的 Mac 上从头到尾走通过。安装前请先看[限制](#限制)。

## 能做什么

界面分四块：

- **对话**：说话或打字，Gohan 用中文或英文出声回答，也可以陪你用英文聊天练口语。Gohan 的声音由 AI 生成，不是真人录音。
- **烂笔头**：日记和一个小型维基，每晚根据你的对话和你允许的项目写成。可以修改、撤回某一晚写的内容，也可以导出成 Markdown。
- **工具**：搜索网页、读网页和 PDF、把文档存成 Markdown 文件。连接以后，还能用 Gmail、Google 日历、Google 云端硬盘和 Notion。每封邮件、每个邀请别人的日程，都要你在确认卡片上点一下才会发出。只给自己的提醒这类能撤销的小事，可以选以后不再问。
- **任务**：让 Claude Code 或 Codex 回答你电脑上某个项目的问题。Claude Code 还可以在一份单独的副本里改文件，由你看过再合并。

基本设置只包括“对话”和“烂笔头”，其他都是可选的。

## 需要什么

- macOS，不支持其他系统。开发用的是 Apple 芯片的 Mac，没有在 Intel Mac 上测过。
- Node.js 26。开发和 CI 都用这个版本，没有测过更旧的版本。安装方法：到 [nodejs.org](https://nodejs.org/) 下载 26 版的 macOS 安装包，打开安装。装完在“终端”里运行 `node -v`，显示 `v26.` 开头就对了。别的工具带的、或者以前装的 Node 24 及更早版本不行，要装 26 把它换掉。
- Xcode 命令行工具（`xcode-select --install`）。Gohan 会在你的 Mac 上编译几个 Swift 小程序，比如用来把密钥存进钥匙串。
- Chrome 等基于 Chromium 的浏览器。界面测试用的是 Chromium，没有测过其他浏览器。
- 可选：终端面板需要 `tmux`；“任务”需要命令行版的 Claude Code 或 Codex。两者都是可选的，Codex 只在它自己的任务和审查里用。

## 快速开始

```sh
git clone https://github.com/gohan-labs/gohan.git
cd gohan
npm ci
npm run serve
```

打开 <http://localhost:4321>。第一次会进入“设置”页，在那里粘贴你的 API 密钥。然后回到“对话”，允许使用麦克风，说一句话试试。

完整步骤见 [docs/install.md](docs/install.md)（英文），包括每晚写日记、更新和卸载。

## 密钥和费用

Gohan 没有自己的账号，也没有自己的服务器。密钥由你提供，**费用由各家服务商直接向你收取**。

| 密钥 | 是否必需 | 用途 |
|---|---|---|
| Anthropic API | 必需 | 对话、每晚写日记、网页搜索 |
| OpenAI API | 必需 | 把你说的话转成文字 |
| Azure 语音 | 可选 | 更自然的朗读声音。不填就用系统自带的声音 |

- Claude、ChatGPT 的会员不能代替这些 API 密钥。“任务”则相反：它用你电脑上 Claude Code 或 Codex 的登录，而且要你先在设置里勾选同意。如果你的 Claude Code 设成用 API 密钥，它的任务就按 API 用量计费，Gohan 每次开始前都会先在卡片上问你。你填给 Gohan 自己用的 Anthropic 密钥不会交给 Claude Code。
- 打开“每晚写日记”以后，每晚都会用你的 Anthropic 额度。
- Gohan 没有总的花费上限，请在服务商的账号里自己设置。

## 数据去哪里

对话、日记和设置存在你的 Mac 上，但 Gohan 不是离线软件：你的语音会发给 OpenAI；你说的内容和 Gohan 替你查到的内容会发给 Anthropic；用 Azure 朗读时，要读的回复会发给微软。练习页的实时字幕默认关；打开后会用浏览器自带的语音识别，在 Chrome 里，声音可能会发给 Google。

- [docs/privacy.md](docs/privacy.md)：读什么、存在哪里、发给谁、怎么删除
- [docs/security-model.md](docs/security-model.md)：怎么保护你的数据，有哪些已知限制

## 连接其他服务

- **Google**（Gmail、日历、云端硬盘）：要你自己建一个 Google OAuth 客户端，本项目不提供共用的。步骤见 [docs/google-setup.md](docs/google-setup.md)（英文）。
- **Notion**：在设置里粘贴个人访问令牌。
- **Claude Code 和 Codex**（都是可选的）：安装并登录命令行版，再到设置里允许读取某个项目，并勾选同意 Gohan 使用你的订阅。要让 Claude Code 改文件，或者要让 Codex 读项目，还要打开这个项目的“允许修改”，只限 Git 项目。只让 Codex 审查 Claude Code 做的结果，不需要打开“允许修改”。Codex 只能读，而且需要 Apple 芯片。一个助手做完、要交给另一个审的时候，Gohan 会告诉你并停下等你：你在任务页点「开始第二步」，审查才开始。什么都不会自己开始，重启后也一样。

## 限制

- 还没有在全新的 Mac 上从头到尾走通安装。
- 界面是中文的。回复可以是中文或英文。
- Gohan 可能听错，尤其是人名和专有名词；回答也可能有错。点确认卡片之前请先看清楚。
- 没有安装包，也不会自动更新。
- 上传到 Google 云端硬盘的 Word、Excel、PowerPoint 文件会列出来，但读不了。
- 用你的 macOS 账号运行的任何程序，都能读到 Gohan 存的文件。Gohan 是给一个人在自己电脑上用的，不适合共用的电脑或服务器。
- Gohan 以前叫 Jarvis。有些文件夹、钥匙串条目和 Git 提交还在用这个名字，例如 `~/Documents/Jarvis`。这是正常的，请不要改名。

## 参与贡献

欢迎报告问题。目前只接受小的 bug 修复 PR，大一点的改动请先开 issue。见 [CONTRIBUTING.md](CONTRIBUTING.md) 和[行为准则](CODE_OF_CONDUCT.md)（都是英文）。安全问题请按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可证

Copyright 2026 The Gohan Authors。[Apache License 2.0](LICENSE)。字体、模型等第三方材料沿用各自的许可证，见 [docs/third-party.md](docs/third-party.md)。
