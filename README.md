# iTerm AX

[![CI](https://github.com/mherod/iterm-ax-plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/mherod/iterm-ax-plugin/actions/workflows/ci.yml)

A plugin for **Codex / ChatGPT, Claude Code and Antigravity** that works with the **iTerm2 desktop app on macOS** through the macOS accessibility API. It drives the iTerm2 sessions you already have open, so it needs no Python API server, no AppleScript automation setup, and no tmux wrapper. All three clients use the same skill and bundled helper.

With this plugin, your assistant can:

- list, inspect and switch between open iTerm2 windows, tabs and split panes
- find a tab by its title across every window and take you to it when you ask
- read the visible viewport, tail lines or an exact line range from any split pane in the active tab
- report observed working directories (`AXDocument`), cursor line, selection state and scroll position
- search the exposed terminal buffer of one pane or all panes in the active tab with surrounding context lines
- scroll a pane up, down, to the top or to the bottom of scrollback
- open a new window or tab, or split a pane horizontally or vertically, when you ask it to
- send text or a named control key such as `ctrl-c`, `enter` or `escape` to a verified pane when you ask it to
- give a message to a coding agent running in another tab or pane, and tell you whether it started on it or queued it
- wait until a command finishes, or until Claude Code stops working or asks a question, without switching tabs

It starts in the background and is built to share iTerm2 with you. While you are using iTerm2, background commands never take the keyboard from the window, tab or pane you are in. Use `--interaction=foreground` only when you allow bringing iTerm2 forward for that command. It waits for a pause in your typing, stops if you type or click, and hands focus back when it is done.

> [!IMPORTANT]
> The plugin never closes panes, tabs or windows, never changes iTerm2 settings, profiles or triggers, never accesses Password Manager, and never sends raw keycodes or coordinate clicks.

## Requirements

- macOS with iTerm2 running
- [Bun](https://bun.sh)
- Xcode Command Line Tools (`xcode-select --install`), used to compile the bundled Swift helper on first use
- Accessibility and input-event permissions for the app that runs your assistant, such as ChatGPT, Terminal, iTerm2 or your IDE

## Install

### Codex and ChatGPT desktop

From a local clone, register the marketplace and install the plugin:

```sh
codex plugin marketplace add /absolute/path/to/iterm-ax-plugin
codex plugin add iterm-ax@iterm-ax-plugin
```

Restart ChatGPT desktop and select **iTerm AX** as the source in the Plugins Directory to find the plugin. Start a new chat after installation. Once these files are pushed, you can register the repository remotely instead:

```sh
codex plugin marketplace add mherod/iterm-ax-plugin
codex plugin add iterm-ax@iterm-ax-plugin
```

The host must support local command execution on the Mac running iTerm2. A cloud-only session cannot run this helper. Grant Accessibility and input-event permissions to the host running your assistant, then run the permission check below.

The portable `plugin.json`, `.codex-plugin/plugin.json` compatibility manifest and `.agents/plugins/marketplace.json` share the same bundled skill. See [OpenAI’s packaging guide](https://developers.openai.com/plugins/build/plugins) for marketplace support. Repository installation is separate from public Plugins Directory submission; this repository does not claim a public listing.

### Claude Code

```text
/plugin marketplace add mherod/iterm-ax-plugin
/plugin install iterm-ax@iterm-ax-plugin
```

### Antigravity

From a local clone, install the plugin with `agy`:

```sh
agy plugin install /absolute/path/to/iterm-ax-plugin
```

## Quickstart

In any of these apps, ask your assistant something like _"What is running in my iTerm2 tabs?"_ or _"Read the latest error from pane 2 in iTerm2"_. The `iterm-ax` skill loads when it's relevant.

You don't need to run anything yourself: your assistant calls the helper for you. To try the helper directly from a clone:

```sh
git clone https://github.com/mherod/iterm-ax-plugin.git
cd iterm-ax-plugin
bun skills/iterm-ax/scripts/iterm.mjs permissions          # read-only access check
bun skills/iterm-ax/scripts/iterm.mjs inspect              # first run compiles the Swift helper
```

The first command should print `iTerm2 permissions: ready.` The second prints the active window, tabs and split panes, followed by suggested next commands.

## Permissions

The first time you use it, the skill runs a read-only check:

```sh
bun skills/iterm-ax/scripts/iterm.mjs permissions
```

If that check reports missing access, run `permissions --request`. This opens **System Settings → Privacy & Security → Accessibility**. Grant access to the app that runs your assistant, then run the check again. The helper never grants permissions itself.

## Usage

All commands go through one entrypoint, `bun skills/iterm-ax/scripts/iterm.mjs <command>`. Run it with `--help` for the full reference. The commands are grouped below.

| Area                      | Commands                                                                                                                                                                |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup and diagnosis       | `permissions [--request]`, `inspect`, `inspect --ui [--filter=TEXT] [--limit=N] [--depth=N]`                                                                            |
| Discovery                 | `windows`, `tabs [--window=REF] [--match=TEXT] [--processes]`, `panes [--window=REF] [--tab=REF]`                                                                       |
| Navigation                | `switch-window REF`, `switch-tab REF [--window=REF]`, `focus-pane REF [--window=REF] [--tab=REF]`                                                                       |
| Reading and search        | `read [--window=REF] [--tab=REF] [--pane=REF] [--visible\|--tail=N\|--from-line=N --to-line=N]`, `search QUERY [--all-panes] [--context=N] [--ignore-case] [--limit=N]` |
| Scrolling                 | `scroll up\|down\|top\|bottom [--pages=N] [--window=REF] [--tab=REF] [--pane=REF]`                                                                                      |
| Terminal input and layout | `send --text=TEXT [--submit] [--allow-clipboard]`, `send-key KEY`, `new-window`, `new-tab`, `split horizontal\|vertical`                                                |
| Prompting an agent        | `prompt --text=TEXT [--from=NAME\|--no-label] [--window=REF] [--tab=REF] [--pane=REF]`                                                                                  |
| Waiting                   | `wait` with `--pane=REF`, `--tab=REF` or `--window=REF`, and `[--timeout=SECONDS]`                                                                                      |

A few examples:

```sh
I=skills/iterm-ax/scripts/iterm.mjs
bun $I windows
bun $I tabs
bun $I tabs --match='dev server'
bun $I tabs --processes
bun $I panes
bun $I read --tail=60
bun $I read --pane=p2 --visible --format=json
bun $I search 'TypeError' --all-panes --context=2
bun $I scroll up --pages=2
bun $I switch-tab t2
bun $I switch-tab 'dev server'
bun $I send --text='git status' --submit
bun $I send-key ctrl-c
bun $I prompt --text='Please run the tests' --from='the docs agent' --tab='api tests'
```

`tabs --processes` shows which program is running in every tab, for how long and in which folder. It includes tabs that are not showing, and never switches tabs or takes focus. Accessibility exposes only the title of a hidden tab, so this option asks iTerm2 through AppleScript which terminal each tab uses, then looks that terminal up in the macOS process list. macOS asks you to allow that the first time. It reports program names and never their arguments, which can contain passwords.

`panes`, `read`, `search`, `send`, `send-key` and `prompt` with `--tab` also work on a hidden tab without showing it, once macOS allows AppleScript for iTerm2. They check that permission without ever asking for it: run `tabs --processes` once to get the macOS prompt. Without it, the tab is shown for a moment and yours is put back, and the output says why.

To reach one split pane, pass the `p:<id>` that `panes` lists for a hidden tab, or that `tabs --processes` lists for any tab with split panes. It works in every window, and never switches tabs or moves your focus:

```sh
bun $I panes --window=w:1234 --tab=t2
bun $I read --pane=p:EXAMPLE-PANE-ID --tail=40
bun $I send --pane=p:EXAMPLE-PANE-ID --text='git status' --submit
```

`prompt` is for a coding agent such as Claude Code, where typing at the wrong moment could overwrite your draft or answer a question meant for you. It sends only from a prompt box without a draft, checks the whole message arrived before pressing Return, and marks the message as automated so the other agent does not take it for your own words. `--no-label` leaves that mark out, for your own tools. In a hidden tab it cannot see whether text in the box is Claude Code's greyed-out suggestion or your draft, so it types one character to find out. If it is your draft, it takes the character back out and stops.

`wait` returns when a pane needs attention: a command is back at its shell prompt, Claude Code stopped working, or Claude Code asks a question. It never switches tabs or takes focus, and other commands can run while it waits. It exits with 0 only when the pane is free, so this reads the result only after the build ends:

```sh
bun $I send --pane=p:EXAMPLE-PANE-ID --text='make build; echo exit=$?' --submit
bun $I wait --pane=p:EXAMPLE-PANE-ID --timeout=600 && bun $I read --pane=p:EXAMPLE-PANE-ID --tail=40
```

Every read and listing prints references, such as `w:1234`, `t2`, `p1`, and `--from-line`/`--to-line` hints, that you can pass to the next command. [`SKILL.md`](skills/iterm-ax/SKILL.md) has the complete command guide and safety rules. [`references/output-format.md`](skills/iterm-ax/references/output-format.md) describes the output, line slicing and limits.

## Configuration

There are no config files. Behaviour is set per command with these flags:

| Flag                                                          | Applies to                                                                                                                           | Default                                                      | Description                                                                                                                                                                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--format=text\|json\|full-json`                              | all                                                                                                                                  | `text`                                                       | Trimmed plain text, full captured text as JSON, or JSON with the native accessibility receipt and diagnostics                                                                                                                                         |
| `--interaction=background\|foreground`                        | navigation, `panes`, reading, scroll, input and layout commands                                                                      | `background`                                                 | `foreground` may bring iTerm2 to the front once, or borrow focus while you are using it. Use it only when you allow it for that command. `new-window`, `new-tab`, `split`, `--allow-clipboard` and switching split panes need iTerm2 in front         |
| `--window=REF`                                                | `inspect`, `tabs`, `panes`, `switch-tab`, `focus-pane`, `read`, `search`, `scroll`, `send`, `send-key`, `prompt`, `new-tab`, `split` | main window (`tabs` and `switch-tab` by title: every window) | Window ID (`w:1234`), 1-based index (`w1`) or exact unique window title                                                                                                                                                                               |
| `--tab=REF`                                                   | `panes`, `focus-pane`, `read`, `search`, `scroll`, `send`, `send-key`, `prompt`, `split`                                             | active tab                                                   | 1-based tab index (`t1`) or exact unique tab title. Shows that tab if needed and puts the previous one back afterwards, except for `focus-pane` and `split`. All but `focus-pane`, `scroll` and `split` leave it hidden when macOS allows AppleScript |
| `--match=TEXT`                                                | `tabs`                                                                                                                               | off                                                          | Lists only tabs whose title contains the text, ignoring case                                                                                                                                                                                          |
| `--processes`                                                 | `tabs`                                                                                                                               | off                                                          | Adds the running program, its running time and its folder to every tab, including hidden ones. Uses AppleScript, which macOS asks you to allow once                                                                                                   |
| `--pane=REF`                                                  | `read`, `search`, `scroll`, `send`, `send-key`, `prompt`, `split`                                                                    | focused pane                                                 | 1-based spatial pane index (`p1`, top-to-bottom then left-to-right), or `p:<id>` for one exact pane in any window. `scroll` and `split` take only an index                                                                                            |
| `--visible` / `--tail=N` / `--from-line=N` / `--to-line=N`    | `read`                                                                                                                               | `--tail=80`                                                  | Select the visible viewport, trailing 1–5000 lines, or an exact 1-based line range                                                                                                                                                                    |
| `--all-panes` / `--context=N` / `--ignore-case` / `--limit=N` | `search`                                                                                                                             | target pane, 1 line context, 50 matches                      | Search all split panes in the active tab, tune context (0–10) and match cap (1–200)                                                                                                                                                                   |
| `--pages=N`                                                   | `scroll up\|down`                                                                                                                    | `1`                                                          | Scroll 1–20 pages, stopping early on no progress                                                                                                                                                                                                      |
| `--submit`                                                    | `send`                                                                                                                               | off                                                          | Press Return once after sending text                                                                                                                                                                                                                  |
| `--timeout=SECONDS`                                           | `wait`                                                                                                                               | `60`                                                         | How long to wait for the pane (1–3600)                                                                                                                                                                                                                |
| `--from=NAME`                                                 | `prompt`                                                                                                                             | `another agent`                                              | Who the message is from, up to 60 characters, shown in its label                                                                                                                                                                                      |
| `--no-label`                                                  | `prompt`                                                                                                                             | off                                                          | Sends the message without the label that marks it as automated. Refuses text that the agent would run as a command, such as `/clear`                                                                                                                  |
| `--allow-clipboard`                                           | `send`                                                                                                                               | off                                                          | Allows temporary clipboard paste via Edit → Paste, with best-effort restore                                                                                                                                                                           |
| `--lock-timeout=SECONDS`                                      | all                                                                                                                                  | `30`                                                         | How long to wait for another running helper command to finish (0–120)                                                                                                                                                                                 |

| Environment variable | Required | Default | Description                                                                                                                                              |
| -------------------- | -------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ITERM_AX_PROFILE`   | No       | unset   | `1` prints one line of accessibility read counts to stderr on exit. `sites` also lists them by call site. It never prints terminal text, titles or paths |

The compiled helper is cached in `~/.cache/iterm-ax`. Delete that folder to force a rebuild.

## How it works

- `skills/iterm-ax/SKILL.md` is the skill entrypoint. It describes the commands, safety checks and output formats.
- `skills/iterm-ax/scripts/iterm.mjs` is the Bun command-line wrapper. On first use it compiles the Swift sources in `scripts/` into a helper cached at `~/.cache/iterm-ax`.
- `skills/iterm-ax/references/` holds the detailed output contract, operating rules, native implementation notes and troubleshooting tables.

Each command verifies the window, tab and split pane it is acting on before input, and stops rather than guessing when what it sees is ambiguous. Only one helper command drives iTerm2 at a time; others wait for the lock. Commands return concise plain text by default. Add `--format=json` for structured output.

## Privacy

The helper runs locally and returns captured terminal content to the assistant session that requested it. That content is processed under your assistant provider’s data policies; this plugin does not operate a separate backend. Terminal panes often contain secrets, tokens or private paths: keep saved output and receipts out of shared repositories. `--allow-clipboard` must be given explicitly on each command that uses it, and the helper restores your clipboard afterwards on a best-effort basis.

## Development

```sh
bun run test              # unit and native-harness tests
bun run validate          # manifest versions, catalog paths and bundled assets
```

There are no dependencies to install. Validation uses the repository's own checks and does not require the Claude CLI. `check:manifests` is an alias for the same check. The tests drive the Swift helper against stubbed accessibility logic, so they need macOS and the Xcode Command Line Tools but not iTerm2 or any permissions. CI runs the manifest check and the test suite on a hosted macOS runner for every push to `main` and every pull request.

When you release, bump the version in `plugin.json`, `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` and `package.json` together. Keep the OpenAI interface metadata in the portable and compatibility manifests identical.

## Contributing

Report bugs and suggest changes in [GitHub issues](https://github.com/mherod/iterm-ax-plugin/issues). Include the command, a redacted error and steps to reproduce. **Never paste terminal output, secrets, paths, window titles or raw receipts into a public issue.**

Pull requests are welcome. Before opening one, run `bun run test` and `bun run validate`. Use synthetic fixtures, like `w:1001`, `zsh (example)` and `/Users/example/project`, never captured terminal data.

## Limitations

- macOS only. The helper depends on iTerm2's accessibility tree, so an iTerm2 update or custom window style can change it. When a layout does not match, the helper stops and suggests `inspect --ui` for diagnosis.
- Typing into a split pane you are not in, without moving your focus, needs AppleScript permission and its `p:<id>`. With a `p1` style reference the helper needs `--interaction=foreground` and holds focus for a moment.
- `prompt` recognises the Claude Code prompt box. With other agents it stops without typing; use `send` for those.
- `wait` recognises shell prompts and Claude Code, and needs AppleScript permission. Programs such as `ssh`, `tmux` and other agents count as running until they exit. It tells you that a command ended, not whether it worked.
- Accessibility exposes only the title of a tab that is not showing, so using one without showing it needs AppleScript permission. `--visible`, `scroll`, and the arrow, Home, End, Page and Delete keys always need the tab to be showing.
- Input for a pane that is not showing is withheld while iTerm2 is set to broadcast typing to several panes in that window.
- For a tab that is showing, iTerm2 exposes the last 1,000 lines by default. Older lines remain unknown.

## Licence

[MIT](LICENSE).

This project is not affiliated with or endorsed by iTerm2.
