# Privacy: what Gohan reads, stores and sends

This page describes what the code does today. We went through the source to write it; if you find something missing, please report it. It is not a legal privacy policy: Gohan is software you run on your own Mac, with your own accounts and keys.

**In short**

- There is no Gohan server and no account. We found no analytics or crash reporting in the code.
- Your files stay on your Mac, but Gohan is not offline. Talking to it sends text to Anthropic and, by default, audio to OpenAI. Other services receive data when you connect or use them.
- Live captions on the practice page are off by default. If you turn them on, your browser's speech recognition listens too; in Chrome this can send audio to Google. Ordinary conversation on the main page never uses it. See [Voice](#voice).
- Most local data is plain, unencrypted files. Anyone who can use your macOS account can read them.
- What each provider keeps, and for how long, is decided by that provider and your agreement with it.

Some folder and Keychain names still say "Jarvis", an earlier name of this project. They are part of Gohan.

## Who receives what

| Recipient | What is sent | When | Credentials |
| --- | --- | --- | --- |
| Anthropic API | Your words, recent turns of the conversation, what you asked Gohan to remember about you, and the results of the tools used in that turn (diary pages, mail, calendar, documents, web pages, project records, results of agent tasks). Also, with every turn: the titles of your memory pages (projects, topics, people and so on) and of up to 30 of your documents, the folder name of each project Gohan found and whether you allowed it, your practice topics if you set up project practice, the names of pages or records it cannot read, up to 8 current warnings from the health check (for example a broken record, the nightly diary, Google, Notion, Codex or the voice service not working), and the date, time and time zone. Also with every turn: up to 20 of your own sentences from today's other conversations, at most 1,500 characters in all. Only your words, never Gohan's replies, as they were written to the log (secrets masked as described under [Conversations](#conversations)). They are read when the conversation starts and sent again with each of its turns; if the conversation goes on past midnight, they are read again for the new day | Every conversation turn | Your API key |
| Anthropic API | The records collected for a day, and the diary and pages they change | Each night, only after you turn on the nightly diary; also when you run it yourself | Your API key |
| Anthropic API (web search) | A short search query. The conversation is not included | When Gohan searches the web | Your API key |
| Anthropic API (project practice) | Excerpts of the project you configured, and your answers | When you build or practise a project topic | Your API key |
| OpenAI API | The recording of each spoken turn, language hints, and in project practice a list of terms from that project | When you speak | Your API key |
| Your browser's speech recognition vendor | Microphone audio, handled by the browser and not by Gohan | Only on the practice page while it is listening, and only after you turn on live captions (实时字幕) there | None |
| Microsoft Azure Speech | The text Gohan says aloud | Each spoken reply, if Azure is set up | Your key |
| OpenAI API (speech) | The text Gohan says aloud | Only if you set `TTS_PROVIDER=openai` | Your API key |
| Google | Calendar, Gmail and Drive requests | Only after you connect Google, for the items you add | Your own OAuth client and sign-in |
| Notion | Searches, page reads and exported documents | Only after you connect Notion | Your token |
| Websites | A normal page request from your Mac, so the site sees your IP address | When Gohan reads a link you gave or one from search results | No cookies |
| Anthropic, through Claude Code | Your request, and the project files Claude Code reads. When it reviews Codex's work: your request and Codex's full result | When you give Claude Code a task, or when you start the step in which it reviews Codex | How Claude Code signs in on your Mac: your subscription, or an API key (then billed to that API account, after you tick it on the card). If `ANTHROPIC_BASE_URL` was set when Gohan started, the requests go to that address |
| OpenAI, through Codex | Your request, and the project files Codex reads. When it reviews Claude Code's work: your request and Claude Code's full result | When you give Codex a task or a task in which it reviews Claude Code, or run its check | Your ChatGPT login |

The server can send a second model request with the same content when the first one has not started answering after 6 seconds. In a conversation the second one goes to a different model by default. Both go to Anthropic, and both may be billed.

If `ANTHROPIC_BASE_URL` was set when Gohan started, all the Anthropic API requests in the table (conversation, nightly diary, web search, project practice) go to that address instead of Anthropic, with your API key and their content. See [security-model.md](security-model.md).

When you paste a key on the settings page, Gohan makes one small request to that provider to check it. The Anthropic key is always checked at `api.anthropic.com`, even when `ANTHROPIC_BASE_URL` is set. If Notion is connected, Gohan also checks the connection from time to time.

## Where data is stored

Unless you set `SP_DATA_DIR`, everything is in the `data/` folder inside the Gohan checkout. It is excluded from git.

| Data | Place |
| --- | --- |
| API keys pasted on the settings page, Google and Notion sign-ins | macOS Keychain, under `gohan.providers`, `jarvis.google`, `jarvis.notion` |
| API keys you put in `.env` yourself | `.env`, in plain text |
| The parts of the Google OAuth client file you chose that Gohan uses: the client ID, the client secret if the file has one, and Google's sign-in addresses | `data/google/client.json`, in plain text. Saved from the settings page, it is readable only by your macOS user; a file you copy there yourself keeps whatever permissions it has |
| Conversations | `data/assistant/` |
| Diary, project pages, collected records | `data/wiki/`, `data/nightly/`, `data/marks/` |
| Project practice, including copies of the prompts sent | `data/projects/` |
| Agent tasks, logs and results | `data/agents/` |
| Google account details and calendar records, mail drafts and send records | `data/google/`, `data/mail/` |
| Search queries, web reading counts, extension pairing | `data/search/`, `data/web/` |
| Export records | `data/cloud/` |
| Action log | `data/actions/` |
| Usage counts and voice measurements | `data/usage/`, `data/voice-diag/`, `data/vad-logs/` |
| App usage and page use time | `data/activity/` |
| Your documents and readable copies of mail drafts | `~/Documents/Jarvis/`, or the folder in `JARVIS_DOCS_ROOT`. If your Documents folder syncs to iCloud, so do these. `~/Jarvis/` instead, only if Documents could not be used and you chose that folder on the page |
| Document index and earlier versions | `data/docs-index/` |
| Separate copies of projects for change tasks | `~/Library/Application Support/Jarvis/worktrees/`. Each copy also has a branch named `jarvis/<task id>` in your own repository. Both are removed when you merge or discard the change in Gohan |
| The installed browser extension | `~/Library/Application Support/Jarvis/chrome-clip/` |
| Background jobs you turned on | `~/Library/LaunchAgents/`, and the icon 打开 Gohan on the Desktop |
| Session id, unsent text, microphone choice, the live captions switch and view settings | Your browser's storage for the Gohan page |

Some files are created so that only your macOS user can read them. Not all are: conversation logs, for example, use the system's default permissions. None are encrypted by Gohan. FileVault is worth turning on.

## Voice

**Microphone.** Off until you start a conversation and the browser has your permission. Detecting when you speak happens on your Mac, with a model that runs in the page.

**Transcription.** Each spoken turn is sent to OpenAI as a recording. The default model is `gpt-transcribe`.

**Live captions on the practice page.** Off by default. The switch is 实时字幕 in the microphone row, next to 对话模式, and your choice is kept in that browser. While it is on and the practice page is listening, the browser's built-in speech recognition runs too. It shows your words as you speak, lights up the line you are reading aloud, and helps tell whether you have finished. The browser decides where the audio goes; in Chrome it is normally processed on Google's servers. Turning it off stops it at once. While it is off, conversation mode (对话模式) waits about one second longer before it ends your turn. The switch only appears in browsers that have this feature. If you turn it off in one tab, other open tabs follow. If the browser's recognition keeps failing, Gohan turns captions off on that page and says so. Ordinary conversation on the main page never uses the browser's speech recognition; practice opened inside the main page follows this same switch.

**Saved recordings.** Gohan does not save recordings by default. If you set `SP_KEEP_STT_AUDIO=1`, each successfully transcribed turn is saved as audio, with its transcript, in `data/stt-audio/`. Saving stops at about 200 recordings. They are never deleted automatically, so delete the folder when you are done.

**Measurements.** Gohan always keeps timing and volume numbers about voice turns in `data/voice-diag/`. The practice page also writes a trace for each turn to `data/vad-logs/`: timing, volume, the step you were on, and, when live captions are on, how long the browser's draft was and whether it seemed to stop mid-sentence. Neither holds what you said. Neither is sent anywhere, and neither is deleted automatically.

**Speaking.** With an Azure key, reply text goes to Azure. Without one, your browser or system voice is used. Some browser voices are themselves online services; that is up to the browser.

## Conversations

Everything you say or type, and every reply, is written to one file per day in `data/assistant/`. Gohan first tries to mask passwords, keys and similar secrets in your words, in the log and in what it sends. This works by pattern and will miss things. Links found in your words (up to 10 per message) are also sent as a separate numbered list, the first 90 characters of each. That list stays in the conversation's history, so it is sent again with every later turn of the conversation. In this list a user name and password inside a link (`user:pass@`) are removed, and query values that look like tokens or have names such as `token`, `key` or `signature` are replaced with `***`. Your own words, as sent and as written to the log, get the same treatment: in each link, `user:pass@` is masked and those query values become `***`. The list is sent even for a link that Gohan will then refuse to read. When Gohan reads the link, it uses the original link stored on your Mac, not the masked one.

These files are kept until you delete them. There is no button for it yet: delete the files for the days you want gone. Files are named by the UTC date, so one of your days can be spread over two files. Deleting one does not remove diary text already written from it.

## The nightly diary

Off until you turn it on. When on, a background job runs at about 23:00, or after the Mac wakes. It collects the day's records and sends them to Anthropic with your API key to write a diary page and update project pages. If the job was missed or failed on earlier days, it catches up on up to 7 of them, but not on days before you turned the diary on. A weekly summary of patterns is included unless you turn off 每周找规律 (find weekly patterns) in settings, under 记忆 (Memory).

It can use:

- your Gohan conversations, practice, notes and answers
- for projects where you allowed memory: Claude Code and Codex conversations, git history and Gohan tasks
- calendar events, if you linked a calendar. Notes are read only for events you organised, and only if you turn that on
- names of changed files and who changed them in Drive folders you added. These are written into the diary by code and not sent to the model

Before records are stored, Gohan tries to remove secrets, email addresses, phone numbers and some postal addresses. This is pattern matching, not a guarantee.

You can keep a day out of the diary (「今晚先别写」). The conversation of that day is still in `data/assistant/`.

To turn it off, use the settings page or `npm run nightly -- --uninstall`. To take back one night, run `npm run nightly -- --undo YYYY-MM-DD`; your own edits stay, and a copy of what was removed goes to `data/wiki/trash/`. Deleted pages also go to that folder first. Delete files there to remove them for good.

## Claude Code and Codex history

To show you a list of projects, Gohan looks in `~/.claude/projects` and `~/.codex/sessions` on this Mac. It does this **before you have allowed any project**. It reads parts of the files, and sometimes a whole file, to find each project's folder and dates. These files are read on your Mac, but part of what it finds leaves it: the folder name of each project found, and whether you allowed it, go to Anthropic with every conversation turn.

The content of a project's history is used only after you allow that project:

- **Reading** lets Gohan use it when you ask about the project. What it reads then goes to Anthropic.
- **Memory** lets the nightly job collect it. It has its own switch. If you have never set it, it follows the reading permission. Allowing a project for good from a card in a conversation allows reading only.
- **All projects** also covers projects that appear later.

Your home folder itself, Desktop, Documents and Downloads as a whole, system folders, hidden folders such as `~/.ssh`, and Gohan's own data are refused as projects.

When you take back a project's permission, you can also have what was collected from it removed. Text you edited or confirmed stays. The original Claude Code and Codex files are never changed.

## Agent tasks

There are three permissions, and all are off at first:

1. Allow **reading** for the project.
2. Tick the box that lets Gohan use your **subscriptions**. With these two, Claude Code can read the project.
3. Turn on 「允许修改」 (allow changes) for the project and confirm. This is needed before Claude Code can change files **and** before Codex can read the project. It exists only for Git projects.

The tool can read files in that project and send them to its provider. Your request is sent with the same masking as your words in a conversation: secrets by pattern, and in links, `user:pass@` and token-like query values become `***`. This holds for a single task and for both steps of a review. Gohan also puts the messages of the project's last 25 git commits into the request, after trying to mask secrets in them. Some secret files are blocked by name. See [security-model.md](security-model.md).

When a task you started from a conversation ends, its result, or the start of a long one, is added to that conversation. It then goes to the Anthropic API with your API key, also when Codex did the work.

**When one agent reviews the other's work**, the first agent's full result goes to the other provider. That result can quote your project files. The reviewer gets only your request and that result, not the project itself. If Codex is the reviewer, this happens **even if you have not allowed Codex for that project**. A card names both agents, and nothing runs until you start it. The review itself starts only when you click 「开始第二步」 (start step 2) after the first agent is done.

Claude Code also keeps its own history of these tasks, which Gohan does not delete. Codex tasks are started without saving a session. A read task can also read Claude Code's memory folder for that project. If you have a global Codex instruction file in `~/.codex`, Codex includes it in every request.

Task logs and results are deleted after 30 days, when Gohan starts. The copy and the branch of a change you neither merged nor discarded are not: they stay, but Gohan no longer lists the task. [Deleting everything](#deleting-everything) explains how to check them.

## Google

Nothing is read until you connect, with an OAuth client you create yourself. Calendar, Gmail and Drive are added separately.

- **Gmail.** Searches and opens mail when you ask. The results and the mail it opens go to Anthropic as part of the conversation, with some codes, sign-in links and card numbers masked. **The first time Gohan starts with Gmail connected, it also reads the recipient addresses of up to about 200 mails you sent in the last 12 months**, without asking again. It keeps the addresses in `data/mail/` to recognise people you already write to. Gohan cannot delete, archive or label mail.
- **Sending.** A draft is a local file. Sending needs your click, then waits 10 seconds so you can take it back.
- **Calendar.** Reads the days you ask about, and the day's events for the nightly diary if it is on. Creates events after you confirm, unless you chose not to be asked for private events.
- **Drive.** The permission lets Gohan read files in your Drive. It searches and opens documents when you ask. For folders you add, the nightly job checks names and changes.

Disconnect on the settings page, or run `npm run google -- --unlink`. Gohan asks Google to withdraw the permission and deletes its stored sign-in. You can also check your Google account's security page. Files already in `data/google/` and `data/mail/` stay until you delete them.

**Apple Calendar** is separate. It is off until you run `npm run nightly -- --link-calendar` and macOS asks you. `npm run nightly -- --unlink-calendar` stops it.

## Notion and cloud export

With Notion connected, Gohan can search and open the pages that your token can see. What it opens goes to Anthropic as part of the conversation.

Exporting a document sends its full text to Notion or Google Drive. You confirm the first export of each document; for later ones you can choose not to be asked. Gohan writes only to pages and files it created. Deleting the local document does not delete the copy in the cloud.

## Web search and reading

Searches run through Anthropic's web search. Gohan refuses a query in which it finds an email address or similar personal details. It asks you first if the query does not come from your own words, or if the conversation has read private material. Queries are kept in `data/search/`.

Pages are fetched straight from your Mac, without cookies, and their text goes to Anthropic. Map links are only links: nothing is sent until you click.

## Browser extension

Optional. It reads a tab only when you click its button on that tab, and sends the page to Gohan on your own Mac. If you then ask Gohan to read it, the text goes to Anthropic. If you choose to save it, it becomes a local document. Pages sent for reading are held in memory, at most 10 of them, for an hour.

This also works on pages that need a login, so be careful with private pages. Disconnect it in settings, and remove it in Chrome.

## App usage recorder

Optional and off. It is installed only with `npm run activity -- install`. It records which app is in front, when the Mac is idle or locked, and how long the Gohan page is in use. It does not record window titles, web addresses, keystrokes or screenshots, and it sends nothing.

Detailed records are deleted after 30 days. Daily totals are kept.

- Pause for today, or resume: `npm run activity -- pause`, `npm run activity -- resume`
- Delete: `npm run activity -- delete YYYY-MM-DD` for one day, `npm run activity -- delete all --yes` for everything
- Remove it with its data: `npm run activity -- uninstall --delete-data`

## Deleting everything

There is no one-step uninstaller, and deleted data cannot be restored by Gohan. Follow the steps in this order: the first ones need Gohan running, the later ones need it stopped.

### While Gohan is still running

1. **Finish your tasks.** Wait for running tasks or stop them. For each change task, merge the change or choose 放弃这些改动 (discard these changes). Discarding deletes that work for good. If the merge card is no longer there, leave the change alone for now; steps 6 to 8 cover it. If you continued a task in Terminal, leave Claude Code there with `/exit` first. Close shells you opened from the terminal panel with `exit`.
2. **Note where your documents are.** In 设置 (Settings), open 高级 (Advanced); 数据存放位置 (where data is stored) shows the folder next to 文档 (documents).
3. **Disconnect** Google, Notion, the browser extension and the API keys in settings. For Google you can also run `npm run google -- --unlink` in the Gohan folder.

### Stop Gohan

4. In the Gohan folder, remove the background jobs. A command for something you never installed does no harm. Installing, uninstalling (`npm run autostart -- --uninstall`) and the settings switch 开机自动打开 Gohan only remove or replace the Desktop item `打开 Gohan.app` if it is the icon Gohan made (Gohan checks the icon's script for its own text). An item with that name that you made yourself is left alone; in that case Gohan puts no icon there.

   ```sh
   npm run nightly -- --uninstall
   npm run autostart -- --uninstall
   npm run activity -- uninstall
   ```

   Run the second command even if you already turned off opening at login in settings. That switch only affects the next login; the command also stops a Gohan that was started at login. If you only end its process, macOS starts it again.
5. If Gohan is running in a terminal, press Ctrl-C there. Then run `npm run autostart -- --status`: the line with the page address should end with 连不上 (can't connect). If it says 能连上 (can connect), Gohan is still running somewhere, or another program uses that port. Find out which before you go on.

### Check the project copies

Skip this part if Claude Code never changed files for you. Otherwise look in `~/Library/Application Support/Jarvis/worktrees`. It has a folder for each project, and in it one for each task that was neither merged nor discarded. **These can hold work that exists nowhere else.** Do not delete them in Finder before you have checked them.

6. In each of your projects that has a copy there, list the copies and the branches:

   ```sh
   git worktree list
   git branch --list 'jarvis/*'
   ```

7. For each copy, look for work you want. Use the path and the branch name from step 6:

   ```sh
   git -C "<path of the copy>" status --short --ignored
   git log -p HEAD..jarvis/<task id>
   ```

   The first command lists files that are not committed (`??` new, `!!` ignored by git). The second shows committed changes that your current branch does not have. To keep them, run `git merge jarvis/<task id>` while you are on the branch that should get them. Copy uncommitted files out by hand. If the original project was moved or deleted, git commands may fail in the copy; then copy out the files you want and delete that copy's folder yourself.
8. Then remove the copy and its branch:

   ```sh
   git worktree remove "<path of the copy>"
   git branch -d jarvis/<task id>
   ```

   Git refuses the first command if the copy has uncommitted changes, and the second if the branch has commits you have not merged. Take a refusal as a warning: `--force` and `-D` skip these checks and delete the work. Files marked `!!` are deleted without a warning.

   If you already deleted a copy's folder, `git worktree prune` in the project clears the entry that is left. It does this for every worktree of that project whose folder is missing, not only Gohan's. The branch stays until you delete it.

### Delete the files

Moving folders to the Trash, instead of deleting them in a terminal, leaves you a way back.

9. Remove the extension in `chrome://extensions`. When `worktrees` has no copies left, delete `~/Library/Application Support/Jarvis`.
10. Delete the Gohan folder. This deletes `data/`, with your conversations and diary, and `.env`. Copy out anything you want to keep first, including changes you made to Gohan's code. To keep the program and remove only your data, delete just `data/` and `.env`.
11. Delete your documents only if you no longer need them. They are in the folder from step 2, normally `~/Documents/Jarvis`. If you switched to `~/Jarvis` at some point, look in both. If you pointed `JARVIS_DOCS_ROOT` at a folder that also holds other files, do not delete the whole folder; Gohan's files are in its `docs/` and `email/` subfolders, which may also contain files of your own. If the folder syncs to iCloud, deleting it removes it from your other devices too.
12. In Keychain Access, delete `gohan.providers`, `jarvis.google` and `jarvis.notion` if they are still there.
13. Clear the site data for `localhost` in your browser. This also affects other local sites you use.

### What these steps leave

- Data that providers already received, and documents you exported to Google Drive or Notion. Delete those with the provider.
- Your API keys. Revoke them in your provider accounts. You can check Google's access at <https://myaccount.google.com/connections>.
- Claude Code's own history of the tasks, in `~/.claude/projects`, together with the history of your other work with it.
