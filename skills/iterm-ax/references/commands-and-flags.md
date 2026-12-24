# Commands, Flags and Workflows

Detailed command behavior, flags, targeting, reading, search, scrolling, layout creation and terminal input. See [SKILL.md](../SKILL.md) for the quick workflow.

## Permissions and Interaction Modes

Start with `permissions` without `--request`: it checks `AXIsProcessTrusted()`, `CGPreflightPostEventAccess()` and live read-only AX reads against `com.googlecode.iterm2` (`AXRole`, `AXChildren`, `AXWindows`) in the current execution context without prompting.

- `ready` (exit 0): trust, live iTerm2 AX reads and post-event access all succeeded.
- `inspection-only` (exit 0): trust and live iTerm2 AX reads succeeded, but post-event keyboard access is unavailable in this execution context. Read-only inspection, listing, reading and search remain available.
- `permission-required` (exit 3): trust is missing or iTerm2 returned `api-disabled` (`-25211`).
- `unavailable` (exit 1): iTerm2 is not running, multiple iTerm2 app processes are running, or AX reads failed with another error.

Verify the approved host execution context with read-only `permissions` before recommending macOS System Settings. Only if access remains unavailable there, run `permissions --request` explicitly to prompt and open **System Settings → Privacy & Security → Accessibility**. The helper never grants permission or automatically replays a failed command.

All commands start in `--interaction=background`. Navigation, `panes`, reading, search, scroll, layout and input commands accept explicit `--interaction=foreground` to activate iTerm2 once before work. `permissions`, `inspect`, `windows`, `tabs` and `wait` reject foreground mode.

## Sharing iTerm2 With the User

iTerm2 delivers keystrokes to whichever pane it has focused, so focusing a pane for the helper also redirects the user's own typing. There is no accessibility route that types into a pane without focusing it.

| Situation                                                                      | Background (default)                                  | `--interaction=foreground`                                             |
| ------------------------------------------------------------------------------ | ----------------------------------------------------- | ---------------------------------------------------------------------- |
| Another app is in front                                                        | Works behind it. The user's keyboard is not affected. | Waits for a pause, brings iTerm2 forward, returns to the previous app. |
| iTerm2 is in front and the command would change the user's window, tab or pane | Refused before anything changes.                      | Waits for a pause, borrows focus, hands it back.                       |
| iTerm2 is in front and the target is already focused                           | Waits for a pause, then types.                        | Same.                                                                  |
| `switch-window`, `switch-tab`, `focus-pane`                                    | Waits for a pause, then moves the user there.         | Same, and brings iTerm2 forward.                                       |

- A pause means 0.8 seconds without a physical key press or click. After 10 seconds of activity the command stops having done nothing. Keystrokes the helper posts are not counted.
- If the user types or clicks while focus is borrowed, the command stops at once. `send` reports how much was typed (`typed.characters` of `typed.of`).
- `focusReturn` reports what was handed back: `pane`, `tab`, `window`, `app`. A click inside iTerm2 is taken as the user choosing where to be, so focus is left there (`left-to-user`).
- Navigation and layout commands leave focus where they put it, because that is what they are for. If one fails, its part is undone.
- These need iTerm2 in front: `new-window` and `new-tab`, because what they open takes the keyboard, and `split`, `--allow-clipboard` and any command that must move focus between split panes, because iTerm2 disables their menu items while another app is active.

## Discovery and Navigation

- `inspect [--window=REF]`: summarizes the main (or targeted) window, its tabs, active split panes, `cwd` (`AXDocument`), line counts, cursor lines, scroll positions and any blocking modal/sheet.
- `inspect --ui [--filter=TEXT] [--limit=N] [--depth=N] [--window=REF]`: captures bounded AX roles, subroles, identifiers, labels, bounds, advertised actions and settable attributes without performing any AX writes. Raw terminal buffer text on `AXTextArea` nodes is omitted (`contentOmitted: "terminal-content"`), and `AXSecureTextField` subtrees are redacted (`redacted: "secure-content"`).
- `windows`: lists open iTerm2 windows with stable `w:<cgWindowId>` references (or `wN` when an on-screen window ID is unavailable or duplicated), titles, subroles, state flags (`main`, `focused`, `minimized`, `fullscreen`, `modal`), bounds and tab/pane counts.
- `tabs [--window=REF] [--match=TEXT] [--processes]`: lists tabs `t1`..`tN` of every window, grouped by window, marking the tab each window is showing (`AXValue == 1` or `AXSelected == true`). `--window` narrows to one window; `--match` keeps titles containing `TEXT`, ignoring case. iTerm2 exposes only the title of a tab that is not showing, so its `cwd` and content need `read` or `panes` with `--tab`. Single-tab windows without a visible `AXTabGroup` return an implicit `t1` titled from `AXWindow.AXTitle`.
  - `--processes` adds `sessions` to every tab: one entry per split pane with its terminal device, the program in front, how long it has run and its folder. Sessions are not matched to `pN` references.
  - It works for hidden tabs without switching to them, never activates iTerm2 and does not open it when it is closed.
  - It asks iTerm2 through AppleScript which terminal each session uses, then reads `ps` and `lsof` for those terminals. Program names are reported and command-line arguments never are.
  - `at the zsh prompt, nothing running` means the shell itself is in front. It does not cover background jobs, or programs inside `tmux` or `ssh`, which show as `tmux` or `ssh`.
  - A window is reported only when AppleScript and accessibility agree on its number of tabs and which one is showing. Otherwise its tabs have `sessions: null` and `processes.status` is `partial`.
