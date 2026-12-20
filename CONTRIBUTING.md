# Contributing

Thank you for helping. Gohan is an early project with little review time, so please keep to this scope for now:

- **Bug reports**: welcome, using the issue form.
- **Small bug-fix pull requests**: welcome.
- **Anything larger** (features, refactoring, new dependencies, interface changes): open an issue first and wait for a reply before writing code. A large pull request without an agreed issue may be closed.
- **Security problems**: never in a public issue. Follow [SECURITY.md](SECURITY.md).

Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Never share personal data

Gohan handles private conversations, mail and keys. Before you post a log, screenshot or test file, remove names, addresses, message text, file paths that contain your user name, and keys. In tests, use made-up data only.

## Set up

You need macOS, Node.js 26, the Xcode Command Line Tools, `tmux` (`brew install tmux`; the terminal tests use it) and Python 3.11 or later as `python3` (one test reads TOML with its built-in `tomllib`).

```sh
npm ci
npm run typecheck
npm test
```

### What the tests touch on your Mac

`npm test` uses made-up data and makes no paid calls, but it is not fully isolated:

- One test writes a temporary item to your **real login Keychain** (its service name starts with `jarvis.test.`), reads it and deletes it. macOS may ask for permission. If the test is interrupted, you can delete the item in Keychain Access.
- The tests do not read this checkout's `data/` folder or `.env`: the check for leaked Google tokens scans a temporary folder of made-up files.
- Some tests compile small Swift programs and start their own `tmux` server.

If you use Gohan yourself, you may still prefer to run the tests in a separate clone that has no `data/` folder and no `.env` file. For full separation, use another macOS user account.

To run one file:

```sh
npx tsx --test --test-timeout=60000 tests/guard.test.ts
```

If you change what Claude Code or Codex is forbidden to read, also run `npm run probe:deny`. It needs both command-line tools installed. It uses a fake API, so it is free.

### Run a separate copy of the app

This starts a server that uses temporary folders instead of your data, and does not read `.env`, your Keychain or your Claude Code sessions:

```sh
T=$(mktemp -d)
mkdir -p "$T/home" "$T/data" "$T/claude"
env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY -u AZURE_SPEECH_KEY \
  HOME="$T/home" SP_DATA_DIR="$T/data" CLAUDE_PROJECTS_DIR="$T/claude" PORT=4400 npm run serve
```

### Interface tests

The scripts in `tests/e2e/` need Python 3.11 or later and [Playwright](https://playwright.dev/python/) with Chromium. `npm test` does not run them. The comment at the top of each file says what it proves and what it doesn't. For example:

```sh
python3 tests/e2e/setup_checklist_ui.py
```

Browser tests must stay silent and must not use port 4321, where a real Gohan may be running.

## References in code comments

Code comments that mention `PLAN_*` or `docs/gohan/NN` point to the maintainers' internal design records, which are not in this repository.

## Pull requests

- Fix one thing per pull request, and explain what was wrong and how you checked the fix.
- Add a test that fails without your fix.
- Say which commands you ran, and what you could not test (for example a real microphone or a real Google account).
- Do not weaken a confirmation step, a permission check or the list of files that are never read. Open an issue first.
- If an AI tool wrote part of the change, read and test it yourself. You are responsible for what you submit.

## Sign your commits (DCO)

We use the [Developer Certificate of Origin 1.1](https://developercertificate.org/) instead of a contributor agreement. By signing off, you state that you have the right to submit the work under this project's [license](LICENSE). Add the line with:

```sh
git commit -s
```

This adds `Signed-off-by: Your Name <your@email>` to the message. It becomes part of the public history and can't be removed later, so choose a name and email you are happy to publish. GitHub's `noreply` address is fine.
