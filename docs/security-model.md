# Security model

This page explains what protects you when you run Gohan, and where the protection ends. It describes the current code. It is not a guarantee, and Gohan has not had an independent security audit.

To report a vulnerability, see [SECURITY.md](../SECURITY.md). For what data goes where, see [privacy.md](privacy.md).

## What Gohan tries to protect against

- another device on your network reaching your assistant
- a website you visit sending requests to it
- text in an email, web page or document telling the model to do something you did not ask for
- the model acting, or sending something out, without your agreement
- a coding agent reading your secrets or changing your project without review

## What it does not protect against

- **Other programs running under your macOS account.** They can read Gohan's files and can open its page as you would.
- **Browser extensions that can access all sites.** They can act inside the Gohan page.
- Someone using your unlocked Mac.
- A problem at a provider, or in Claude Code, Codex, the browser or macOS.
- A model giving a wrong answer.

## The local server

The server listens on `127.0.0.1` only, on port 4321 by default. Do not put it behind a tunnel or a reverse proxy: it has no login, and that setup is not supported.

| Check | Effect |
| --- | --- |
| `Host` header | Must be `localhost`, `127.0.0.1` or `[::1]` with the right port. This is aimed at DNS rebinding |
| Session cookie | Required for every `/api/` route except the two extension routes. It is random per install, `HttpOnly` and `SameSite=Strict` |
| `Sec-Fetch-Site` | If the browser sends it, requests from other sites are refused |
| `Origin` | If present on a write, it must be Gohan's own page. If it is missing, the other checks apply |
| Content type | Writes must be JSON, or audio for transcription |
| Content Security Policy | The page runs only Gohan's own scripts, connects only to itself, and cannot be framed by other sites |

The cookie is given to whoever loads the page. It keeps websites out. It does not tell you apart from another program on the same Mac.

### The browser extension

Its two routes do not use the cookie. They check that the request comes from the extension's own origin. You pair it with a 6-digit code that lasts 5 minutes and allows 5 tries. After that it uses a token; Gohan stores only a hash of it. The extension asks Chrome for access to the current tab when you click, not for access to all sites.

## Actions that need your agreement

The model can only propose an action. The server stores exactly what was proposed, and your click runs that stored version. A card expires after 10 minutes.

| Action | What happens |
| --- | --- |
| Send an email | Always a card, then a 10-second wait in which you can take it back. Limits: 10 recipients, 20 mails a day, 3 new addresses a day |
| Calendar event with guests | Always a card |
| Private calendar event, saving or exporting a document, mail draft, remembering something | A card, unless you chose "don't ask again" for that kind of action. The first export of a document, and one whose cloud copy changed since, always needs a card |
| Open a local document | Runs directly. In a conversation that has read outside content, it needs a card |
| Web search | Runs directly if the query comes from your own words. Otherwise a card |
| Allow reading a project | Always a card |
| Ask Claude Code or Codex one read-only question | Runs directly when you ask for it. In a conversation that has read outside content, or when Claude Code would be billed to an API account, it needs a card |
| Have Claude Code change files | Only in a project where you turned on 「允许修改」. Always a card, and a second card to merge |
| Have one agent work and the other review | Always a card. The first agent's full result goes to the other agent's provider. Codex can be the reviewer even in a project where you have not allowed Codex; it then gets the result, not the project. When the first agent is done, the review waits until you click 「开始第二步」 (start step 2) on the Tasks page |
| A Claude Code run billed to an API account | The card says so and why, and needs a tick (我知道这次按 API 计费) before you click. Saying 「开始」 does not count. The tick is for that run only |

**Nothing starts on its own.** The second step of a review, a task that waited because all slots were busy, and anything that was waiting when Gohan restarted all stop and wait for your click, however long. The one limit: a two-agent task that is still in line for a free slot is cancelled after 15 minutes in line (say it again to start over); once a slot frees up in time, it waits for your click like the rest. When you click, Gohan checks again that you still allow the project, that the subscription box is ticked, that Codex is verified, and how Claude Code will be billed.

**Outside content.** After a conversation has read mail, web pages, search results or agent output, it is marked. "Don't ask again" stops working in that conversation, and the cards return.

**One exception to "only a click counts".** The card for two agents working in turn can also be started by saying 「开始」 ("start") as the very next thing you say, within a minute. The server checks your words itself; the model does not decide. This does not apply to a card that would bill an API account, nor to 「开始第二步」.