- `panes [--window=REF] [--tab=REF]`: lists split panes `p1`..`pN` in deterministic spatial order (top-to-bottom within an 8-point row tolerance, then left-to-right). Passing `--tab=REF` shows that tab in the same native run, then puts the previous one back. `focused` is `null` (`focus unknown`) when iTerm2 does not expose which pane has focus, which is normal for split windows other than its key window.
- `switch-window REF`: raises and makes main a verified window (`w:<id>`, `wN` or exact unique title). Already-main is a verified no-op. Minimized windows stop with an explicit error.
- `switch-tab REF [--window=REF]`: shows a tab and makes its window main.
  - `tN` is a position in the main window, or in `--window`.
  - Anything else is a title, looked up in every window unless `--window` narrows it. An exact title wins; otherwise a single title containing the text is used, ignoring case. Several matches stop with each candidate's `window/tab` reference.
  - Only `switch-tab` accepts part of a title. `--tab` on other commands needs `tN` or the exact title, so partial text never decides where input goes.
  - Presses the tab's `AXRadioButton` via `AXPress` (allowing iTerm2's real `AXEnabled == false` behavior on tab buttons) and verifies `AXValue == 1` and the main window afterward. A tab that is already showing in the main window is a verified no-op.
- `focus-pane pN [--window=REF] [--tab=REF]`: focuses split pane `pN` by making the target window main, ensuring the target tab is active, and cycling `AXMenuBar → Window → Split Pane → Select Split Pane → Next Pane` via `AXPress` at most `paneCount + 1` steps until the application's `AXFocusedUIElement` is the retained target `AXTextArea`. Needs iTerm2 in front unless the pane already has focus.

## Using a Pane Without Showing It

`panes`, `read`, `search`, `send`, `send-key` and `prompt` can use a pane whose tab is not showing without switching to it, taking focus or bringing iTerm2 forward. They ask iTerm2 through AppleScript, only when macOS already allows it. That is checked without prompting.

- **`--pane=p:<id>`** names a pane by iTerm2's permanent id. `panes --tab=REF` lists the ids of a hidden tab with split panes, and `tabs --processes` lists them for every tab with split panes. `read`, `search`, `send`, `send-key` and `prompt` accept one.
  - It finds the pane in any window, so `--window` and `--tab` are optional. If they are given and wrong, the command stops.
  - It also works while the tab is showing. That reaches a split pane without moving focus from the one the user is in.
  - It never shows a tab. If the pane cannot be used that way, the command stops and says why. `--visible`, `--allow-clipboard` and `--interaction=foreground` are rejected with it.
  - `focus-pane`, `scroll` and `split` need a position on screen, `p1`..`pN`.
- **`--tab=REF`** for a hidden tab works the same way in background mode. A tab with one pane needs nothing more and is reported as `p1`. For split panes, `read` and `search` take the pane in use in that tab, `search --all-panes` takes all of them, and input stops until you name one.
- A `--tab` command is done by showing the tab for a moment instead, with a `Note` saying why, when AppleScript is not allowed or does not answer, when `--pane=pN` names one of several hidden panes, and for the cases below.
- **Keys:** `enter`, `tab`, `escape`, `backspace`, `space` and `ctrl-*` are sent. `delete`, `up`, `down`, `left`, `right`, `home`, `end`, `page-up` and `page-down` are not, because what they send depends on the program and AppleScript does not say.
- **Prompts:** a greyed-out suggestion, which a newly started agent shows, looks the same as a draft without the cursor. In a hidden tab, one typed character settles it: a suggestion disappears and the message follows, while a draft gets the character taken back out and the command stops. With `p:<id>` in a tab that is showing, any text in the box stops the command before typing, because the user may be typing there. Use the pane's `pN` reference instead.
- **Broadcasting:** input is withheld if iTerm2 is set to send typing in that window to several panes at once (`Shell → Broadcast Input`), because the text would reach the others too.
- Nothing is sent a second time. If iTerm2 stops answering partway, the command stops with `inputMayHaveBeenSent: true`.

