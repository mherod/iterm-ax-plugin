# Swift Native Implementation

The Bun wrapper compiles the explicit Swift source bundle declared in `scripts/iterm-native-build.mjs` using `/usr/bin/xcrun swiftc` with `AppKit` and `ApplicationServices`, ad-hoc signs it with `/usr/bin/codesign`, and caches the executable under `~/.cache/iterm-ax/<sha256>/iterm`. No npm dependencies, Python API daemons or tmux sessions are required. AppleScript is used in two places: `scripts/iterm-programs.mjs` for `tabs --processes`, and `scripts/native/ITermScripting.swift` to read or write one named pane without showing it.

## Source Layout

| File | Responsibility |
|---|---|
| `scripts/iterm.mjs` | CLI lifecycle, lock acquisition, bundle capture/build, timeout/cancellation and output dispatch. |
| `scripts/iterm-native-build.mjs` | Explicit source membership, SHA-256 content-framed cache identity, immutable snapshot compilation, ad-hoc signing and native guard bundle replacement. |
| `scripts/iterm-process.mjs` | Subprocess runner with SIGINT→SIGTERM escalation for `swiftc` and SIGTERM for native runs. |
| `scripts/iterm-lock.mjs` | Exclusive directory activity lock (`active.lock` + bounded `owner.json`), PID liveness diagnostics and ownership-checked release. |
| `scripts/iterm-interaction.mjs` | Foreground allowlist, pure wrapper-to-native argument builder (`nativeCommandArgs`) and foreground evidence extraction. |
| `scripts/iterm-output.mjs` | Independent JS validation and semantic projection of all native receipts. |
| `scripts/iterm-ui.mjs` | Independent JS validation and concise rendering of `inspect --ui` and after-error observations. |
| `scripts/iterm-format.mjs` | Pure CLI parser (`parseCLI`), ANSI/control stripping and text/JSON formatting. |
| `scripts/iterm.swift` | Signal handling, `ITermAXProbe`, permissions, native arg parsing, command orchestration and marked `// MARK: - Command entry point`. |
| `scripts/native/ITermAX.swift` | Shared errors, `AXProfile` (`ITERM_AX_PROFILE`), batched `liveAttrs`, `AXWalkMemo`, cycle-safe `tree()`, iTerm2 window/tab/pane discovery, spatial pane ordering, `AXDocument` CWD parsing, line slicing and literal search. |
| `scripts/native/ITermUI.swift` | Read-only `inspect --ui` bounded diagnostic capture, secure-field redaction, `terminal-content` omission and after-error observations. |
| `scripts/native/ITermSharing.swift` | Sharing iTerm2 with its user: when focus may be taken (`focusDecision`), waiting for a pause in physical input, noticing the user mid-command, and handing back pane, tab, window and app (`SharedFocus`). |
| `scripts/native/ITermInteraction.swift` | Interaction mode parsing, `heldInput()`, `ForegroundInteraction`, covered-window geometry, `AXMenuBar` lookup, tab/button press helpers, strict `NamedTerminalKey` allowlist, Unicode `CGEvent` posting and guarded `withPasteClipboard`. |
| `scripts/native/ITermPrompt.swift` | Prompting an agent: finding the prompt box (`findPromptBox`), telling a draft from a hint, the sender label, typing and submitting (`deliverPrompt`), and what became of the message (`sightPrompt`). |
| `scripts/native/ITermScripting.swift` | Using a pane that is not showing: the permission check that never prompts (`mayScriptITerm`), the script (`itermScript`, whose `writepane` handler is the only one that changes anything), finding the pane by tab or id (`routeByTab`, `routeById`) and matching it to the accessibility tabs (`tabsAgree`), sending (`ScriptedWriter`), and the reason given when the tab has to be shown instead (`ScriptingBlock`). |

## Observed iTerm2 AX Details

Verified live against iTerm2 3.x (`com.googlecode.iterm2`):

1. **Tabs:** Multi-tab windows expose `AXTabGroup` with `AXTabs` (`AXRadioButton`). Tab titles live in `AXDescription` (or `AXTitle` on native tabs), active state lives in `AXValue == 1` (or `AXSelected == true`), and `AXRadioButton` controls often report `AXEnabled == false` while still supporting `AXPress`. Single-tab windows with hidden tab bars omit `AXTabGroup` and are represented as an implicit `t1`. A tab that is not showing exposes only its title and state, never its panes. AppleScript's `text` of a session covers its whole scrollback, although iTerm2's dictionary calls it the visible contents, while `AXValue` stops at the advanced setting `numberOfLinesForAccessibility` (1,000 by default). Pressing a tab in a window that is not key switches it without taking key or bringing iTerm2 forward.
2. **Split Panes:** Nested `AXSplitGroup` → `AXScrollArea` → `AXTextArea` + `AXScrollBar`. Terminal panes expose `AXDescription == "shell"`, `AXDocument` (`file:` URL of CWD when available), `AXValue`, `AXNumberOfCharacters`, `AXVisibleCharacterRange`, `AXSelectedTextRange`, `AXSelectedText`, `AXInsertionPointLineNumber` (counted from 0), and settable `AXValue` on `AXScrollBar`. The second cell of a wide character such as an emoji is a NUL in `AXValue`. Nesting a split rebuilds the elements of panes that already existed.
3. **Pane Focus:** Every split pane reports `AXFocused == true`, so that attribute proves nothing in a split window. Only the application's `AXFocusedWindow` and `AXFocusedUIElement` identify the pane that receives keystrokes, and only for the key window. `AXTextArea` does not expose `AXFocused` as settable, and writes to `AXFocusedUIElement`, `AXSelectedText` and `AXReplaceRangeWithText` are accepted without effect. `focus-pane` therefore uses `AXMenuBar → Window → Split Pane → Select Split Pane → Next Pane` via bounded `AXPress` cycling until `AXFocusedUIElement` is the retained target pane.
4. **Background Limits:** While another app is active, the split, `Edit → Paste` and `Next Pane` menu items are disabled, and `AXPress` on them returns success without effect. `Shell → New Tab` works but activates iTerm2. Keystrokes posted to iTerm2's PID still reach its key window's focused pane, and setting `AXMain` makes a window key without bringing iTerm2 forward.
5. **Scrolling:** `AXScrollArea` advertises `AXScrollUpByPage` and `AXScrollDownByPage`, but both return `-25205` and scroll the opposite way, so the helper moves `AXScrollBar.AXValue` instead. `AXHidden` on the bar only means macOS has hidden an idle bar; `AXEnabled == false` means there is no scrollback. `AXVisibleCharacterRange` always covers the whole buffer, so the viewport comes from `AXBoundsForRange` of the first character against the scroll area.
6. **Physical Input:** `CGEventSource.secondsSinceLastEventType(.hidSystemState, ...)` counts hardware events only. Events posted with `postToPid` do not reset it, which is how the helper tells the user's typing from its own.
7. **Native Guard Harness:** `scripts/iterm-native.test.mjs` uses `nativeGuardBundle` to replace only the uniquely marked `// MARK: - Command entry point` block with Swift assertions and compiles/executes the real Swift modules against stubbed inputs, including a wrapper-to-native CLI seam check across every command.
