# Text and JSON Output

The Bun entrypoint defaults to concise plain text. Always invoke the bundled wrapper (`scripts/iterm.mjs`); direct Swift execution produces the internal accessibility receipt instead.

| Option | Output |
|---|---|
| Default, or `--format=text` | Concise plain text with ANSI/control sequences stripped, line numbers, observed `cwd`, cursor line, scroll percentage and actionable next commands |
| `--format=json` | Validated semantic schema (`schemaVersion: 1`) with full captured line arrays, bounds, ranges, coverage metadata and structured `{command, args}` navigation objects |
| `--format=full-json` | Raw native receipt including PID, desktop samples, recovery steps and coordination timing |

Format flags may precede or follow the command. Use `--` before a literal flag-like query (for example `search -- '--format=json'`).

## Compact JSON Envelope

All structured `--format=json` outputs include:

| Field | Meaning |
|---|---|
| `schemaVersion` | Always `1` |
| `operation` | Executed command name |
| `status` | `ok`, `stopped`, or (for `permissions`) `ready`, `inspection-only`, `permission-required`, `unavailable` |
| `observedAt` | ISO-8601 UTC timestamp of the observation |
| `window` | `{index, ref, windowId, title, subrole, main, focused, minimized, fullscreen, modal, tabCount, paneCount, bounds, navigation}` |
| `tab` | `{index, ref, title, active, implicit, hasCloseButton, canPress, navigation}` |
| `pane` | `{index, ref, description, cwd, focused, bounds, characterCount, lineCount?, cursorLine, selectedTextLength, scrollPosition, scrollBarHidden, scrollBarSettable, scrollable, scrollActions, visibleCharacterRange, selectedTextRange, navigation}`. `focused` is `null` when iTerm2 does not expose which pane has focus. `cursorLine` counts from 1. A pane named `p:<id>` has `index: null`. Panes reached through AppleScript add `columns` and `rows` |
| `windows` (for `tabs`) | `[{window, tabs}]`, with `match`, `windowCount` and `totalTabs` beside it. With `--match`, windows without a match are left out |
| `sessions` (on each tab, for `tabs --processes`) | `[{ref, tty, program, shellOnly, runningSeconds, cwd}]`, one per split pane, where `ref` is its `p:<id>`, or `null` when the tab could not be matched. `program` is `null` when nothing could be read for that terminal |
| `processes` (for `tabs --processes`) | `{status, reason?, next?}`. `status` is `ok`, `partial` or `unavailable`. The tab list is still complete, and the exit code still `0`, when it is not `ok` |
| `source` (for `panes`), `read.source`, `search.source` | `accessibility`, or `applescript` for a pane used without showing it. With `applescript`, `focused`, `bounds`, `cursorLine` and `scrollPosition` of the pane are `null`. For a hidden tab `coverage.scope` is `hidden-tab-buffer`, or `hidden-tab-panes` for `panes` |
| `delivery` (for `send`, `send-key`, `prompt`) | `{method, submit, characterCountBefore, characterCountAfter, cursorLineBefore, cursorLineAfter, bufferChanged}`. `method` is `applescript` for a pane used without showing it, and the cursor lines are then `null` |
| `switch` (for `switch-tab`) | `{requested, attempted, changed, tabChanged, windowChanged, from, to, fromWindow, toWindow}` |
| `created` (for `new-window`) | `{windowCountBefore, windowCountAfter}`, beside the new `window`, `tab` and `pane` |
| `prompt` (for `prompt`) | `{from, message, outcome, boxBefore, boxAfter}`. `message` is the labelled text as sent, `outcome` is `started`, `queued` or `unconfirmed`, `boxBefore` is `empty` or `hint` (never `hint` for a pane named by id in a tab that is showing), and `boxAfter` is what the prompt box showed last, or `null` if it was not showing |
| `wait` (for `wait`) | `{outcome, ready, waitedSeconds, timeoutSeconds, program}`, beside a `pane` that holds only its `p:<id>` and `navigation`. `outcome` is `finished`, `idle`, `question`, `closed` or `timed-out`. `ready` is `true` for the first two, which exit 0. The others exit 4. `program` is the name of the program in front, or `null` |
| `typed` | On a stopped `send` or `prompt`: `{characters, of}`, how much of the text had been typed |
| `focusReturn` | Present when the command borrowed focus: `{state, returned, missed?, userIntervened}`. `state` is `returned`, `incomplete` or `left-to-user`; items are `pane`, `tab`, `window`, `app` |
| `coverage` | `{scope, complete: false, ...}` making partial/exposed buffer boundaries explicit |
| `navigation` | Structured `{command, args}` hints for follow-up reads, tab switches, pane focus or scrolling |
| `interaction` | Present only when `--interaction=foreground` was requested; reports activation state and `focusRestoration`, which repeats `focusReturn.state`, or is `none` when nothing had to be handed back |
| `recovery` | Present when window-coverage or clipboard-restoration notes apply, or when a hidden tab could not be used without showing it |

## Display Caps

- `read` text mode displays up to 200 trailing lines of the requested slice, labeling omitted earlier lines and pointing to `--format=json` for every selected line (up to 5,000 lines per request).
- `search` text mode displays up to 30 matches per pane with shortened context lines (160 chars) and points to `--format=json` for all matches up to `--limit` (1–200).
- `inspect --ui` caps returned nodes at `--limit` (default 80, max 500), depth at `--depth` (default 20, max 40), and omits raw `AXTextArea` buffer strings.