## Waiting for a Pane

`wait (--pane=pN|p:ID | --tab=REF | --window=REF) [--timeout=1..3600]` returns when the pane needs attention. It looks twice a second, reads through AppleScript, and never switches tabs, takes focus or brings iTerm2 forward.

| Outcome     | Meaning                                                                          | Exit code |
| ----------- | -------------------------------------------------------------------------------- | --------- |
| `finished`  | A shell is at its prompt with nothing running                                    | 0         |
| `idle`      | Claude Code has stopped working and its prompt box is open                       | 0         |
| `question`  | Claude Code is asking a question or for permission. Leave the answer to the user | 4         |
| `closed`    | The pane was closed                                                              | 4         |
| `timed-out` | It was still busy after `--timeout` seconds (60 by default)                      | 4         |

- A target is required, because the pane in use may be your own. `--window` alone means the tab that window is showing. A tab with several split panes needs `--pane=p:<id>`.
- The pane is always reported as `p:<id>`, and is followed by that id if its tab is moved or renumbered.
- A state has to last 1.5 seconds before it counts. A command that takes longer than that to start can be missed, so check that it started if that matters.
- `finished` says that a command ended, not that it worked. Add `; echo exit=$?` to the command and read the pane to find out.
- `idle` also covers a prompt box that holds a draft. `prompt` checks for one before typing.
- Only shell prompts and Claude Code are recognised. `ssh`, `tmux`, editors and other agents count as running until they exit.
- It holds the activity lock only until the helper is ready, so other commands can run while it waits.
- It needs macOS to allow AppleScript for iTerm2, and stops with the next step when that is missing. It never shows the permission prompt.

## Reading, Searching and Scrolling

- `read [--window=REF] [--tab=REF] [--pane=pN|p:ID] [--visible | --tail=N | --from-line=N --to-line=N]`:
  - Defaults to `--tail=80` (trailing 80 lines, accepts 1–5000).
  - `--visible` returns the lines on screen, worked out from where the text sits inside its scroll area. It falls back to `AXVisibleCharacterRange` when that geometry is missing, because iTerm2 reports the whole buffer there.
  - A tab that is not showing is read without switching to it, as described above. Otherwise it is shown for the read and the previous tab is put back. If the user changes tab meanwhile, the read is repeated or stopped, never mislabeled.
  - Line numbers of a hidden tab count from the start of its scrollback. Once the tab is showing, iTerm2 exposes only its last 1,000 lines by default, so numbers from one do not carry over to the other. A very long scrollback can take iTerm2 a moment to hand over.
  - `--from-line=N` / `--to-line=N` slices a 1-based inclusive line range (bounded to at most 5,000 lines per call).
  - `--visible`, `--tail`, and `--from-line`/`--to-line` are mutually exclusive.
  - Reading a non-focused split pane (`--pane=p2`) reads its `AXTextArea` directly without changing pane focus.
- `search QUERY [--window=REF] [--tab=REF] [--pane=pN|p:ID | --all-panes] [--context=N] [--ignore-case] [--limit=N]`:
  - Searches exposed terminal text for literal `QUERY` (1–200 characters, no control characters).
  - `--all-panes` scans every split pane in the tab; cannot combine with `--pane`.
  - A hidden tab is searched without switching to it under the same conditions as `read`.
  - `--context=0..10` (default 1) includes surrounding lines; `--limit=1..200` (default 50) caps returned matches.
  - Purely read-only: never opens iTerm2's Find bar or modifies selection.
- `scroll up|down|top|bottom [--pages=N] [--window=REF] [--tab=REF] [--pane=pN]`:
  - `up` / `down` move `AXScrollBar.AXValue` by one viewport per page, up to `--pages=N` (1–20, default 1), stopping early at `at-top`, `at-bottom` or `no-progress`.
  - `top` / `bottom` set `AXScrollBar.AXValue` to `0.0` or `1.0`.
  - A pane without scrollback stops with an explicit message. A hidden scroll bar does not mean no scrollback: macOS hides idle bars.

## Terminal Input and Layout Creation

