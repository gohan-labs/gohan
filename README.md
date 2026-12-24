# Gohan

[简体中文](README.zh-CN.md)

Gohan is a personal assistant you talk to. It runs on your own Mac, in your browser, and uses AI accounts that you provide. You can just chat with it, and it keeps a diary and notes from what you said. When you ask, it can also look at your mail, calendar, documents and code projects.

**Status: early developer preview.** It is set up from a terminal, and setup on a clean Mac has not been tested from start to finish yet. The interface is in Chinese. See [Limits](#limits) before you install.

## What it does

The app has four parts. The names in brackets are the labels on screen.

- **Talk (对话)**: speak or type. Gohan answers out loud in Chinese or English. It can also chat with you in English for practice. Gohan's voice is AI-generated, not a human recording.
- **Ink (烂笔头)**: a diary and a small wiki, written each night from your conversations and from the projects you allow. You can edit it, undo a night, and export it as Markdown.
- **Tools (工具)**: search the web, read a web page or PDF, save documents as Markdown files, and, if you connect them, use Gmail, Google Calendar, Google Drive and Notion. Every mail and every calendar invitation needs your click on a confirmation card. For smaller things that can be undone, such as a private reminder, you can tell Gohan to stop asking.
- **Tasks (任务)**: ask Claude Code or Codex about a project on your Mac. Claude Code can also make changes in a separate copy, which you review and merge.

Only Talk and Ink are part of the basic setup. Everything else is optional.

## Requirements

- macOS. Other systems are not supported. Development happens on an Apple silicon Mac; Intel Macs are untested.
- Node.js 26. This is the version used in development and in CI; older versions are untested. To install it, download the macOS installer for version 26 from [nodejs.org](https://nodejs.org/) and open it. Then run `node -v` in Terminal: it should start with `v26.`. A Node 24 or older that came with another tool, or that you installed before, is not enough; install 26 over it.
- Xcode Command Line Tools (`xcode-select --install`). Gohan compiles small Swift helpers on your Mac, for example to store keys in the Keychain.
- A Chromium-based browser such as Chrome. The interface tests use Chromium; other browsers are untested.
- Optional: `tmux` for the terminal panel, and the Claude Code or Codex command-line tools for Tasks. Both are optional, and Codex is needed only for its own tasks and for reviews.

## Quick start

```sh
git clone https://github.com/gohan-labs/gohan.git
cd gohan
npm ci
npm run serve
```

Open <http://localhost:4321>. The first time, it takes you to the settings page (设置), where you paste your API keys. Then go back to 对话, allow the microphone, and say something.

The full steps, including the nightly diary, updating and removing Gohan, are in [docs/install.md](docs/install.md).

## Keys and cost

Gohan has no account and no server of its own. You bring your own keys, and **each provider bills you directly**.

| Key | Needed? | Used for |
|---|---|---|
| Anthropic API | Yes | Conversation, the nightly diary, web search |
| OpenAI API | Yes | Turning your speech into text |
| Azure AI Speech | Optional | A more natural voice. Without it, your system's own voice reads the replies |

- A Claude or ChatGPT subscription does not replace these API keys. Tasks work the other way round: they use the Claude Code or Codex login on your Mac, and only after you tick a box in settings. If your Claude Code is set up to use an API key, its tasks are billed to that API account, and Gohan asks you on a card each time before it starts. The Anthropic key you give Gohan itself is never passed to Claude Code.
- The nightly diary uses your Anthropic credit every night once you turn it on.
- Gohan has no overall spending limit. Set one in your provider accounts.

## Where your data goes

Conversations, the diary and settings are stored on your Mac, but Gohan is not offline: your speech goes to OpenAI, what you say and what Gohan looks up for you goes to Anthropic, and, if you use Azure, the replies it reads aloud go to Microsoft. Live captions on the practice page are off by default; if you turn them on, they use your browser's speech recognition, which in Chrome may send audio to Google.

- [docs/privacy.md](docs/privacy.md): what is read, where it is stored, who receives it and how to delete it
- [docs/security-model.md](docs/security-model.md): what protects your data, and the known limits

## Connecting other services

- **Google** (Gmail, Calendar, Drive): you create your own Google OAuth client. This project does not provide a shared one. See [docs/google-setup.md](docs/google-setup.md).
- **Notion**: paste a personal access token in settings.
- **Claude Code and Codex** (both optional): install and sign in to the command-line version, then, in settings, allow reading for a project and tick the box that lets Gohan use your subscriptions. To let Claude Code change files, or to have Codex read a project, also turn on 允许修改 (allow changes) for that project; this works only for Git projects. Using Codex only to review Claude Code's work does not need 允许修改. Codex is read-only and needs Apple silicon. When one agent has done its part and the other is to review it, Gohan tells you and waits: the review starts only when you click 「开始第二步」 (start step 2) on the Tasks page. Nothing starts by itself, also not after a restart.

## Limits

- Setup on a clean Mac has not been tested from start to finish.
- The interface is in Chinese. Replies can be Chinese or English.
- The text Gohan hears can be wrong, especially names, and its answers can be wrong. Read a confirmation card before you click it.
- There is no installer and no automatic update.
- Uploaded Word, Excel and PowerPoint files in Google Drive are listed but can't be read.
- Any program running as your macOS user can reach the files Gohan stores. Gohan is for one person on their own computer, not for a shared machine or a server.
- Gohan used to be called Jarvis. Some folders, Keychain entries and Git commits still use that name, for example `~/Documents/Jarvis`. This is expected; please don't rename them.

## Contributing

Bug reports are welcome. For now, pull requests are limited to small bug fixes; please open an issue before any larger change. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). Report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

Copyright 2026 The Gohan Authors. [Apache License 2.0](LICENSE). Fonts, models and other third-party material keep their own licenses, listed in [docs/third-party.md](docs/third-party.md).
