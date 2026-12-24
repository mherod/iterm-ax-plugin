import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ITERM_NATIVE_BUNDLE,
  captureNativeBundle,
  nativeGuardBundle,
  writeNativeSnapshot,
  nativeCompileCommand,
} from './iterm-native-build.mjs';
import { parseCLI } from './iterm-format.mjs';
import { nativeCommandArgs } from './iterm-interaction.mjs';

// Wrapper-to-native seam: every supported CLI invocation must parse in parseCLI,
// emit native arguments via nativeCommandArgs, and parse cleanly in Swift's
// parseNativeArguments.
const SEAM_CASES = [
  ['permissions'],
  ['permissions', '--request'],
  ['inspect'],
  ['inspect', '--window=w:1001'],
  ['inspect', '--ui', '--filter=AXTabGroup', '--limit=40', '--depth=12'],
  ['windows'],
  ['tabs'],
  ['tabs', '--window=w1'],
  ['tabs', '--match=dev server'],
  ['--interaction=foreground', 'panes', '--tab=t2'],
  ['switch-tab', 'dev server'],
  ['panes'],
  ['panes', '--window=w:1001', '--tab=t2'],
  ['switch-window', 'w:1001'],
  ['--interaction=foreground', 'switch-window', 'w1'],
  ['switch-tab', 't2', '--window=w:1001'],
  ['focus-pane', 'p2', '--window=w:1001', '--tab=t1'],
  ['read'],
  ['read', '--visible', '--pane=p2'],
  ['read', '--tail=120', '--window=w1', '--tab=t1', '--pane=p1'],
  ['read', '--from-line=10', '--to-line=80'],
  ['search', 'TypeError'],
  ['search', 'TypeError', '--all-panes', '--ignore-case', '--context=2', '--limit=25'],
  ['search', '--', '--interaction=foreground'],
  ['scroll', 'up', '--pages=3', '--pane=p1'],
  ['scroll', 'down', '--pages=1'],
  ['scroll', 'top'],
  ['scroll', 'bottom'],
  ['send', '--text=git status'],
  ['send', '--text=git status', '--submit', '--pane=p1'],
  ['send', '--text=multi\nline', '--allow-clipboard', '--interaction=foreground'],
  ['send-key', 'ctrl-c'],
  ['send-key', 'enter', '--window=w:1001', '--tab=t2', '--pane=p1'],
  ['prompt', '--text=run the tests'],
  ['prompt', '--text=/clear\nline two', '--from=build agent', '--window=w:1001', '--tab=t2', '--pane=p1'],
  ['--interaction=foreground', 'prompt', '--text=--from=x'],
  ['new-window'],
  ['--interaction=foreground', 'new-window'],
  ['new-tab'],
  ['new-tab', '--window=w1'],
  ['split', 'horizontal'],
  ['split', 'vertical', '--window=w:1001', '--tab=t1', '--pane=p1'],
];

const seamLists = SEAM_CASES.map((argv) => nativeCommandArgs(parseCLI(argv)));
const swiftLists = `[${seamLists.map((list) => `[${list.map((value) => JSON.stringify(value)).join(', ')}]`).join(', ')}]`;

async function run(command, timeout) {
  const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const output = new Response(child.stdout).text();
  const errors = new Response(child.stderr).text();
  const stop = () => child.kill('SIGKILL');
  process.once('SIGTERM', stop);
  const timer = setTimeout(stop, timeout);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, output, errors]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    return stdout;
  } finally {
    clearTimeout(timer);
    process.removeListener('SIGTERM', stop);
  }
}