**Stop** cancels pending cards and interrupts what is running. It cannot recall something already sent.

**Log.** Actions are written to a local log in which each entry is linked to the one before. This helps to notice damage or edits. A program running as you could rewrite the whole log.

Gohan has no tool to delete, forward, archive or label mail, or to add attachments. It can undo a calendar event it created only if the event has no guests and has not changed.

## Reading web pages

Pages are requested without cookies, and only from public internet addresses, with limits on size, time and redirects. Links that look like sign-in, password reset or secret links are refused. Page text is treated as untrusted, and the model is told not to follow instructions in it. A model can still be fooled, which is why the cards above exist.

## Coding agents

Permission has three levels:

1. **Reading**, for each project.
2. **Subscriptions**: one box that lets Gohan use your Claude and ChatGPT subscriptions. No agent task runs without it. With levels 1 and 2, Claude Code can read the project.
3. **Changes and Codex**, for each project: the switch 「允许修改」 (allow changes), which you confirm. Without it, Claude Code cannot change files and Codex cannot read the project. It exists only for Git projects, and turning off reading turns it off too.

The exception is Codex as a reviewer: it needs levels 1 and 2 only, because it gets the other agent's result and not the project. Some folders can never be allowed, such as your whole home folder, hidden settings folders and Gohan's own data.

| | Claude Code, reading | Claude Code, changing | Codex, reading |
| --- | --- | --- | --- |
| Can do | Read and search files | Read and edit files in a separate git worktree | Run read-only commands in Codex's sandbox |
| Cannot do | Run commands, use MCP servers, run project hooks | Run commands, use MCP servers, run project hooks | Write files, use the network, search the web |
| Time limit | 10 minutes | 30 minutes | 10 minutes |

By default, 2 tasks run at once, with at most 10 tasks a day, and 3 a day that use both agents in turn.

**Secrets.** Files that usually hold secrets are blocked by name: `.env`, private keys, credential files, `.git/config` and folders such as `.ssh` and `.aws`. Gohan's own data folder is blocked too. A secret in a file with an ordinary name is not recognised and can be read.

**Environment.** Agents get a short list of environment variables, such as `PATH` and `HOME`. Claude Code also gets your own Claude variables (`ANTHROPIC_*`, `CLAUDE_CODE_OAUTH_TOKEN`, the Bedrock, Vertex and Foundry switches, and `AWS_BEARER_TOKEN_BEDROCK`), but only those that were already set when Gohan started. The Anthropic key you give Gohan in settings or in `.env` is never passed on. Other cloud credentials (such as `AWS_PROFILE`, `AWS_REGION` or Google Cloud credentials) are not passed on, so Bedrock and Vertex are not guaranteed to work for tasks. Codex gets none of these. Tasks run Claude Code with `--restricted`, which ignores your user, project and local settings files; only managed settings (installed by an organisation) and Gohan's own settings apply. Before a Claude Code task starts, Gohan looks for billing items in the variables passed on and in the managed settings: an API key or auth token (`ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_FOUNDRY_API_KEY`, `AWS_BEARER_TOKEN_BEDROCK`), a custom API address (`ANTHROPIC_BASE_URL` and its Bedrock, Vertex and Foundry forms), the `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` and `CLAUDE_CODE_USE_FOUNDRY` switches, and `apiKeyHelper`. It also checks what Claude Code reported last time. Other variables, such as `ANTHROPIC_MODEL`, do not count. If the task would be billed to an API account, the card says so and needs your tick. If Claude Code reports API billing on a run you did not tick, the task is stopped at once.

**Changes.** Claude Code works in a copy, on a branch named `jarvis/...` in your repository. You see the differences and decide whether to merge. Configuration files, agent instructions, symbolic links and executable files are marked red and need an extra tick. Gohan does not push. If your repository has its own automatic push on commit, your next commit can push the merged change.

If you set up a build command for a project in Gohan's local configuration, Gohan runs it in the copy after the change. That command runs as a normal program, outside the agents' restrictions, and it can run code the agent has just edited. There is none by default.