- `send --text=TEXT [--submit] [--allow-clipboard] [--window=REF] [--tab=REF] [--pane=pN|p:ID]`:
  - Accepts 1–4000 characters; newlines and tabs are allowed, other control characters are rejected (use `send-key`).
  - Text for a pane that is not showing goes to that pane by id, as described above, and needs no focus. The rest of this list is about a pane that is showing.
  - Verifies no modal/sheet blocks the window, waits up to 2 seconds for held modifier keys or mouse buttons to be released, checks the window ID, and checks before every chunk that the target `AXTextArea` is the application's `AXFocusedUIElement`.
  - Default mode posts Unicode `CGEvent` chunks directly to iTerm2's PID without touching the clipboard. It works while another app is in front when the target pane already has focus in its window.
  - With `--allow-clipboard` (needs iTerm2 in front), preserves up to 64 clipboard items / 16 MiB with an ownership lease tag, invokes `Edit → Paste`, and restores the clipboard on a best-effort basis while preserving any newer user copy.
  - Sends one Return key only when `--submit` is explicitly passed.
- `send-key KEY [--window=REF] [--tab=REF] [--pane=pN|p:ID]`:
  - Sends one key from the strict allowlist: `enter`, `tab`, `escape`, `backspace`, `delete`, `space`, `up`, `down`, `left`, `right`, `home`, `end`, `page-up`, `page-down`, `ctrl-c`, `ctrl-d`, `ctrl-z`, `ctrl-l`, `ctrl-a`, `ctrl-e`, `ctrl-u`, `ctrl-k`, `ctrl-w`, `ctrl-r`.
- `prompt --text=TEXT [--from=NAME|--no-label] [--window=REF] [--tab=REF] [--pane=pN|p:ID]`: gives a message to a coding agent running in the pane.
  - Types only when the pane shows a Claude Code prompt box (a `❯` line between two rules) that holds the cursor and no draft. A question, a permission request, a shell or another agent stops it with nothing typed.
  - In a pane that is not showing, the box must be the last thing on screen. One character is typed and seen in the box before the rest.
  - Hints such as `Try "..."` look like typed text but leave the cursor in front of them. If the text turns out to be a draft, the one character typed is removed, wherever the cursor was, and the command stops. It also stops if the box ignores the character, as in vim's normal mode.
  - Sends `[Automated message from NAME via iterm-ax, not typed by the user] TEXT`. `NAME` defaults to `another agent` and takes up to 60 characters without brackets. The label also stops text such as `/clear` or `!ls` from running as a command. When the user asks for one of those, use `send` without `--submit`, read the prompt box, then `send-key enter`.
  - `--no-label` sends TEXT alone, for a tool whose owner has chosen that its messages arrive without the label. It cannot be combined with `--from`. Because nothing then stops TEXT from running as a command, it is refused if it starts with `/`, `!`, `#`, `&`, `?`, `@`, `:` or `\`, or is only `exit` or `quit`. In a tab that is showing, it stops at any text in the box, hints included.
  - Accepts 1–4000 characters. Newlines stay inside the message. Tabs are rejected, because agents treat them as a command.
  - Presses Return once, after the prompt box shows the whole message and nothing else. It never presses it again.
  - Watches the pane for up to 3 seconds and reports `prompt.outcome`: `started`, `queued` (the agent is busy and reads it later) or `unconfirmed` (submitted, but the screen does not show what became of it). `started` means the agent took the message, not that it finished: use `wait`, then `read` for the reply.
- `new-window`: invokes `Shell → New Window`, then finds the one window that was not there before and reports it with its tab and pane. Takes no target flags. The new window keeps the keyboard. If several windows appear at once, it stops and asks you to choose with `windows`. Needs iTerm2 in front. The shell may still be starting, so `read` the pane before you `send` to it.
- `new-tab [--window=REF]`: invokes `Shell → New Tab` on the verified main window and confirms tab count increased by 1. Needs iTerm2 in front, because iTerm2 brings itself forward whenever it opens a tab.
- `split horizontal|vertical [--window=REF] [--tab=REF] [--pane=pN]`: invokes `Shell → Split Horizontally with Current Profile` or `Split Vertically with Current Profile`, confirms pane count increased by 1 and reports the new pane. Needs iTerm2 in front. Pane references are positions, so run `panes` again after a split.

## Concurrency Lock

Cooperating helper invocations acquire an exclusive directory lock at `~/.cache/iterm-ax/active.lock` and wait up to 30 seconds by default (`--lock-timeout=0..120`). Waiting is cancellable and never automatically deletes a lock owned by another PID. `wait` releases the lock before it starts watching.
