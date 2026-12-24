# Agent guide

## Skill source of truth

`skills/iterm-ax` is the only copy of the skill. Edit it here directly; there is no upstream copy or export step.

- **DO** keep real terminal data out of the repo. Everything here is public, and no redaction runs before commit. Fixtures, docs, tests, commit messages and issues use synthetic windows, tabs, paths and terminal text (such as `w:1001`, `zsh (example)` and `/Users/example/project`), never ones observed in a live session.
- **DO** bump the patch version in all five manifests (`package.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `.codex-plugin/plugin.json`) with every change under `skills/`, then run `bun run check:manifests`. Installed copies compare that version, so an unbumped change never reaches them.
- **Check:** `bun run check:manifests` and `bun test skills/iterm-ax/scripts` pass before every commit that touches `skills/`.

## Developing the skill

Paths below are relative to `skills/iterm-ax`.

### iTerm2 accessibility layout details

Observed live on iTerm2 3.x (`com.googlecode.iterm2`):

- Terminal windows expose `AXStandardWindow` under `AXApplication.AXWindows`, with `AXMain`, `AXFocused`, `AXMinimized`, `AXFullScreen`, `AXModal`, `AXTitle` and `AXRaise`.
- Multi-tab windows expose an `AXTabGroup` with `AXTabs` containing `AXRadioButton` tabs. Tab titles live in `AXDescription` (or `AXTitle` on native tab bars). Active tabs have `AXValue == 1` (not `AXSelected`). Crucially, iTerm2's tab radio buttons often report `AXEnabled == false` while still advertising and executing `AXPress`. Never reject a tab `AXPress` solely because `AXEnabled` is `false`.
- Single-tab windows with hidden tab bars omit `AXTabGroup`. Treat the window's terminal split tree as an implicit `t1` tab titled by `AXWindow.AXTitle`.
- Split panes live under `AXGroup` → `AXSplitGroup` (possibly nested) → `AXScrollArea` → `AXTextArea` + `AXScrollBar`. Terminal panes expose `AXDescription == "shell"` (or live inside an `AXScrollArea` under `AXSplitGroup` with `AXVisibleCharacterRange` and `AXInsertionPointLineNumber`). `AXDocument` holds a `file:` URL string of the session's current working directory when available.
- **DON'T** use a pane's `AXFocused` as proof of focus: every split pane reports `true`. Only the application's `AXFocusedWindow` and `AXFocusedUIElement` say where keystrokes go (`holdsInputFocus`), and only for the key window.
- `AXTextArea` does **not** expose `AXFocused` as settable, and no other attribute moves focus or inserts text. Pane focus switching uses `AXMenuBar` → `Window` → `Split Pane` → `Select Split Pane` → `Next Pane` via bounded `AXPress` cycling against the verified main window and active tab, confirming `AXFocusedUIElement` is the target pane.
- While another app is active, iTerm2 disables its split, `Edit` → `Paste` and `Next Pane` menu items, yet `AXPress` on them still returns success. Call `requireFrontmost` before using them, and check `AXEnabled` through `pressEnabled`.
- `AXScrollUpByPage` and `AXScrollDownByPage` return an error **and scroll the opposite way**. Set `AXScrollBar.AXValue` instead.
- `AXVisibleCharacterRange` covers the whole buffer. Use `visibleLines`, which works from geometry.
- **DO** add each newly observed iTerm2 structure as an additional accepted shape beside the existing one. **DON'T** replace the old shape.
- **DO** change both verification layers together: the native check in `scripts/iterm.swift` or `scripts/native/*.swift`, and the independent JS check in `scripts/iterm-output.mjs` or `scripts/iterm-ui.mjs`.
- **DO** capture live structure first with `bun scripts/iterm.mjs inspect --ui --filter=ROLE --format=json`, and keep terminal buffer bodies redacted in `inspect --ui`.

### Sharing iTerm2 with its user

The user is often typing in iTerm2 while a command runs, so taking focus redirects their keystrokes. `scripts/native/ITermSharing.swift` owns the rules.

- **DO** call `claimFocus` after choosing the window and before the first change, in every command that can switch a window, tab or pane or send input.
- **DO** record each change (`tookWindow`, `changedTab`, `changingPane`) so `handBack` can undo it. `emit` calls `handBack` on every path.
- **DO** use `sampleDesktop` before an action, where it may stop the command, and `noteDesktop` after one, where delivered work must not be reported as a failure.
- **DO** give refusals a `GuidedError` with the exact next step.
- **DO** judge a new approach by whether it interrupts the user: taking the foreground, moving their focus or switching their tab. AppleScript is allowed where it avoids that. Keep it in `scripts/iterm-programs.mjs` (what is running) and `scripts/native/ITermScripting.swift` (finding, reading or writing one named pane).
- **DON'T** let AppleScript activate, open or rearrange iTerm2. Its only change is `writepane`, which writes requested input to a pane named by id. **DON'T** cause a permission prompt the user did not expect, which is itself an interruption. Only `tabs --processes`, a flag, may show the prompt. Default behaviour checks `mayScriptITerm`, which never prompts, and falls back when the answer is no.
- **DO** attribute AppleScript text to a tab only when AppleScript and accessibility agree on the tab count and which tab is showing, before and after the read.
- **DO** address AppleScript windows by `id`. A position, including `repeat with w in windows`, points at a different window once the user clicks another one.
- **DO** name a split pane in a hidden tab by iTerm2's session id, `p:<id>`. AppleScript gives no pane positions, so never map its order to `p1`..`pN`.
- **DON'T** retry or fall back to keystrokes once `writepane` has been called: iTerm2 may have taken the text without answering. Throw `ScriptedWriteStopped` and keep `inputMayHaveBeenSent`.
- **DO** check `isBroadcastSource` on every pane of the window before writing, and withhold the input if any pane is broadcasting.
- **DON'T** use `contents of x` on a script variable inside `tell application`. iTerm2 defines `contents` for its panes, so it fails with -1728. Use `item n of list`.
- **DON'T** compile `itermScript` in the guards. CI has no iTerm2 to supply its dictionary, so prove script changes in a scratch window.
- **DON'T** add an operation without placing it in `navigationOperations`, `layoutOperations`, `keyboardOperations` or none of them on purpose, with a `focusDecision` guard test.

### Prompting an agent

`scripts/native/ITermPrompt.swift` recognises the Claude Code prompt box: a rule, a `❯` line, indented continuation lines and another rule, with the terminal cursor inside.

- **DON'T** treat `❯` as proof of a prompt box. Questions and permission requests mark the selected answer with it and also hold the cursor, so Return there answers for the user. Refuse whenever the shape does not match exactly.
- **DON'T** tell a hint from a draft by its words. The text looks the same through accessibility; only the cursor position (`AXSelectedTextRange`) differs. AppleScript gives no cursor, so in a hidden tab `deliverPrompt` types one character: a hint is replaced by it, a draft takes it in and gets it back out with one backspace.
- **DON'T** test a box that way, or press backspace after an unexpected change, while its tab is showing. The user may be typing there, and the backspace would remove their character.
- **DON'T** compare the transcript with the message exactly. It is rendered as Markdown, so `submittedCopies` compares letters and digits.
- **DO** use ctrl-j (`promptNewline`) for a new line. Return submits.
- **DO** support another agent by adding its observed prompt box beside this one, with guard tests for its questions as well as its empty, hint and draft states.

### Waiting for a pane

`scripts/native/ITermWait.swift` decides when a pane needs attention.

- **DON'T** read AppleScript's `is processing` as "a command is running". It means the pane was drawn to in the last two seconds: false during `sleep`, true while the user types.
- **DO** call a shell free only when it leads the terminal's foreground process group and has turned `ICANON` off to edit a line. Builtins such as `read` leave it on, and a script can run a raw program under a shell.
- **DO** make a state hold for `waitHold` before reporting it. A command sent a moment ago may not have started, and an agent shows an empty prompt box between steps.
- **DON'T** let `wait` take focus, show a tab or keep the activity lock while it watches, since it can run for an hour.
- **DO** follow the pane by its id. Closing a tab renumbers the ones after it.
- **DO** keep exit code 0 for `finished` and `idle` only, so `wait && send` cannot type into a question or a running program.

### Accessibility read cost

Round trips to iTerm2 dominate wall time; JS parsing and formatting stays fast. Measure with `ITERM_AX_PROFILE=1 bun scripts/iterm.mjs COMMAND`, which prints one `ax-profile` line (counts and milliseconds only) to stderr.

- **DO** read several attributes of one element with `liveAttrs` (one round trip) instead of repeated `attr`/`string` calls.
- **DO** wait with `axPause(until:)` or `settle()`, and call `AXWalkMemo.invalidate()` before any new call that can change iTerm2. **DON'T** call `RunLoop.current.run` directly.
- **DO** use `liveAttr` where a check must observe iTerm2 at that instant. **DON'T** cache `AXChildren`, `AXValue` or `AXFocused` in the walk memo.
- **Check:** `walk`, `batch`, `read` and `memo` counts in the profile line before and after a change; `ITERM_AX_PROFILE=sites` adds one `ax-walk FILE:LINE walks=N nodes=N` line per `tree()` call site.

### Before committing

- **DO** build after every Swift edit: `bun scripts/iterm.mjs permissions` compiles the helper, and `bun test skills/iterm-ax/scripts/iterm-native.test.mjs` compiles and runs the native guard bundle.
- **DON'T** run mutating commands (`send`, `send-key`, `prompt`, `new-window`, `new-tab`, `split`, `switch-tab`) against the user's live terminal sessions as a routine check. When live proof is needed, open a scratch window with `new-window`, target it by `w:<windowId>`, and close it afterwards.

## Public copy

Applies to the GitHub repo description, README intro, plugin manifest descriptions (`plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`) and marketplace listings.

- **DO** lead with the main selling point: the plugin drives the iTerm2 app you already have open through the macOS accessibility API, so there is no Python API server, no AppleScript automation setup and no tmux wrapper.
- **DO** keep the tone plain and factual, with at most one emoji.
- **DON'T** use dashes as punctuation (em dash `—`, en dash `–` or a spaced hyphen). Split the sentence or use a comma instead.
- **DON'T** imply the plugin acts on its own. It sends text, sends named keys, prompts other agents, opens windows or tabs and splits panes only when asked, and never closes tabs, panes or windows or changes iTerm2 settings.
