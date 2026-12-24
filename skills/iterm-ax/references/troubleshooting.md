# Troubleshooting

Symptom-by-symptom recovery for the `iterm-ax` helper. Inspect live iTerm2 state before any retry, and never replay an input command whose output reports `inputMayHaveBeenSent: true`.

| Symptom | Remedy and continuation |
|---|---|
| `permission-required` (exit 3) | The result describes the current execution context. Verify the approved host execution context with read-only `permissions` through the runner's normal approval mechanism first. Stop if denied. Only if access remains missing in that approved context, run `permissions --request` to open **System Settings → Privacy & Security → Accessibility**, grant access to the host app macOS names, then rerun `permissions`. |
| `inspection-only` (exit 0) | AX reads succeed, so `inspect`, `windows`, `tabs`, `panes`, `read` and `search` work, but `CGPreflightPostEventAccess()` is false so `send`, `send-key` and `prompt` are blocked. Check input/Accessibility access for the host app in System Settings, then rerun `permissions`. |
| `unavailable` (exit 1) — `not-running` or `ambiguous` | Open iTerm2 (or leave a single iTerm2 app instance running), then rerun `permissions`. |
| `Window ... matched N iTerm2 windows` or `Tab title ... matched N tabs` | Titles are duplicated. Run `windows` or `tabs` and pass the unambiguous `w:<windowId>`, `wN` or `tN` reference instead of the title. |
| `Window ... is minimized` | Unminimize the window in macOS before running `switch-window`, `focus-pane`, `send` or `split`. |
| `An open AXSheet / AXDialog blocks this iTerm2 window` | Dismiss the sheet or dialog in iTerm2, then rerun `inspect` before retrying. The helper never dismisses arbitrary dialogs. |
| `Physical input held (Command, ...)` | A hardware modifier key or mouse button stayed down for 2 seconds when input was due. Release it, run `inspect`, then retry if still needed. |
| `iTerm2 is in use and ... would take the keyboard` | The user is in another window, tab or pane of iTerm2. Nothing changed. If they agree, rerun with `--interaction=foreground`, which waits for a pause and hands focus back. |
| `... needs iTerm2 in front` | iTerm2 disables that control while another app is active. Nothing changed. If the user agrees, rerun with `--interaction=foreground`. For `--allow-clipboard`, omitting the flag types the text instead. |
| `The user kept typing or clicking for 10 seconds` | Nothing changed. Tell the user what you need, then rerun when they pause. |
| `The user typed or clicked while focus was borrowed` | The command stopped to stay out of the way. Check `inputMayHaveBeenSent` and `typed`, read the pane, then rerun only the missing part. |
| `iTerm2 became foreground` during a background command | The user switched to iTerm2 meanwhile. Read the pane before deciding what is still needed. |
| `Pane ... did not take focus after cycling Next Pane` | The pane layout may have changed or a floating pane/sheet intercepted menu cycling. Run `panes` or `inspect --ui --filter=AXSplitGroup` to inspect the current layout. |
| `... split panes and iTerm2 does not expose which one has focus` | The window is not iTerm2's key window. Pass `--pane=pN`. |
| `Running programs unavailable: macOS did not allow ...` | The tab list is still valid. Ask the user to allow the app running the assistant to control iTerm2 in System Settings → Privacy & Security → Automation. This is separate from Accessibility access. |
| `Running programs unavailable: iTerm2 did not answer in time ...` | macOS may be showing a permission prompt. Ask the user to answer it, then rerun once. |
| `Running programs incomplete: The tabs of ...` | A tab opened, closed or moved during the read. Rerun `tabs --processes`. |
| `Using ... without showing it needs macOS to allow AppleScript` | Ask the user first, then run `tabs --processes` once so macOS shows its prompt. If they refused it earlier, they can turn iTerm2 on for the app running the assistant in System Settings → Privacy & Security → Automation. |
| `... has N split panes, and p1..pN are positions on screen` | Run `panes` for that tab and use the `p:<id>` of the pane you want. |
| `... has N split panes and is not showing, so nothing was sent` | Same: input needs one pane named. |
| `No pane p:<id> is open in ...` | The pane was closed, or the id is from another session of iTerm2. Run `tabs --processes` to list the open ones. |
| `... is sent differently depending on the program` | Arrow, Home, End, Page and Delete keys need the pane to be showing. Ask the user before switching to it. |
| `The prompt box in ... already holds text and its tab is showing` | Nothing was typed. Run `panes` for that tab and rerun with the pane's `pN` reference, which can tell a greyed-out suggestion from a draft. |
| `iTerm2 is set to send typing in ... to several panes at once` | Nothing was sent. Ask the user to turn off `Shell → Broadcast Input`, then rerun. |
| `iTerm2 did not answer when asked for ... without showing it` | iTerm2 was busy or the tab has a very long scrollback. Rerun once. |
| `iTerm2 stopped answering ... after taking at least N of M characters` | Read the pane, then send only what is missing. |
| `N tabs match ...` on `switch-tab` | Rerun with one of the listed references, such as `switch-tab t2 --window=w:1001`. |
| `... has no scrollback` or `no-progress` on `scroll` | The pane currently has no scrollback beyond the visible viewport. Use `read --visible` or `read --tail=80`. |
| `send` or `send-key` stopped with `inputMayHaveBeenSent: true` | Do not replay blindly. Run `read --pane=pN --tail=40` first to inspect whether the command or key already reached the terminal. |
| `... shows no agent prompt box with the cursor in it` | Nothing was typed. Read the pane. If the agent is asking a question, tell the user and leave the answer to them. For a shell or an agent other than Claude Code, use `send`. |
| `The prompt box already holds text` | It may be the user's draft, so it was left as it was. Ask them to send or clear it, then rerun. |
| `The prompt box did not change when one character was typed` | Nothing was submitted. The agent may be in vim's normal mode, where letters are commands. Ask the user to make the box ready for typing. |
| `The prompt box does not show exactly the message` | Return was not pressed and the text is still in the box. Read the pane and let the user decide whether to submit or clear it. |
| `Return was pressed, but the message is still in the prompt box` | The agent may have used Return for something else. Read the pane, then press Return with `send-key enter` if the message is intact. Do not type it again. |
| `prompt` reported `unconfirmed` | The message was submitted. Read the pane to see what the agent did with it. Do not send it again. |
| `wait` exited 4 | It did not fail. The output says whether the pane asks a question, is still busy or was closed. Tell the user about a question. For a busy pane, `read` it, then `wait` again if it is making progress. |
| `wait` runs to its limit although the pane looks ready | Only shell prompts and Claude Code are recognised. Inside `ssh`, `tmux` or another agent, `read` the pane instead. |
| `wait` reports `finished` too early | The command took more than 1.5 seconds to start, or put itself in the background. Read the pane, then run `wait` again. |
| `Timed out waiting for the iTerm2 activity lock` | Another helper process holds `~/.cache/iterm-ax/active.lock`. Wait for it to finish, increase `--lock-timeout=0..120`, or verify the owner PID independently before manually intervening. Never auto-delete locks. |
| `Build step timed out` (exit 124) or `Build step exited N` | Cold `swiftc` compilation has a 180-second budget and ad-hoc `codesign` has a 10-second budget. Check Xcode Command Line Tools (`xcode-select -p`) and machine load, then rerun `permissions`. |
| Unexpected UI layout or missing panes | Run `inspect --ui --limit=80 --depth=20 --format=json` (terminal buffers stay omitted) to inspect iTerm2's current AX hierarchy. |
