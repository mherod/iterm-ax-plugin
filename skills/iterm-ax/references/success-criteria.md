# Success Criteria

Verification checklist for iTerm AX helper behavior and acceptance checks. See [SKILL.md](../SKILL.md) for the main workflow.

## Success Criteria

- [ ] `permissions` checks process trust, post-event access and live iTerm2 AX reads (`AXRole`, `AXChildren`, `AXWindows`) with `permissionScope: "current-execution-context"`, returning exit 0 (`ready`/`inspection-only`), exit 3 (`permission-required`) or exit 1 (`unavailable`).
- [ ] `inspect` summarizes active window, tabs, split panes, observed `cwd`, line counts, cursor line, scroll position and modal state without mutating desktop focus or window order.
- [ ] `inspect --ui` returns bounded capture-local hierarchy and capability diagnostics while omitting raw terminal buffers (`terminal-content`) and redacting `AXSecureTextField` subtrees (`secure-content`).
- [ ] `windows`, `tabs` and `panes` return accurate deterministic references (`w:<id>`/`wN`, `tN`, spatial `pN`) including single-tab windows with hidden `AXTabGroup` (`implicit: true`).
- [ ] `tabs` lists the tabs of every window with `--window` and `--match` filters, and `switch-tab` finds a title in any window, brings that window to main, and lists the candidates when several match.
- [ ] `tabs --processes` names the program, running time and folder of every tab, including hidden ones, with the same app in front and the same tab showing before and after. It never reports command-line arguments, and reports nothing rather than guess when a window cannot be matched.
- [ ] Text and keys reach only the requested split pane, including when another pane of the same tab had focus.
- [ ] Background commands never change the window, tab or pane the user is in. Foreground commands wait for a pause, stop when the user types or clicks, and report what they handed back in `focusReturn`.
- [ ] `switch-window`, `switch-tab` and `focus-pane` treat already-active targets as verified no-ops, handle iTerm2's `AXEnabled == false` tab `AXRadioButton` controls cleanly, and verify the post-action target before reporting success.
- [ ] `read` supports `--tail=N`, `--visible` and `--from-line=N --to-line=N`, strips terminal escapes in plain text while retaining exact lines in JSON, and reports explicit `coverage.complete: false` with continuation hints.
- [ ] `search` scans exposed buffers in one pane or `--all-panes` without opening iTerm2's Find bar, respecting `--context`, `--ignore-case` and `--limit`.
- [ ] `read` and `search` return the text of a hidden tab with `source: "applescript"`, with the same app in front and the same tab showing throughout. They never cause a macOS permission prompt, and when the tab has to be shown instead, a note says why.
- [ ] `panes` lists the split panes of a hidden tab as `p:<id>`, and `read`, `search`, `send`, `send-key` and `prompt` reach exactly that pane without changing the app, window, tab or pane in front. Unknown ids, unnamed split panes, broadcasting and keys whose bytes are uncertain stop with nothing sent.
- [ ] `scroll` supports `up`, `down`, `top` and `bottom` with bounded `--pages=N`, no-progress detection and before/after scroll telemetry.
- [ ] `send` and `send-key` enforce held-input, modal, window-ID and exact focused-pane checks, support opt-in `--allow-clipboard` with preservation/restoration, enforce the strict `NamedTerminalKey` allowlist, and report `inputMayHaveBeenSent` accurately on failure without auto-replay.
- [ ] `prompt` sends only the requested message from a Claude Code prompt box without a draft. The optional `--from` value stays in the JSON receipt. The helper refuses command-like text, leaves questions and shells untouched, presses Return once after the box shows the whole message, and reports `started`, `queued` or `unconfirmed`. A draft keeps its text and cursor position. A newly started agent in a hidden tab can be prompted without showing the tab.
- [ ] `wait` reports `finished`, `idle`, `question`, `closed` or `timed-out` for one named pane, exits 0 only for the first two, and leaves the app, window, tab and pane in front unchanged. Other commands can run while it waits.
- [ ] `new-tab` and `split` act via verified `AXMenuBar` items and verify tab/pane count growth before reporting success.
- [ ] `new-window` acts via a verified `AXMenuBar` item and reports only a window that was not there before.
- [ ] All five manifests (`package.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.codex-plugin/plugin.json`) plus `.agents/plugins/marketplace.json` pass `bun run validate`.
- [ ] All Bun unit tests and the compiled Swift native guard harness (`bun run test`) pass cleanly with synthetic fixtures only.