const assertions = String.raw`
var count = 0
func check(_ value: Bool, _ message: String) {
  if !value { fatalError("FAILED: " + message) }
  count += 1
}

// 1. AX Probe & permission classification guards
func probeFixture(
  configure: AXError = .success, failedAttribute: String? = nil, result: AXError = .success,
  role: CFTypeRef? = "AXApplication" as CFString,
  children: CFTypeRef? = [] as CFArray,
  windows: CFTypeRef? = [] as CFArray,
  calls: inout [String]
) -> ITermAXProbe {
  readITermAXProbe(pid: 456, configure: { calls.append("timeout"); return configure }, read: { attribute in
    calls.append(attribute)
    if attribute == failedAttribute { return (result, nil) }
    if attribute == kAXRoleAttribute { return (.success, role) }
    if attribute == kAXChildrenAttribute { return (.success, children) }
    return (.success, windows)
  })
}
do {
  var calls: [String] = []
  let probe = probeFixture(calls: &calls)
  check(probe.accessible && probe.status == "accessible" && probe.exitCode == 0, "accessible AX probe")
  check(calls == ["timeout", "AXRole", "AXChildren", "AXWindows"], "probe reads role, children, windows once each")
  check(permissionState(true, true, probe) == ("ready", 0), "ready requires trust, probe and post-event")
  check(permissionState(true, false, probe) == ("inspection-only", 0), "missing post-event yields inspection-only")
  check(permissionState(false, true, probe) == ("permission-required", 3), "missing trust yields permission-required")
}
for (attribute, expectedCalls) in [
  ("AXRole", ["timeout", "AXRole"]),
  ("AXChildren", ["timeout", "AXRole", "AXChildren"]),
  ("AXWindows", ["timeout", "AXRole", "AXChildren", "AXWindows"]),
] {
  for status in [AXError.apiDisabled, .cannotComplete, .invalidUIElement] {
    var calls: [String] = []
    let probe = probeFixture(failedAttribute: attribute, result: status, calls: &calls)
    check(!probe.accessible && calls == expectedCalls, "failed read halts remaining probe reads")
    check(probe.error == status && probe.operation == attribute, "preserves failing attribute and AXError")
    check(
      permissionState(true, true, probe) == (status == .apiDisabled ? ("permission-required", 3) : ("unavailable", 1)),
      "failed AX read cannot be masked by trust"
    )
  }
}
do {
  let untrusted = ITermAXProbe(status: "not-checked", reason: "accessibility-trust-missing")
  let receipt = permissionReceipt(false, false, untrusted, executable: "/tmp/iterm")
  check(receipt["status"] as? String == "permission-required", "untrusted receipt status")
  check(receipt["permissionScope"] as? String == "current-execution-context", "current execution context scope")
  let next = receipt["next"] as! String
  check(next.hasPrefix("Verify the intended execution host and its approved access first."), "approved host check precedes OS setup")
}

// 2. Interaction mode & foreground ownership guards
for op in ["switch-window", "switch-tab", "focus-pane", "panes", "read", "search", "scroll", "send", "send-key", "prompt", "new-window", "new-tab", "split"] {
  let parsed = try interactionArguments(["--interaction=foreground", op])
  check(parsed.0 == .foreground && parsed.1 == [op], "foreground allowed for \(op)")
}
for op in ["permissions", "inspect", "windows", "tabs"] {
  do { _ = try interactionArguments(["--interaction=foreground", op]); fatalError("read-only foreground accepted") }
  catch { check(error is Failure, "read-only \(op) rejects foreground") }
}
do {
  let literal = try interactionArguments(["search", "--interaction=foreground"])
  check(literal.0 == .background && literal.1 == ["search", "--interaction=foreground"], "flag-like search query stays background")
}
do {
  let session = ForegroundInteraction()
  var front: pid_t = 11
  var activations = 0
  try session.start(
    pid: 22, originalForeground: 11, verify: {},
    foreground: { front }, interrupted: { false }, heldInput: { [] },
    activate: { activations += 1; front = 22; return true }, wait: {}
  )
  check(activations == 1 && session.ready && session.state == "activated", "foreground activates once")
  try session.check(foreground: 22, interrupted: false)
  do { try session.check(foreground: 33, interrupted: false); fatalError("lost foreground allowed") }
  catch { check(session.ownershipLost, "app switch revokes foreground ownership") }
  do { try session.check(foreground: 22, interrupted: false); fatalError("reacquired ownership") }
  catch { check(activations == 1, "ownership is never reacquired") }
}
do {
  let held = heldInput(flags: { _ in [.maskCommand, .maskShift] }, button: { _, _ in false })
  check(held == ["Command", "Shift"], "held modifier keys reported by name")
  do { try requireNoHeldInput("key input", held: held); fatalError("held input allowed") }
  catch let failure as HeldInputFailure {
    check(failure.description.contains("Command, Shift"), "held input failure names keys")
  }
}

// 3. Covered-window geometry guards
do {
  let target = CGRect(x: 100, y: 100, width: 400, height: 300)
  let usable = [CGRect(x: 0, y: 0, width: 1440, height: 900)]
  check(!windowFullyCovered(target, usable: usable, above: []), "uncovered window")
  check(windowFullyCovered(target, usable: usable, above: [CGRect(x: 50, y: 50, width: 500, height: 400)]), "fully covered window")
  check(!windowFullyCovered(target, usable: usable, above: [CGRect(x: 100, y: 100, width: 200, height: 300)]), "half covered window remains visible")
}

// 4. iTerm2 domain helpers: AXDocument CWD, pane detection, spatial sort, slicing, search, targeting
check(parseFileDocumentURL("file:///Users/example/my%20project") == "/Users/example/my project", "standard file URL CWD")
check(parseFileDocumentURL("file:/Users/example/project") == "/Users/example/project", "AppKit file:/ CWD")
check(parseFileDocumentURL("https://example.com") == nil, "non-file URL rejected")
check(parseFileDocumentURL(nil) == nil, "nil URL stays nil")

check(isTerminalTextArea(role: "AXTextArea", description: "shell", hasScrollAreaAncestor: true, hasSplitGroupAncestor: true, hasVisibleCharRange: true, hasInsertionLine: true), "standard iTerm2 shell text area")
check(!isTerminalTextArea(role: "AXTextField", description: "shell", hasScrollAreaAncestor: true, hasSplitGroupAncestor: true, hasVisibleCharRange: true, hasInsertionLine: true), "AXTextField is not terminal pane")
check(!isTerminalTextArea(role: "AXTextArea", description: "Find", hasScrollAreaAncestor: false, hasSplitGroupAncestor: false, hasVisibleCharRange: true, hasInsertionLine: false), "Find box excluded")

do {
  let rects: [CGRect?] = [
    CGRect(x: 500, y: 400, width: 400, height: 300), // bottom-right
    CGRect(x: 500, y: 50, width: 400, height: 300),  // top-right
    CGRect(x: 20, y: 52, width: 400, height: 300),   // top-left (within 8pt row tolerance)
    nil,
  ]
  check(sortPaneIndices(rects) == [2, 1, 0, 3], "panes sorted top-to-bottom then left-to-right")
}

do {
  let raw = "line1\nline2\nline3\nline4\nline5\n"
  let lines = splitTerminalLines(raw)
  check(lines == ["line1", "line2", "line3", "line4", "line5"], "splitTerminalLines strips single trailing newline")
  let tail = try sliceTerminalLines(rawText: raw, visibleRange: nil, mode: .tail(2))
  check(tail.startLine == 4 && tail.endLine == 5 && tail.lines == ["line4", "line5"] && tail.hasOlderInBuffer && !tail.hasNewerInBuffer, "tail slice")
  let range = try sliceTerminalLines(rawText: raw, visibleRange: nil, mode: .range(from: 2, to: 4))
  check(range.startLine == 2 && range.endLine == 4 && range.lines == ["line2", "line3", "line4"] && range.hasOlderInBuffer && range.hasNewerInBuffer, "range slice")
  let vis = try sliceTerminalLines(rawText: raw, visibleRange: CFRange(location: 6, length: 11), mode: .visible)
  check(vis.startLine == 2 && vis.endLine == 3 && vis.lines == ["line2", "line3"], "visible character range maps to exact lines")
  let found = searchTerminalLines(lines, query: "LINE3", ignoreCase: true, context: 1, limit: 10)
  check(found.totalMatches == 1 && found.matches[0].lineNumber == 3 && found.matches[0].before.count == 1 && found.matches[0].after.count == 1, "search with context and ignoreCase")
}

do {
  let wins = [
    WindowTargetDescriptor(index: 1, cgWindowId: 1001, ref: "w:1001", title: "Alpha", main: true),
    WindowTargetDescriptor(index: 2, cgWindowId: 1002, ref: "w:1002", title: "Beta", main: false),
    WindowTargetDescriptor(index: 3, cgWindowId: 1003, ref: "w:1003", title: "Beta", main: false),
  ]
  check(try resolveWindowTarget(wins, ref: "w:1002") == 1, "resolve window by cgWindowId")
  check(try resolveWindowTarget(wins, ref: "w3") == 2, "resolve window by ordinal")
  check(try resolveWindowTarget(wins, ref: "Alpha") == 0, "resolve window by unique title")
  do { _ = try resolveWindowTarget(wins, ref: "Beta"); fatalError("ambiguous window title accepted") }
  catch { check(error is Failure, "ambiguous window title rejected") }

  let tabs = [
    TabTargetDescriptor(index: 1, ref: "t1", title: "zsh", active: true),
    TabTargetDescriptor(index: 2, ref: "t2", title: "vim", active: false),
  ]
  check(try resolveTabTarget(tabs, ref: "t2") == 1, "resolve tab by ordinal")
  check(try resolveTabTarget(tabs, ref: "vim") == 1, "resolve tab by unique title")
  do { _ = try resolveTabTarget(tabs, ref: "t5"); fatalError("out-of-range tab accepted") }
  catch { check(error is Failure, "out-of-range tab rejected") }

  let panes = [
    PaneTargetDescriptor(index: 1, ref: "p1", focused: true),
    PaneTargetDescriptor(index: 2, ref: "p2", focused: false),
  ]
  check(try resolvePaneTarget(panes, ref: "p2") == 1, "resolve pane by pN")
  do { _ = try resolvePaneTarget(panes, ref: "p3"); fatalError("out-of-range pane accepted") }
  catch { check(error is Failure, "out-of-range pane rejected") }
}

// 5. Key allowlist, send text validation & UI redaction guards
for key in ["enter", "tab", "escape", "ctrl-c", "ctrl-d", "ctrl-z", "up", "down"] {
  let spec = try resolveTerminalKey(key)
  check(spec.name == key, "allowed key \(key)")
}
do { _ = try resolveTerminalKey("cmd-q"); fatalError("cmd-q accepted") }
catch { check(error is Failure, "disallowed key rejected") }

check(try validateSendText("echo hi\n\tsecond") == "echo hi\n\tsecond", "newlines and tabs accepted in send text")
do { _ = try validateSendText("bad\u{07}bell"); fatalError("control char accepted") }
catch { check(error is Failure, "C0 control char rejected in send text") }
do { _ = try validateSendText(String(repeating: "a", count: 4001)); fatalError("overlong text accepted") }
catch { check(error is Failure, "text over 4000 chars rejected") }

check(uiRedaction("AXSecureTextField", "") == "secure-content", "secure text field redacted")
check(uiContentPolicy("AXTextArea") == "terminal-content", "terminal buffer omitted in inspect --ui")
check(uiSafeValue(nil, "terminal-content", read: { "SECRET" }) == nil, "terminal value suppressed in UI diagnostics")
check(uiSafeLabel(nil, "terminal-content", read: { $0 == kAXDescriptionAttribute ? "shell" : ($0 == kAXTitleAttribute ? "" : "SECRET") }) == "shell", "terminal description preserved without reading AXValue")

// 6. Pane focus: iTerm2 reports AXFocused on every split pane, so it is never proof alone
check(resolvePaneFocus(focusedIndex: 1, focusObservable: true, reported: [true, true, true]) == [false, true, false], "app focus overrides per-pane AXFocused")
check(resolvePaneFocus(focusedIndex: nil, focusObservable: true, reported: [true, true]) == [false, false], "focus outside the panes focuses none")
check(resolvePaneFocus(focusedIndex: nil, focusObservable: false, reported: [true, true]) == [nil, nil], "several claims leave focus unknown")
check(resolvePaneFocus(focusedIndex: nil, focusObservable: false, reported: [false, true]) == [false, true], "a single claim is trusted")

func cycle(_ order: [Int], start: Int, target: Int, limit: Int, stuck: Bool = false) throws -> (Int?, Int) {
  var at = start
  var presses = 0
  let steps = try cyclePaneFocus(
    maxSteps: limit, holds: { order[at] == target },
    step: { _ in presses += 1; if !stuck { at = (at + 1) % order.count } },
    awaitMove: { !stuck })
  return (steps, presses)
}
check(try cycle([1, 2, 3], start: 0, target: 1, limit: 4) == (0, 0), "focused target needs no press")
check(try cycle([1, 3, 2], start: 0, target: 2, limit: 4) == (2, 2), "cycles until the target holds focus")
check(try cycle([1, 2], start: 0, target: 9, limit: 3).0 == nil, "gives up after the step limit")
do {
  let result = try cycle([1, 2], start: 0, target: 2, limit: 5, stuck: true)
  check(result.0 == nil && result.1 <= 5, "a focus that never moves is not reported as reached")
}
do {
  let emoji = Array("ab😀cd".utf16)
  check(unicodeChunkEnd(emoji, from: 0, size: 3) != 3, "chunks never split a surrogate pair")
  var start = 0
  var rebuilt: [UInt16] = []
  while start < emoji.count {
    let end = unicodeChunkEnd(emoji, from: start, size: 3)
    check(end > start, "chunks always advance")
    rebuilt += emoji[start..<end]
    start = end
  }
  check(rebuilt == emoji, "chunks cover the whole text")
}
do { try requireFrontmost("split", because: "example", foreground: 11, pid: 22); fatalError("background accepted") }
catch let guided as GuidedError {
  check(guided.next.contains("--interaction=foreground"), "a foreground refusal names the remedy")
}
try requireFrontmost("split", because: "example", foreground: 22, pid: 22)

// 7. Sharing iTerm2 with its user
func decision(
  _ op: String, allowed: Bool = false, front: Bool = true, key: Bool = true, tab: Bool = false,
  pane: Bool = false
) -> FocusDecision {
  focusDecision(
    operation: op, foregroundAllowed: allowed, itermInFront: front, windowIsKey: key,
    changesTab: tab, changesPane: pane)
}
for flag in ["--window=w1", "--tab=t1", "--pane=p1"] {
  do { _ = try parseNativeArguments(["new-window", flag]); fatalError("new-window accepted \(flag)") }
  catch { check(error is Failure, "new-window opens its own window, so it rejects \(flag)") }
}
for op in ["send", "send-key", "prompt", "new-window", "new-tab", "split"] {
  check(decision(op, key: false) == .refuse, "background \(op) never takes the user's window")
  check(decision(op, tab: true) == .refuse, "background \(op) never takes the user's tab")
  check(decision(op, pane: true) == .refuse, "background \(op) never takes the user's pane")
  check(decision(op) == .lease, "\(op) into the pane in use still waits for a pause")
  check(decision(op, allowed: true, key: false) == .lease, "foreground \(op) borrows focus")
  check(decision(op, front: false, key: false) == .free, "background \(op) behind another app leaves the keyboard alone")
}
for op in ["read", "search", "scroll", "panes"] {
  check(decision(op) == .free, "\(op) of what is showing is free")
  check(decision(op, key: false, tab: true) == .free, "\(op) in a window not in use is free")
  check(decision(op, tab: true) == .refuse, "background \(op) never swaps the tab in use")
  check(decision(op, allowed: true, front: false) == .lease, "bringing iTerm2 forward always waits")
}
for op in ["switch-window", "switch-tab", "focus-pane"] {
  check(decision(op, key: false, tab: true) == .lease, "\(op) is allowed, after a pause")
}
do {
  var quiet = 0.0
  var clock = 0.0
  func wait(until step: Double, limit: Double = 100) throws -> Double {
    clock = 0
    try waitForPause(
      quiet: { quiet }, elapsed: { clock }, interrupted: { false },
      wait: { clock += 0.1; if clock >= step { quiet += 0.1 } })
    return clock
  }
  let waited = try wait(until: 2)
  check(waited >= 2.5 && waited < 4, "waits until the user has paused")
  quiet = 0
  do { _ = try wait(until: 1000); fatalError("a busy user was interrupted") }
  catch let busy as UserBusy { check(busy.description.contains("no input was sent"), "a busy user is left alone") }
  quiet = 5
  check(try wait(until: 0) == 0, "an idle user causes no delay")
}
do {
  var polls = 0
  try awaitReleasedInput("text input", held: { polls += 1; return polls < 4 ? ["Shift"] : [] }, wait: {})
  check(polls >= 4, "waits out a modifier held for a moment")
  do { try awaitReleasedInput("text input", held: { ["Command"] }, attempts: 3, wait: {}); fatalError("held key accepted") }
  catch { check(error is HeldInputFailure, "a modifier that stays held withholds input") }
}

// 8. Tabs by title across windows
do {
  func tab(_ window: Int, _ index: Int, _ title: String) -> TabCandidate {
    TabCandidate(
      window: window, windowRef: "w:100\(window + 1)",
      tab: TabTargetDescriptor(index: index, ref: "t\(index)", title: title, active: index == 1))
  }
  let open = [tab(0, 1, "zsh"), tab(0, 2, "Dev Server (example)"), tab(1, 1, "zsh logs"), tab(1, 2, "tests"), tab(1, 3, "tests watch")]
  check(try resolveTabTitle(open, text: "dev server") == 1, "unique partial title, ignoring case")
  check(try resolveTabTitle(open, text: "tests") == 3, "exact title beats partial matches")
  check(try resolveTabTitle(open, text: "zsh") == 0, "exact title in one window beats a partial in another")
  do { _ = try resolveTabTitle(open, text: "TEST"); fatalError("ambiguous tab accepted") }
  catch { check(String(describing: error).contains("w:1002/t2") && String(describing: error).contains("w:1002/t3"), "ambiguity lists every candidate") }
  do { _ = try resolveTabTitle(open, text: "absent"); fatalError("missing tab accepted") }
  catch { check(error is TabNotChosen, "unknown title rejected") }
  // Input destinations stay exact: a partial title must never choose where text goes.
  do { _ = try resolveTabTarget(open.map(\.tab), ref: "dev server"); fatalError("partial --tab accepted") }
  catch { check(error is Failure, "--tab never matches part of a title") }
  check(isTabOrdinal("t12") && !isTabOrdinal("t0") && !isTabOrdinal("t01") && !isTabOrdinal("tests"), "tN recognised exactly")
}

// 9. Viewport and scrolling
do {
  func row(_ y: CGFloat) -> CGRect { CGRect(x: 5, y: y, width: 6, height: 14) }
  let view = CGRect(x: 0, y: 500, width: 400, height: 332)
  check(visibleLineRange(totalLines: 204, firstRow: row(502), viewport: view) == 1...24, "viewport at the top")
  check(visibleLineRange(totalLines: 204, firstRow: row(502 - 100 * 14), viewport: view) == 101...124, "viewport after scrolling")
  check(visibleLineRange(totalLines: 5, firstRow: row(502), viewport: view) == 1...5, "short buffer")
  check(visibleLineRange(totalLines: 0, firstRow: row(502), viewport: view) == nil, "empty buffer")
  check(visibleLineRange(totalLines: 5, firstRow: .null, viewport: view) == nil, "missing geometry")
  let raw = (1...10).map { "line\($0)" }.joined(separator: "\n")
  let whole = CFRange(location: 0, length: raw.utf16.count)
  let shown = try sliceTerminalLines(rawText: raw, visibleRange: whole, mode: .visible, visibleLines: 4...6)
  check(shown.lines == ["line4", "line5", "line6"] && shown.hasOlderInBuffer && shown.hasNewerInBuffer, "geometry beats a range that covers the whole buffer")
  check(splitTerminalLines("a😀\0b\nc") == ["a😀b", "c"], "wide character filler removed")
  check(hasScrollback(barEnabled: true, barHidden: true), "an auto-hidden bar still scrolls")
  check(!hasScrollback(barEnabled: false, barHidden: false), "a disabled bar has nothing to scroll")
  check(scrolledPosition(from: 0.5, pages: 1, document: 1100, viewport: 100) == 0.6, "one page down")
  check(scrolledPosition(from: 0.05, pages: -1, document: 1100, viewport: 100) == 0, "stops at the top")
  check(scrolledPosition(from: 0.4, pages: 1, document: 100, viewport: 100) == 0.4, "nothing to scroll")
}

// 10. Prompting an agent
do {
  let rule = String(repeating: "─", count: 40)
  // column counts characters on the cursor's line; nil means the user has text selected.
  func box(_ lines: [String], line: Int, column: Int?) -> PromptBox? {
    let start = lines.prefix(line - 1).reduce(0) { $0 + $1.utf16.count + 1 }
    return findPromptBox(
      rawText: lines.joined(separator: "\n"), cursorLine: line, cursorOffset: column.map { start + $0 })
  }
  func agent(_ shown: [String], line: Int = 4, column: Int? = 2) -> PromptBox? {
    box(["⏺ ready", "", rule] + shown + [rule, "  status (example)"], line: line, column: column)
  }
  let empty = agent(["❯ "])!
  check(empty == PromptBox(lines: 4...4, text: "", cursorAtStart: true), "empty prompt box")
  check(!empty.holdsDraft && !empty.mayBeHint, "an empty box is neither a draft nor a hint")
  let hint = agent(["❯ Try \"fix the tests\""])!
  check(hint.mayBeHint && !hint.holdsDraft, "a hint leaves the cursor in front of it")
  check(agent(["❯ half a draft"], column: 14)!.holdsDraft, "typed text is a draft")
  check(agent(["❯ half a draft"], column: nil)!.holdsDraft, "text the user has selected is a draft")
  let wrapped = agent(["❯ first", "  second"], line: 5, column: 8)!
  check(wrapped.holdsDraft && wrapped.text == "first\nsecond" && wrapped.lines == 4...5, "continuation lines belong to the box")
  check(agent(["❯\u{A0}"])?.text == "", "a no-break space follows the marker")

  // Return would answer these, or run in a shell.
  check(agent(["  Trust this folder?", "", "❯ 1. Yes", "  2. No"], line: 6) == nil, "a question is not a prompt box")
  check(box([rule, "❯ ", rule, "  status", rule, "  Turn this on?", "  ❯ 1. Yes", "    2. No"], line: 7, column: 2) == nil, "a question below the prompt box holds the cursor")
  check(box(["~/project", "❯ "], line: 2, column: 2) == nil, "a shell prompt is not a prompt box")
  check(agent(["❯ "], line: 3) == nil, "the cursor is on a rule")
  check(agent(["❯ "], line: 40) == nil, "the cursor is outside the buffer")
  check(agent(["! "]) == nil, "another input mode is not a prompt box")
  check(agent(["❯ one", "⏺ reply"], line: 4) == nil, "a transcript between rules is not a prompt box")

  let message = labelledPrompt("Run **all** the tests\nthen stop", from: "build agent")
  let sent = ["❯ [Automated message from build agent via iterm-ax,", "  not typed by the user] Run all the tests", "  then stop"]
  func sighting(_ transcript: [String], _ shown: [String], earlier: Int = 0) -> PromptSighting {
    let lines = transcript + [rule] + shown + [rule]
    return sightPrompt(
      rawText: lines.joined(separator: "\n"),
      box: box(lines, line: transcript.count + 1 + shown.count, column: shown.last!.utf16.count),
      message: message, earlierCopies: earlier)
  }
  check(sighting(sent + ["", "⏺ Working"], ["❯ "]) == .submitted(.started), "a rendered copy in the transcript has started")
  let queued = sent + ["  ⎿  Queued · ctrl+enter to send now", "", "✽ Working"]
  check(sighting(queued, ["❯ "]) == .submitted(.queued), "the queue mark is recognised")
  check(sighting(sent + ["", "⏺ Done", ""], ["❯ "], earlier: 1) == .unclear, "an identical earlier prompt is not this one")
  check(sighting(sent + ["", "⏺ Done", ""] + queued, ["❯ "], earlier: 1) == .submitted(.queued), "the newest copy decides")
  check(sighting(["⏺ ready"], ["❯ [Automated message from build agent via iterm-ax, not typed by", "  the user] Run **all** the tests", "  then stop"]) == .inBox, "wrapped text still in the box")
  check(sighting(["⏺ ready"], ["❯ "]) == .unclear, "a missing message is not reported as delivered")
  check(sighting(sent, ["❯ the user types"]) == .unclear, "new typing in the box settles nothing")
  check(sightPrompt(rawText: "", box: nil, message: message, earlierCopies: 0) == .unclear, "no box settles nothing")

  check(labelledPrompt("/clear", from: defaultPromptSender).hasPrefix("[Automated message from another agent"), "text is never run as an agent command")
  check(try validatePromptText("  keep me \n") == "keep me", "surrounding whitespace removed")
  for bad in ["", " \n ", "a\tb", "bell\u{7}"] {
    do { _ = try validatePromptText(bad); fatalError("prompt text accepted") }
    catch { check(error is Failure, "unusable prompt text rejected") }
  }
  for bad in ["", " padded", "a]b", "two\nlines", String(repeating: "x", count: 61)] {
    do { _ = try validatePromptSender(bad); fatalError("sender accepted") }
    catch { check(error is Failure, "a sender cannot break out of its label") }
  }
  let command = try parseNativeArguments(["prompt", "--text=hello"])
  check(command.submit && command.promptSender == defaultPromptSender, "prompt submits under a default sender")
  for bad in [["prompt"], ["prompt", "--text=a", "--submit"], ["prompt", "--text=a", "--allow-clipboard"], ["send", "--text=a", "--from=x"]] {
    do { _ = try parseNativeArguments(bad); fatalError("invalid prompt arguments accepted") }
    catch { check(error is Failure, "invalid prompt arguments rejected") }
  }
}

// 11. Reading a tab that is not showing
do {
  let tabs = ScriptedTabs(devices: [["/dev/ttys001"], ["/dev/ttys002", "/dev/ttys003"], ["/dev/ttys004"]], shown: "/dev/ttys002")
  func match(
    _ before: ScriptedTabs, _ after: ScriptedTabs? = nil, count: Int = 3, shown: Int = 2, target: Int = 1
  ) -> HiddenTabMatch {
    matchHiddenTab(before: before, after: after ?? before, tabCount: count, shownIndex: shown, targetIndex: target)
  }
  check(match(tabs) == .matched, "a hidden tab with one pane is matched")
  check(match(tabs, target: 3) == .matched, "tabs on either side of the one showing are matched")
  check(match(tabs, count: 2) == .differs, "a different number of tabs is never guessed at")
  check(match(tabs, shown: 3) == .differs, "a different tab showing means the order cannot be trusted")
  check(match(tabs, target: 2) == .differs, "the tab that is showing is left to accessibility")
  check(match(tabs, target: 4) == .differs, "a tab past the end is not read")
  let reordered = ScriptedTabs(devices: [["/dev/ttys004"], ["/dev/ttys002", "/dev/ttys003"], ["/dev/ttys001"]], shown: "/dev/ttys002")
  check(match(tabs, reordered) == .differs, "tabs that moved during the read are not matched")
  let switched = ScriptedTabs(devices: tabs.devices, shown: "/dev/ttys004")
  check(match(tabs, switched) == .differs, "a switch during the read is not matched")
  let onFirst = ScriptedTabs(devices: tabs.devices, shown: "/dev/ttys001")
  check(match(onFirst, shown: 1, target: 2) == .splitPanes(2), "split panes cannot be told apart while hidden")
  check(match(ScriptedTabs(devices: [[""], ["/dev/ttys002"]], shown: "/dev/ttys002"), count: 2) == .differs, "a tab without a terminal is not read")
  check(match(ScriptedTabs(devices: [], shown: ""), count: 0, shown: 0, target: 0) == .differs, "an empty answer is not matched")

  let list = NSAppleEventDescriptor.list()
  for (offset, devices) in tabs.devices.enumerated() {
    let tab = NSAppleEventDescriptor.list()
    for (index, device) in devices.enumerated() { tab.insert(NSAppleEventDescriptor(string: device), at: index + 1) }
    list.insert(tab, at: offset + 1)
  }
  check(scriptedTabs(shown: NSAppleEventDescriptor(string: "/dev/ttys002"), devices: list) == tabs, "the AppleScript answer keeps its tab and pane order")
  check(scriptedTabs(shown: nil, devices: nil) == ScriptedTabs(devices: [], shown: ""), "a missing answer is empty")

  let script = hiddenTabScript(windowId: 1001, tabIndex: 3)
  for verb in ["activate", "launch", "reopen", "select", "write", "create", "close", "split", "delete", "keystroke"] {
    check(script.range(of: "\\b" + verb + "\\b", options: [.regularExpression, .caseInsensitive]) == nil, "the hidden tab script never uses \(verb)")
  }
  check(script.range(of: "\\bset (frontmost|current|index|bounds|miniaturized|text|contents)\\b", options: .regularExpression) == nil, "the hidden tab script changes nothing")
  check(script.components(separatedBy: "window id 1001").count > 5 && !script.contains("window 1"), "the window is addressed by id")
  check(script.contains("text of session 1 of tab 3 of window id 1001"), "the requested tab is read")
  check(script.hasPrefix("if application id") && script.contains("is not running then error"), "a closed iTerm2 is not opened")

  check(trimScriptedText("$ make   \n\n  done \n   \n\n") == "$ make\n\n  done", "padding and the empty rows below the cursor are dropped")
  check(trimScriptedText("\n \n") == "" && trimScriptedText("") == "", "an empty screen is empty")
  let read = try sliceTerminalLines(rawText: trimScriptedText("one\ntwo\nthree\n\n"), visibleRange: nil, mode: .tail(2))
  check(read.lines == ["two", "three"] && read.totalLines == 3 && read.hasOlderInBuffer, "a hidden tab is sliced like any other")
  check(scriptedFolder("/Users/example/project") == "/Users/example/project", "the folder is kept")
  check(scriptedFolder("") == nil && scriptedFolder("msng") == nil && scriptedFolder(nil) == nil, "an unknown folder is null")

  let blocks: [HiddenReadBlock] = [.visibleOnly, .permission, .splitPanes(2), .noAnswer(-1712), .tabsDiffer]
  check(blocks.allSatisfy { $0.note("t3").contains("t3") } && Set(blocks.map { $0.note("t3") }).count == blocks.count, "each reason names the tab and reads differently")
  check(HiddenReadBlock.permission.note("t3").contains("tabs --processes"), "a missing permission names the remedy")
}

// 12. Wrapper-to-native CLI seam check
let seamCases: [[String]] = __SEAM_LISTS__
for list in seamCases {
  _ = try parseNativeArguments(list)
  count += 1
}

print("Passed \(count) native iTerm AX guard checks")
`
  // Bun can turn a raw non-ASCII character into \uXXXX, which Swift spells \u{XXXX}.
  .replace(/\\u([0-9A-Fa-f]{4})/g, '\\u{$1}')
  .replace('__SEAM_LISTS__', swiftLists);

test('native Swift guard harness and wrapper-to-native seam checks pass', async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'iterm-native-guards-'));
  try {
    const bundle = await captureNativeBundle(ITERM_NATIVE_BUNDLE);
    const moduleCache = path.join(workDir, 'module-cache');
    const guards = nativeGuardBundle(bundle, assertions, moduleCache);
    const inputs = await writeNativeSnapshot(guards, workDir);
    const binary = path.join(workDir, 'iterm-guards');
    await run(nativeCompileCommand(guards, inputs, binary), guards.recipe.compileTimeout);
    const stdout = await run([binary], 30000);
    expect(stdout.trim()).toMatch(/^Passed \d+ native iTerm AX guard checks$/);
    const passed = Number(stdout.match(/Passed (\d+)/)[1]);
    expect(passed).toBeGreaterThanOrEqual(250);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}, 240000);