**Codex check.** Before Codex can be used, Gohan runs two short real Codex tasks that try to read and write where they should not. If the Codex program, macOS or Gohan's settings for it change, the check must be run again. It uses your ChatGPT plan. It is a test of specific cases, not proof that nothing can get through. For the check, Gohan puts small decoy files in your home folder, `~/Code`, its data folder and the temporary folders, with names such as `.jv-canary-...`. They contain no real data and are removed afterwards; if a check was cut off, Gohan removes them at a later start.

**Review material.** When one agent reviews the other's result, that result is kept in a folder `gohan-review` in your user's private temporary folder, and deleted when the review ends.

**Taking over in Terminal.** If you choose 「接手」 to continue a Claude Code task yourself, it opens as an interactive session in Terminal. There you can approve commands, so the limits above no longer fully apply. Here Claude Code reads all its settings files. If any of them would bill an API account (`apiKeyHelper`, or one of the billing items above in their `env`), 「接手」 first shows the cost and needs your tick; settings that would get around the protections are still refused. The Terminal session gets no keys from the environment, so if your key is only in the environment, Claude Code uses its own sign-in there, which can be billed differently from the task.

## Keys

Keys pasted in settings are stored in the macOS Keychain. The page never gets a full key back, only its last four characters. Keys in `.env` are in plain text and take priority. `data/` and `.env` are excluded from git; check this if you move them.

## Environment switches

These exist mostly for tests. Do not set them in normal use unless you know what they do. Anyone who can set environment variables for Gohan can already run programs as you.

**Work only together with `SP_DATA_DIR`** (a separate data folder for testing). They replace real services with fake ones, or limit what the copy does:
`SP_FAKE_PROVIDERS`, `SP_FAKE_GOOGLE`, `SP_FAKE_GMAIL`, `SP_FAKE_CLOUD`, `SP_FAKE_SPEECH`, `SP_CODEX_BIN`, `SP_CLAUDE_RESUME_BIN`, `SP_READ_ONLY`, `SP_FIRST_RUN`, `GOHAN_FAKE_LAUNCHD`.

**Turn real services back on inside such a copy:**
`SP_DOTENV`, `SP_GOOGLE`, `SP_MAIL`, `SP_AGENTS`, `SP_TERM_OPEN`.

**Work on their own:**

| Switch | Effect |
| --- | --- |
| `SP_DATA_DIR` | Uses another data folder, and turns off most real connections |
| `SP_CLAUDE_BIN` | Starts this program instead of `claude` for agent tasks |
| `SP_OPEN_STUB` | Writes "open file" requests to a file instead of opening them |
| `SP_TRASH_STUB` | Moves files to this folder instead of the Trash |
| `SP_REVIEW_ROOT` | Changes the folder used when one agent reviews another's result |
| `SP_MAIL_DRY` | Records mails instead of sending them |
| `SP_JOB_TRACKER` | Turns on an old, retired mail feature |
| `ANTHROPIC_BASE_URL` | Read by the Anthropic library. Gohan's model requests, with your API key and the conversations, go to this address instead of Anthropic. If you use a proxy or gateway for other tools, it may already be set in your shell. The key check in settings does not use it |
| `WIKI_REPOS` | Changes which Git repositories the diary can first be filled from. Only projects you allowed are read |
| `CLAUDE_PROJECTS_DIR`, `CODEX_HOME` | Change where Claude Code and Codex files are looked for |
| `JARVIS_DOCS_ROOT` | Changes the documents folder |
| `SP_AGENT_PER_DAY`, `SP_RELAY_PER_DAY` | Change the daily limits for agent tasks |

**Recording:** `SP_KEEP_STT_AUDIO=1` saves your voice recordings to disk. See [privacy.md](privacy.md#voice).

**Browser debugging:** adding `?debug` to the practice page address exposes live microphone-detector state to scripts in that page. It adds no server access.

## Known limits

- Masking of secrets and personal details works by pattern and misses things.
- Local data is not encrypted by Gohan, and some files use default permissions.
- Text written to trick the model is a risk that can be reduced but not removed.
- Blocking files by name does not catch secrets in ordinary files.
- The project practice feature accepts a folder path from Gohan's own page without the project permission described above. Other sites are blocked by the server checks, and known secret files are skipped, but the path itself is not limited.
- If you turn on live captions on the practice page (off by default), the browser's own speech recognition hears the microphone too. Gohan does not control where the browser sends that audio.
- Gohan is developed and tested mainly by one person on one Mac. Other setups have had little testing.
