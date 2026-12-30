# Install Gohan

This guide sets up Gohan for one person on their own Mac. It takes a terminal and two API keys.

> **Not tested yet:** these steps were checked against the code and on the development Mac, but nobody has followed them from start to finish on a clean Mac. If a step fails, please open an issue.

Button names are given in Chinese, as they appear on screen, with the meaning in brackets.

## 1. What you need

| | Needed for |
|---|---|
| macOS | Everything. The optional calendar and app-usage helpers need macOS 14 or later. Moving a Gohan document to the Trash needs macOS 15 or later. Intel Macs are untested. |
| Node.js 26 | Everything. Download the macOS installer for version 26 from [nodejs.org](https://nodejs.org/) and open it, then check with `node -v` (it should start with `v26.`). A Node 24 or older that you already have is not enough. Older versions are untested. |
| Xcode Command Line Tools | Saving keys in the Keychain, Google, Notion, reading PDFs |
| Chrome or another Chromium-based browser | The interface. Other browsers are untested. |
| An [Anthropic API key](https://console.anthropic.com/settings/keys) | Conversation, the nightly diary, web search |
| An [OpenAI API key](https://platform.openai.com/api-keys) | Speech to text |
| Optional: an Azure AI Speech key and its region | A more natural voice for replies |
| Optional: [ripgrep](https://github.com/BurntSushi/ripgrep) (`brew install ripgrep`) | Practice with a code project: searching the project's code |

The API accounts need credit. A Claude or ChatGPT subscription is not enough. You pay each provider directly; set a spending limit with them, because Gohan has no overall limit.

Install the Command Line Tools if you don't have them:

```sh
xcode-select --install
```

## 2. Download and start

```sh
git clone https://github.com/gohan-labs/gohan.git
cd gohan
npm ci
npm run serve
```

Choose a folder you will keep. Your data is stored in `data/` inside it, and the scheduled jobs in step 4 remember its location.

Leave the terminal window open and go to <http://localhost:4321>. Only this Mac can open the page. To stop Gohan, press Ctrl-C in the terminal.

If port 4321 is in use, choose another: `PORT=4330 npm run serve`. To keep that choice, put it in `.env` (see below).

## 3. Add your keys

The first time, the page opens 设置 (Settings). Under AI 和语音 (AI and voice), paste the Anthropic and OpenAI keys. Gohan checks each key with a free request, then stores it in your macOS Keychain. The check can't tell whether the account has credit. macOS may ask you to allow Keychain access.

Then open 对话 (Talk), type a short message, and check that you get an answer. Next, turn on the microphone, allow access in the browser, and say something.

### Using a `.env` file instead

```sh
cp .env.example .env
```

Do this only if there is no `.env` yet, because the command would replace it. Fill in the keys and restart Gohan. A key in `.env` takes priority over the one in the Keychain, and can't be changed on the settings page. `.env` is a plain text file, so don't share it. The comments in `.env.example` explain the other options.

## 4. Optional: diary and automatic start

Nothing is scheduled until you turn it on. Both switches are in 设置 (Settings). The setup list in settings shows the nightly diary as optional; leaving it off does not count as a step still to do.

- **每晚帮你写日记 (nightly diary)**, under 记忆 (Memory): every day at 23:00, Gohan sends that day's conversations, and the records of projects you allowed, to Anthropic and writes the diary. It also catches up on missed days, up to 7 days back but not before the day you turned it on. This uses your API credit. Use 今晚先别写 (not tonight) to leave a day out. `npm run nightly -- --undo YYYY-MM-DD` takes back what one night wrote and keeps your own edits.
- **开机自动打开 Gohan (open at login)**, under 高级 (Advanced): starts Gohan at your next login and puts an icon on the Desktop. Turning it off also applies from the next login: it does not stop a Gohan that is already running.

The same from a terminal:

```sh
npm run nightly -- --install     # --status, --uninstall
npm run autostart -- --install   # --status, --restart, --uninstall
```

The terminal command for automatic start takes effect at once, so stop a Gohan that is already running first.

The jobs remember the full path of this folder and of the `node` program. If you move the folder, or your Node.js version manager changes that path, uninstall and install them again.

## 5. Optional: connect more

All of these are off until you set them up.

- **Google** (Gmail, Calendar, Drive): follow [google-setup.md](google-setup.md).
- **Notion**: create a personal access token at `notion.so/profile/integrations` and paste it under 连接的服务 (Connected services).
- **Claude Code** (optional): install the command-line version and sign in. The desktop app alone is not enough. If Claude Code uses an API key for tasks (you signed in with an API key, `ANTHROPIC_API_KEY` was set when Gohan started, or your organisation's managed settings set one), tasks are billed to that API account and Gohan asks on a card every time before it starts. Tasks ignore your own Claude Code settings files; 「接手」 in Terminal reads them. The Anthropic key in Gohan's settings or `.env` is never passed to Claude Code. Then give permission in settings, in three steps:
  1. Under 项目授权 (project permissions), turn on 提问时可以读取 (may read when asked) for a project.
  2. Under Claude Code 和 Codex, tick the box that lets Gohan use your subscriptions. Claude Code can now read that project.
  3. Only if you want Claude Code to change files, or Codex to read the project: turn on 允许修改 (allow changes) for that project and confirm. This one switch covers both, although its name mentions only changes. It exists only for Git projects.
- **Codex** (optional; only for Codex tasks and reviews): a Codex task that reads a project needs all three steps above, so a Git project too. Using Codex only to review what Claude Code did does not need step 3 (允许修改), and the project need not be a Git project: the reviewer reads only Gohan's copy of the result, never the project. Steps 1 and 2 are still needed. It also needs an Apple silicon Mac and the npm version of the command line tool, reachable at `~/.local/bin/codex`, signed in with ChatGPT. Gohan only uses it to read. Before first use, and after some updates, settings asks you to run a safety check, which makes two short runs on your ChatGPT subscription. During the check you may see files named `.jv-canary-...` in your home folder; they are [harmless and removed afterwards](security-model.md#coding-agents).
- **Terminal panel**: `brew install tmux`.
- **Chrome extension**, to send the page you are reading to Gohan: run `npm run chrome-clip` and follow the steps it prints.
- **Apple Calendar** in the nightly diary: run `npm run nightly -- --link-calendar` in Terminal and allow access. `--unlink-calendar` stops it.
- **App-usage record**: `npm run activity -- install` records which apps you use and for how long. Read [privacy.md](privacy.md) first. `npm run activity -- off` stops recording.
- **Practice with a code project**: set `REPO_PATH` in `.env` to a project folder to practise explaining it in English. Without it, this feature is off. It searches the code with ripgrep (`brew install ripgrep`); without the `rg` command it finds nothing and prints a warning in the terminal.

## 6. Check that it works

With Gohan running, in a second terminal in the same folder:

```sh
npm run doctor
```

If you started Gohan on another port with `PORT=…` on the command line, give the doctor the same port (`PORT=4330 npm run doctor`), or put `PORT` in `.env`. Otherwise it connects to port 4321. Before it sends your local session token, it checks, without the token, that the program on that port answers like Gohan; if not, it stops and reminds you of `PORT`. If you started Gohan with `SP_DATA_DIR=…`, run the doctor with the same `SP_DATA_DIR` too: it reads the session token from that folder.

It lists what is working and what needs attention. `npm run doctor -- --repair` shows possible repairs and asks before it does anything.

| Problem | Try |
|---|---|
| The key can't be saved | Install the Command Line Tools (step 1), or put the key in `.env` |
| No answer | Check the key, the account's credit, and that the account can use the default models |
| Gohan doesn't hear you | Check the browser's microphone permission, the chosen microphone, and the OpenAI key |
| The voice sounds robotic | Without an Azure key, the system voice is used. Add one in settings. |
| The page doesn't open | Is the terminal still running? Is another program using the port? |
| No diary in the morning | `npm run nightly -- --status`. The Mac must have been on at 23:00, or woken later. |

## 7. Update

Stop Gohan, then:

```sh
git pull
npm ci
npm run serve
```

If Gohan starts at login, don't run the last command; use `npm run autostart -- --restart`. There is no automatic update. Before updating, back up the `data/` folder and your documents folder.

## 8. Where things are stored

Conversations, the diary, settings and records are in `data/` inside the Gohan folder. Documents you save are in `~/Documents/Jarvis` unless you chose another folder; to store them somewhere else, set `JARVIS_DOCS_ROOT` in `.env`. Keys pasted in settings are in the macOS Keychain. The complete list is in [privacy.md](privacy.md#where-data-is-stored).

Jarvis is Gohan's old name. Please don't rename folders or Keychain entries that use it, or Gohan won't find them.

## 9. Remove Gohan

Don't start by deleting the Gohan folder. The commands that stop the background jobs need it, and copies of your projects outside it may hold changes you have not merged.

Follow the steps in [Deleting everything](privacy.md#deleting-everything), in that order. They also cover removing your data while keeping the program.
