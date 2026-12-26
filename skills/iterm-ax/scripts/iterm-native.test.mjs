import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ITERM_NATIVE_BUNDLE,
  captureNativeBundle,
  nativeGuardBundle,
  writeNativeSnapshot,
  nativeCompileCommand,
} from "./iterm-native-build.mjs";
import { parseCLI } from "./iterm-format.mjs";
import { nativeCommandArgs } from "./iterm-interaction.mjs";

// Wrapper-to-native seam: every supported CLI invocation must parse in parseCLI,
// emit native arguments via nativeCommandArgs, and parse cleanly in Swift's
// parseNativeArguments.
const SEAM_CASES = [
  ["permissions"],
  ["permissions", "--request"],
  ["inspect"],
  ["inspect", "--window=w:1001"],
  ["inspect", "--ui", "--filter=AXTabGroup", "--limit=40", "--depth=12"],
  ["windows"],
  ["tabs"],
  ["tabs", "--window=w1"],
  ["tabs", "--match=dev server"],
  ["--interaction=foreground", "panes", "--tab=t2"],
  ["switch-tab", "dev server"],
  ["panes"],
  ["panes", "--window=w:1001", "--tab=t2"],
  ["switch-window", "w:1001"],
  ["--interaction=foreground", "switch-window", "w1"],
  ["switch-tab", "t2", "--window=w:1001"],
  ["focus-pane", "p2", "--window=w:1001", "--tab=t1"],
  ["read"],
  ["read", "--visible", "--pane=p2"],
  ["read", "--tail=120", "--window=w1", "--tab=t1", "--pane=p1"],
  ["read", "--from-line=10", "--to-line=80"],
  ["search", "TypeError"],
  [
    "search",
    "TypeError",
    "--all-panes",
    "--ignore-case",
    "--context=2",
    "--limit=25",
  ],
  ["search", "--", "--interaction=foreground"],
  ["scroll", "up", "--pages=3", "--pane=p1"],
  ["scroll", "down", "--pages=1"],
  ["scroll", "top"],
  ["scroll", "bottom"],
  ["send", "--text=git status"],
  ["send", "--text=git status", "--submit", "--pane=p1"],
  [
    "send",
    "--text=multi\nline",
    "--allow-clipboard",
    "--interaction=foreground",
  ],
  ["send-key", "ctrl-c"],
  ["send-key", "enter", "--window=w:1001", "--tab=t2", "--pane=p1"],
  ["prompt", "--text=run the tests"],
  [
    "prompt",
    "--text=Explain /clear\nline two",
    "--from=build agent",
    "--window=w:1001",
    "--tab=t2",
    "--pane=p1",
  ],
  ["--interaction=foreground", "prompt", "--text=--from=x"],
  ["prompt", "--text=Run the tests", "--no-label", "--pane=p:PANE-0001"],
  ["read", "--pane=p:PANE-0001", "--tail=5"],
  [
    "read",
    "--window=w:1001",
    "--tab=t2",
    "--pane=p:PANE-0001",
    "--from-line=1",
  ],
  ["search", "TypeError", "--pane=p:PANE-0001"],
  ["send", "--text=git status", "--submit", "--pane=p:PANE-0001"],
  ["send-key", "ctrl-c", "--pane=p:PANE-0001"],
  ["prompt", "--text=run the tests", "--pane=p:PANE-0001"],
  ["wait", "--window=w:1001"],
  ["wait", "--tab=t2", "--pane=p1", "--timeout=3600"],
  ["wait", "--pane=p:PANE-0001", "--timeout=1"],
  ["new-window"],
  ["--interaction=foreground", "new-window"],
  ["new-tab"],
  ["new-tab", "--window=w1"],
  ["split", "horizontal"],
  ["split", "vertical", "--window=w:1001", "--tab=t1", "--pane=p1"],
];

const seamLists = SEAM_CASES.map((argv) => nativeCommandArgs(parseCLI(argv)));
const swiftLists = `[${seamLists.map((list) => `[${list.map((value) => JSON.stringify(value)).join(", ")}]`).join(", ")}]`;

async function run(command, timeout) {
  const child = Bun.spawn(command, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const output = new Response(child.stdout).text();
  const errors = new Response(child.stderr).text();
  const stop = () => child.kill("SIGKILL");
  process.once("SIGTERM", stop);
  const timer = setTimeout(stop, timeout);
  try {
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      output,
      errors,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return stdout;
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGTERM", stop);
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

  check(paneId("p:PANE-0001") == "PANE-0001", "a pane id is read from its reference")
  for bad in ["p1", "p:", "p:short", "p:PANE 0001", "p:PANE\"0001", "p:PANÉ-0001", "p:" + String(repeating: "a", count: 65), "PANE-0001"] {
    check(paneId(bad) == nil, "\(bad) is not a pane id")
  }
  for bad in [
    ["scroll", "up", "--pane=p:PANE-0001"], ["split", "vertical", "--pane=p:PANE-0001"],
    ["read", "--pane=p:no"], ["read", "--visible", "--pane=p:PANE-0001"],
    ["--interaction=foreground", "send", "--text=a", "--pane=p:PANE-0001"],
    ["send", "--text=a", "--allow-clipboard", "--pane=p:PANE-0001"],
  ] {
    do { _ = try parseNativeArguments(bad); fatalError("accepted \(bad)") }
    catch { check(error is Failure, "a pane id is never used where the pane must be on screen") }
  }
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
check(!keyboardOperations.contains("wait") && !foregroundCapableOperations.contains("wait") && decision("wait") == .free, "wait never touches the keyboard")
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

  // Without the cursor, only the last thing on screen counts.
  func unseen(_ lines: [String]) -> PromptBox? {
    findPromptBoxWithoutCursor(rawText: lines.joined(separator: "\n"))
  }
  check(unseen(["⏺ ready", rule, "❯", rule, "  status (example)"]) == PromptBox(lines: 3...3, text: "", cursorAtStart: true), "an empty box is found without the cursor")
  check(unseen([rule, "❯ half a draft", rule])?.text == "half a draft", "text in the box is reported, whoever wrote it")
  check(unseen([rule, "❯ old", rule, "⏺ reply", rule, "❯", rule])?.text == "", "the last box is the one in use")
  check(unseen([rule, "❯", rule, "  status", rule, "  Turn this on?", "  ❯ 1. Yes", "    2. No"]) == nil, "a question below the box is not a box")
  check(unseen([rule, "❯", rule, "  Allow this?", "  ❯ 1. Yes"]) == nil, "a question right under the box takes the input")
  check(unseen([rule, "❯", rule] + Array(repeating: "$ make", count: 11)) == nil, "a box left behind further up is not in use")
  check(unseen(["~/project", "❯"]) == nil && unseen([rule, rule]) == nil && unseen([rule]) == nil && unseen([]) == nil, "nothing else is a box")

  let command = try parseNativeArguments(["prompt", "--text=Run **all** the tests\nthen stop"])
  let message = command.promptMessage!
  check(command.submit && command.promptSender == nil, "prompt submits with no default sender")
  check(message == "Run **all** the tests\nthen stop", "prompt adds nothing to the message")
  let sent = ["❯ Run all the tests", "  then stop"]
  func sighting(_ transcript: [String], _ shown: [String], earlier: Int = 0, matching: String? = nil) -> PromptSighting {
    let lines = transcript + [rule] + shown + [rule]
    return sightPrompt(
      rawText: lines.joined(separator: "\n"),
      box: box(lines, line: transcript.count + 1 + shown.count, column: shown.last!.utf16.count),
      message: matching ?? message, earlierCopies: earlier)
  }
  check(sighting(sent + ["", "⏺ Working"], ["❯ "]) == .submitted(.started), "a rendered copy in the transcript has started")
  check(sighting(["❯ Go ahead"], ["❯ "], matching: "Go") == .unclear, "a longer message is not a short prompt")
  check(sighting(["❯ Go"], ["❯ "], matching: "Go") == .submitted(.started), "a short prompt matches on its own")
  check(sighting(["❯ Another message"], ["❯ "], matching: "👍") == .unclear, "an emoji cannot match arbitrary transcript text")
  check(sighting(["❯ 👍"], ["❯ "], matching: "👍") == .submitted(.started), "an emoji can confirm its own delivery")
  let queued = sent + ["  ⎿  Queued · ctrl+enter to send now", "", "✽ Working"]
  check(sighting(queued, ["❯ "]) == .submitted(.queued), "the queue mark is recognised")
  check(sighting(sent + ["", "⏺ Done", ""], ["❯ "], earlier: 1) == .unclear, "an identical earlier prompt is not this one")
  check(sighting(sent + ["", "⏺ Done", ""] + queued, ["❯ "], earlier: 1) == .submitted(.queued), "the newest copy decides")
  check(sighting(["⏺ ready"], ["❯ Run **all**", "  the tests", "  then stop"]) == .inBox, "wrapped text still in the box")
  check(sighting(["⏺ ready"], ["❯ "]) == .unclear, "a missing message is not reported as delivered")
  check(sighting(sent, ["❯ the user types"]) == .unclear, "new typing in the box settles nothing")
  check(sightPrompt(rawText: "", box: nil, message: message, earlierCopies: 0) == .unclear, "no box settles nothing")

  // Delivery against a simulated agent, whose box can be read without its cursor.
  final class FakeAgent {
    var typed: [Character]
    var cursor: Int
    var suggestion = ""
    var takesTyping = true
    var asksWhenTyped = false
    // vim's normal mode, where a letter such as D is a command that deletes text.
    var normalMode = false
    var userAdds = ""
    var asking = false
    var log: [String] = []
    var transcript = ["⏺ ready"]
    let rule = String(repeating: "─", count: 20)

    init(_ text: String = "", cursor: Int? = nil) {
      typed = Array(text)
      self.cursor = cursor ?? text.count
    }
    var text: String { String(typed) }
    var screen: String {
      if asking { return (transcript + [rule, " Allow this?", " ❯ 1. Yes", "   2. No"]).joined(separator: "\n") }
      let shown = (typed.isEmpty ? suggestion : text).replacingOccurrences(of: "\n", with: "\n  ")
      return (transcript + [rule, "❯ " + shown, rule, "  status (example)"]).joined(separator: "\n")
    }
    func insert(_ value: String) {
      typed.insert(contentsOf: Array(value), at: cursor)
      cursor += value.count
    }
    func pane(seesCursor: Bool = false, hidden: Bool = true) -> PromptPane {
      PromptPane(
        ref: "p:PANE-0001", seesCursor: seesCursor, hidden: hidden, lag: 0,
        read: { (self.screen, findPromptBoxWithoutCursor(rawText: self.screen)) },
        type: {
          self.log.append("type")
          if self.normalMode, $0 != "[" { (self.typed, self.cursor) = ([], 0) }
          if self.takesTyping, !self.normalMode { self.insert($0 + self.userAdds) }
          self.asking = self.asksWhenTyped
        },
        backspace: {
          self.log.append("backspace")
          guard self.takesTyping, !self.normalMode, self.cursor > 0 else { return }
          self.cursor -= 1
          self.typed.remove(at: self.cursor)
        },
        submit: {
          self.log.append("submit")
          self.transcript.append("❯ " + self.text.replacingOccurrences(of: "\n", with: "\n  "))
          (self.typed, self.cursor) = ([], 0)
        })
    }
    func refusal(seesCursor: Bool = false, hidden: Bool = true, _ message: String) -> Error? {
      do { _ = try deliverPrompt(message, to: pane(seesCursor: seesCursor, hidden: hidden)); return nil }
      catch { return error }
    }
  }
  for suggestion in ["", "Try \"fix the tests\""] {
    let agent = FakeAgent()
    agent.suggestion = suggestion
    let delivery = try deliverPrompt(message, to: agent.pane())
    check(delivery.outcome == .started && delivery.boxBefore == (suggestion.isEmpty ? "empty" : "hint"), "a hidden agent takes the message over its suggestion")
    check(agent.log == ["type", "backspace", "type", "submit"], "the hidden probe is removed and Return is pressed once")
    check(agent.transcript.last == "❯ Run **all** the tests\n  then stop ", "only the requested message reaches the agent")
  }
  for cursor in [0, 6, 21] {
    let agent = FakeAgent("check the tests\nplease", cursor: cursor)
    let refusal = agent.refusal(message) as? DraftInPromptBox
    check(refusal?.tested == true && refusal!.description.contains("taken back out"), "a hidden draft is recognised wherever its cursor is")
    check(agent.text == "check the tests\nplease" && agent.cursor == cursor && agent.log == ["type", "backspace"], "a hidden draft is left as it was")
  }
  let vim = FakeAgent("check the tests")
  vim.takesTyping = false
  check(vim.refusal(message) is PromptBoxNotTyping && vim.text == "check the tests" && vim.log == ["type", "backspace"], "a box that ignores typing is left alone")
  let showing = FakeAgent("check the tests")
  check((showing.refusal(hidden: false, message) as? NeedsShowing)?.block == .textInBox && showing.log.isEmpty, "nothing is tested where the user may be typing")
  let bracket = FakeAgent("[")
  check((bracket.refusal(message) as? DraftInPromptBox)?.tested == false && bracket.log.isEmpty, "a draft equal to the first character is not taken for it")
  let interrupted = FakeAgent()
  interrupted.asksWhenTyped = true
  check(interrupted.refusal(message) is PromptNotShown && !interrupted.log.contains("submit"), "a question that appears is not answered")
  let shared = FakeAgent()
  shared.userAdds = "x"
  check(shared.refusal(hidden: false, message) is PromptNotShown && shared.log == ["type"], "a backspace never removes what the user typed")
  typedCharacterCount = 0

  // A caller can still record a sender without changing the text in the pane.
  let named = try parseNativeArguments(["prompt", "--text=Do the tests\nthen stop", "--from=build agent"])
  let plain = named.promptMessage!
  check(named.promptSender == "build agent" && plain == "Do the tests\nthen stop", "sender stays in the receipt")
  for (suggestion, hidden) in [("", true), ("Try \"fix the tests\"", true), ("", false)] {
    let agent = FakeAgent()
    agent.suggestion = suggestion
    check(try deliverPrompt(plain, to: agent.pane(hidden: hidden)).outcome == .started, "a message with sender metadata is delivered")
    check(agent.transcript.last == "❯ Do the tests\n  then stop ", "the test character is not left in the message")
    check(agent.log == (hidden ? ["type", "backspace", "type", "submit"] : ["type", "type", "submit"]), "nothing is taken back out where the user may be typing")
  }
  let emoji = FakeAgent()
  check(try deliverPrompt("⚠️ Check the tests", to: emoji.pane(hidden: false)).outcome == .started, "a first character that is shown differently is still recognised")
  let bracketed = FakeAgent()
  check(try deliverPrompt("[docs] Check the tests", to: bracketed.pane()).outcome == .started, "a leading bracket belongs to the message")
  check(bracketed.transcript.last == "❯ [docs] Check the tests " && bracketed.log == ["type", "type", "submit"], "the first bracket appears exactly once")
  let focused = FakeAgent()
  check(try deliverPrompt(message, to: focused.pane(seesCursor: true, hidden: false)).outcome == .started, "the focused pane takes the message")
  check(focused.transcript.last == "❯ Run **all** the tests\n  then stop " && focused.log == ["type", "submit"], "no probe or prefix in a focused empty box")
  let normal = FakeAgent("check the tests")
  normal.normalMode = true
  check(normal.refusal(plain) is PromptBoxNotTyping && normal.text == "check the tests", "a letter never reaches a draft in vim's normal mode")
  let suggested = FakeAgent()
  suggested.suggestion = "Try \"fix the tests\""
  check((suggested.refusal(seesCursor: true, hidden: false, plain) as? DraftInPromptBox)?.tested == false && suggested.log.isEmpty, "text in a box that is showing is not tested with a letter")
  let atStart = FakeAgent("unfinished draft", cursor: 0)
  check(atStart.refusal(seesCursor: true, hidden: false, "[docs] Check the tests") is DraftInPromptBox && atStart.log.isEmpty, "a literal bracket never probes a visible draft")
  typedCharacterCount = 0
  for bad in [" /clear", "!ls", "# note", "&task", "?", "@file", ":q", "\\\\x", "exit", "QUIT "] {
    for flags in [[], ["--from=build agent"], ["--no-label"]] {
      do { _ = try parseNativeArguments(["prompt", "--text=" + bad] + flags); fatalError("command accepted as a prompt") }
      catch { check(error is Failure, "prompt refuses agent commands with every sender option") }
    }
  }
  for good in ["Continue", "exit the loop early", "- run the tests", "Fix #12 and /docs"] { check(try validatePromptText(good) == good, "ordinary text is preserved") }
  let bare = try parseNativeArguments(["prompt", "--text= Run the tests ", "--no-label"])
  check(bare.submit && bare.promptSender == nil && bare.promptMessage == "Run the tests", "--no-label sends the text alone")

  check(try validatePromptText("  keep me \n") == "keep me", "surrounding whitespace removed")
  for bad in ["", " \n ", "a\tb", "bell\u{7}"] {
    do { _ = try validatePromptText(bad); fatalError("prompt text accepted") }
    catch { check(error is Failure, "unusable prompt text rejected") }
  }
  for bad in ["", " padded", "a]b", "two\nlines", String(repeating: "x", count: 61)] {
    do { _ = try validatePromptSender(bad); fatalError("sender accepted") }
    catch { check(error is Failure, "invalid sender metadata rejected") }
  }
  for bad in [["prompt"], ["prompt", "--text=a", "--submit"], ["prompt", "--text=a", "--allow-clipboard"], ["send", "--text=a", "--from=x"], ["send", "--text=a", "--no-label"], ["prompt", "--text=a", "--no-label", "--from=x"], ["prompt", "--text=/clear", "--no-label"]] {
    do { _ = try parseNativeArguments(bad); fatalError("invalid prompt arguments accepted") }
    catch { check(error is Failure, "invalid prompt arguments rejected") }
  }
}

// 11. Reaching a pane that is not showing
do {
  let tabs = ScriptedTabs(panes: [["a"], ["b", "c"], ["d"]], current: ["a", "c", "d"], shown: "c")
  check(tabs.shownIndex == 2, "the tab showing is the one holding the pane in use")
  check(tabsAgree(tabs, tabCount: 3, shownIndex: 2), "matching reads are trusted")
  check(!tabsAgree(tabs, tabCount: 2, shownIndex: 2), "a different number of tabs is never guessed at")
  check(!tabsAgree(tabs, tabCount: 3, shownIndex: 3), "a different tab showing means the order cannot be trusted")
  check(!tabsAgree(ScriptedTabs(panes: [[""], ["b"]], current: ["", "b"], shown: "b"), tabCount: 2, shownIndex: 2), "a pane without an id is not used")
  check(!tabsAgree(ScriptedTabs(panes: [[], ["b"]], current: ["", "b"], shown: "b"), tabCount: 2, shownIndex: 2), "a tab without panes is not used")
  check(!tabsAgree(ScriptedTabs(panes: [], current: [], shown: ""), tabCount: 0, shownIndex: 0), "an empty answer is not trusted")
  check(tabs.sameTabs(as: ScriptedTabs(panes: tabs.panes, current: ["a", "b", "d"], shown: "b")), "moving between the panes of a tab changes no tab")
  check(!tabs.sameTabs(as: ScriptedTabs(panes: [["d"], ["b", "c"], ["a"]], current: ["d", "c", "a"], shown: "c")), "tabs that moved during the read are noticed")
  check(!tabs.sameTabs(as: ScriptedTabs(panes: tabs.panes, current: tabs.current, shown: "d")), "a switch during the read is noticed")

  func choice(_ ids: [String], ref: String? = nil, all: Bool = false, input: Bool = false) throws -> PaneChoice {
    try choosePanes(ids, current: ids.last!, ref: ref, all: all, forInput: input)
  }
  let two = ["PANE-0001", "PANE-0002"]
  check(try choice(["PANE-0001"], input: true) == .panes(["PANE-0001"]), "the only pane needs no name")
  check(try choice(["PANE-0001"], ref: "p1", input: true) == .panes(["PANE-0001"]), "p1 is a tab's only pane")
  check(try choice(two) == .panes(["PANE-0002"]), "reading takes the pane in use")
  check(try choice(two, input: true) == .unnamed(2), "input never picks between panes")
  check(try choice(two, ref: "p1") == .position(2) && choice(two, ref: "p1", input: true) == .position(2), "a position is never guessed from AppleScript's order")
  check(try choice(two, ref: "p:PANE-0001", input: true) == .panes(["PANE-0001"]), "an id names its pane")
  check(try choice(two, all: true) == .panes(two), "every pane is listed")
  for (ids, ref) in [(two, "p:PANE-0009"), (["PANE-0001"], "p2"), (["PANE-0001"], "p0")] {
    do { _ = try choice(ids, ref: ref); fatalError("missing pane accepted") }
    catch { check(error is Failure, "\(ref) is not in the tab") }
  }

  func strings(_ values: [String]) -> NSAppleEventDescriptor {
    let list = NSAppleEventDescriptor.list()
    for (index, value) in values.enumerated() { list.insert(scriptText(value), at: index + 1) }
    return list
  }
  let nested = NSAppleEventDescriptor.list()
  for (offset, panes) in tabs.panes.enumerated() { nested.insert(strings(panes), at: offset + 1) }
  check(scriptedTabs([nested, strings(tabs.current), scriptText("c")]) == tabs, "the AppleScript answer keeps its tab and pane order")
  check(scriptedTabs([]).panes.isEmpty, "a missing answer is empty")

  // Compiling the script needs iTerm2's dictionary, which CI does not have, so only its text is checked.
  let parts = itermScript.components(separatedBy: "on writepane")
  check(parts.count == 2, "one handler writes")
  let changes = "\\b(activate|launch|reopen|select|create|close|split|delete|keystroke|set variable)\\b|\\bset (frontmost|current|index|bounds|miniaturized|text|contents)\\b"
  check(itermScript.range(of: changes, options: [.regularExpression, .caseInsensitive]) == nil, "no handler shows, opens or rearranges anything")
  check(parts[0].range(of: "\\bwrite\\b", options: .regularExpression) == nil, "reading never writes")
  check(parts[1].components(separatedBy: "write text").count == 2, "there is one place that writes")
  check(parts[1].contains("session id paneId of tab tabNumber of window id windowId to write text piece newline NO"), "input names its pane, tab and window by id")
  check(!parts[1].contains("contents of"), "iTerm2 takes contents for the text of a pane, not of a variable")
  let guardAt = parts[1].range(of: "isBroadcastSource")!.lowerBound
  check(guardAt < parts[1].range(of: "write text")!.lowerBound && parts[1].contains("is not \"0\" then return"), "input is withheld unless every pane says it is not broadcasting")
  check(itermScript.components(separatedBy: "is not running then").count == 6, "no handler opens a closed iTerm2")
  check(itermScript.range(of: "(first|current|every|front) window|window [0-9]", options: .regularExpression) == nil, "windows are addressed by id")

  let call = handlerCall("writepane", [scriptInteger(1001), scriptText("a\" & quit & \"")])
  check(call.paramDescriptor(forKeyword: keyDirectObject)?.atIndex(2)?.stringValue == "a\" & quit & \"", "text travels as data, never as script")

  check(scriptedPieces("ls -la", submit: true) == ["ls -la", "\r"], "Return is sent on its own")
  check(scriptedPieces("one\n\ntwo") == ["one", "\r", "\r", "two"], "each new line is a Return")
  check(scriptedPieces("one\ntwo", newline: promptNewline.character) == ["one", "\n", "two"], "a prompt keeps its lines together")
  let long = String(repeating: "👩‍💻é", count: 100)
  check(scriptedPieces(long).joined() == long && scriptedPieces(long).allSatisfy { $0.count <= 64 }, "long text is split between characters")
  let withheld = ["up", "down", "left", "right", "home", "end", "page-up", "page-down", "delete"]
  for (name, key) in namedTerminalKeys {
    check((scriptedKey(key) == nil) == withheld.contains(name), "\(name) is sent only when its bytes are certain")
  }
  check(scriptedKey(namedTerminalKeys["ctrl-c"]!) == "\u{3}" && scriptedKey(namedTerminalKeys["enter"]!) == "\r" && scriptedKey(namedTerminalKeys["escape"]!) == "\u{1B}", "control keys keep their bytes")

  check(trimScriptedText("$ make   \n\n  done \n   \n\n") == "$ make\n\n  done", "padding and the empty rows below the cursor are dropped")
  check(trimScriptedText("\n \n") == "" && trimScriptedText("") == "", "an empty screen is empty")
  let read = try sliceTerminalLines(rawText: trimScriptedText("one\ntwo\nthree\n\n"), visibleRange: nil, mode: .tail(2))
  check(read.lines == ["two", "three"] && read.totalLines == 3 && read.hasOlderInBuffer, "a hidden tab is sliced like any other")
  check(scriptedFolder("/Users/example/project") == "/Users/example/project", "the folder is kept")
  check(scriptedFolder("") == nil && scriptedFolder("msng") == nil && scriptedFolder(nil) == nil, "an unknown folder is null")

  let blocks: [ScriptingBlock] = [.visibleOnly, .permission, .position(2), .key("up"), .textInBox, .noAnswer(-1712), .tabsDiffer]
  check(blocks.allSatisfy { $0.note("t3").contains("t3") } && Set(blocks.map { $0.note("t3") }).count == blocks.count, "each reason names the tab and reads differently")
  check(ScriptingBlock.permission.note("t3").contains("tabs --processes"), "a missing permission names the remedy")
  check(PaneNotReached(ref: "p:PANE-0001", block: .permission).next.contains("Ask the user"), "permission is the user's to give")
  check(ScriptedWriteStopped(code: -1712, characters: 0, total: 9).description.contains("at least 0 of 9"), "an unanswered write admits what it does not know")
  check(ScriptedWriteStopped(code: -1728, characters: 4, total: 9).next.contains("before retrying"), "a write that stopped is never replayed")
}

// 12. Waiting for a pane
do {
  func process(_ pid: pid_t, _ parent: pid_t, _ group: pid_t, _ name: String) -> TerminalProcess {
    TerminalProcess(pid: pid, parent: parent, group: group, name: name)
  }
  let login = process(10, 1, 10, "login"), shell = process(11, 10, 11, "zsh")
  func holds(_ more: [TerminalProcess], front: pid_t) -> Bool {
    shellHoldsTerminal([login, shell] + more, front: front)
  }
  check(holds([], front: 11), "the terminal's own shell is between commands")
  check(shellHoldsTerminal([process(11, 1, 11, "fish")], front: 11), "a shell started without login counts")
  check(holds([process(13, 11, 11, "helper")], front: 11), "a helper the shell keeps running does not hide it")
  check(!holds([process(12, 11, 12, "sleep")], front: 12), "a command is in front of its shell")
  check(holds([process(12, 11, 12, "bash")], front: 12), "a shell started by hand has its own prompt")
  check(!holds([process(12, 11, 12, "sh"), process(13, 12, 12, "less")], front: 12), "a script running a program is not a prompt")
  check(!holds([], front: 99), "an empty group in front says nothing")
  check(frontProcess([shell, process(14, 11, 12, "less"), process(13, 11, 12, "cat")], front: 12)?.pid == 13, "the oldest left stands for a pipeline whose first program ended")
  check(isTerminalDevice("/dev/ttys004") && !isTerminalDevice("/dev/ttys004/../disk0") && !isTerminalDevice("/etc/hosts") && !isTerminalDevice(""), "only a terminal is opened")
  check(terminalState("/etc/hosts") == nil && terminalState("/dev/ttys99999") == nil, "a missing terminal says nothing")

  let rule = String(repeating: "─", count: 40)
  func screen(_ lines: [String]) -> String { lines.joined(separator: "\n") }
  let idle = screen(["⏺ Done", rule, "❯", rule, "  status (example)"])
  let working = screen(["· Thinking…", rule, "❯", rule, "  status · esc to interrupt · more"])
  let question = screen(["⏺ Bash(make)", "  ⎿  Waiting…", rule, " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " esc to cancel"])
  check(judgeAgentScreen(idle) == .idle, "an open prompt box means the agent stopped")
  check(judgeAgentScreen(screen([rule, "❯ half a draft", rule])) == .idle, "a draft does not make the agent busy")
  check(judgeAgentScreen(working) == nil, "an agent that can be interrupted is working")
  check(judgeAgentScreen(question) == .question, "numbered answers under a rule are a question")
  check(judgeAgentScreen(screen([rule, "  Tea or coffee?", "    1. Tea", "  ❯ 2. Coffee", rule, "    3. Chat about this"])) == .question, "a second rule among the answers changes nothing")
  check(judgeAgentScreen(screen([rule, "❯", rule, "  Allow this?", "  ❯ 1. Yes"])) == .question, "a question under the box takes the input")
  check(judgeAgentScreen(screen([rule, "❯ 1. do this", "  2. then that", "", "⏺ Working on it"])) == nil, "a message in the transcript is not a question")
  check(judgeAgentScreen(screen(["❯ 1. do this", "  2. then that"])) == nil, "nothing is a question without a rule above it")
  let trust = [rule, " Trust this folder?", "", " /Users/example/project", "", " ❯ No, exit", "   Yes, I trust this folder", ""]
  check(judgeAgentScreen(screen(trust + [" enter to confirm · esc to cancel"])) == .question, "answers without numbers are a question")
  check(judgeAgentScreen(screen(trust + [" enter to confirm · esc to", " cancel"])) == .question, "a hint can wrap in a narrow pane")
  check(judgeAgentScreen(screen(trust)) == nil, "answers without numbers or a way to cancel are not recognised")
  check(judgeAgentScreen(screen([rule, "❯ No, exit", "", " esc to cancel"])) == nil, "a message at the edge is not an answer")
  check(judgeAgentScreen("$ make\nbuilding") == nil && judgeAgentScreen("") == nil, "other programs are not recognised")

  func judged(prompt: Bool = false, shell: Bool = false, drawing: Bool = false, _ text: String? = nil) -> WaitOutcome? {
    judgePane(shellAtPrompt: prompt, frontIsShell: shell, drawing: drawing) {
      guard let text else { fatalError("FAILED: the screen was read without need") }
      return text
    }
  }
  check(judged(prompt: true, shell: true, drawing: true) == .finished, "typing at a prompt does not make a command")
  check(judged(shell: true) == nil, "a shell running a builtin is busy")
  check(judged(drawing: true) == nil, "a program that is drawing is busy")
  check(judged(idle) == .idle && judged(question) == .question, "a still screen is read")

  func wait(_ looks: [WaitOutcome?], timeout: Double = 10) throws -> (outcome: WaitOutcome, waited: Double) {
    var clock = 100.0
    var index = 0
    return try waitForOutcome(
      timeout: timeout, hold: 1.5, now: { clock }, pause: { clock += 0.5 },
      look: { defer { index += 1 }; return looks[min(index, looks.count - 1)] })
  }
  check(try wait([.finished]) == (.finished, 1.5), "an outcome has to hold before it counts")
  check(try wait([.finished, .finished, nil, nil, .finished]) == (.finished, 3.5), "a command that starts late is still waited for")
  check(try wait([.idle, .question]) == (.question, 2), "an outcome that changes starts again")
  check(try wait([nil]) == (.timedOut, 10), "waiting ends on time")
  check(try wait([nil, .idle], timeout: 1) == (.idle, 2), "something already holding is worth another moment")
  check(try wait([.idle, .question, .idle, .question, .idle, .question, .idle], timeout: 1).waited <= 2.5, "a changing screen cannot put off the end")
  struct Stop: Error {}
  do {
    _ = try waitForOutcome(timeout: 10, hold: 1, now: { 0 }, pause: { throw Stop() }, look: { nil })
    fatalError("interruption ignored")
  } catch { check(error is Stop, "an interruption ends the wait") }

  check(try parseNativeArguments(["wait", "--tab=t2"]).waitSeconds == defaultWaitSeconds, "wait has a default limit")
  check(try parseNativeArguments(["wait", "--tab=t2", "--timeout=5"]).waitSeconds == 5, "wait takes a limit")
  for bad in [["wait"], ["wait", "--timeout=5"], ["wait", "--tab=t2", "--timeout=0"], ["wait", "--tab=t2", "--timeout=3601"], ["read", "--timeout=5"], ["wait", "--tab=t2", "--tail=5"], ["--interaction=foreground", "wait", "--tab=t2"]] {
    do { _ = try parseNativeArguments(bad); fatalError("invalid wait accepted") }
    catch { check(error is Failure, "invalid wait arguments rejected") }
  }
  check(PaneNeedsId(tab: "t2", window: "w:1001", count: 2).next.contains("tabs --processes --window=w:1001"), "a split pane is named by id")
  check(PaneNotReached(ref: "t2", block: .permission).description.hasPrefix("t2 was not used."), "a tab is not called a pane")
}

// 13. Wrapper-to-native CLI seam check
let seamCases: [[String]] = __SEAM_LISTS__
for list in seamCases {
  _ = try parseNativeArguments(list)
  count += 1
}

print("Passed \(count) native iTerm AX guard checks")
`
  // Bun can turn a raw non-ASCII character into \uXXXX, which Swift spells \u{XXXX}.
  .replace(/\\u([0-9A-Fa-f]{4})/g, "\\u{$1}")
  .replace("__SEAM_LISTS__", swiftLists);

test("native Swift guard harness and wrapper-to-native seam checks pass", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "iterm-native-guards-"));
  try {
    const bundle = await captureNativeBundle(ITERM_NATIVE_BUNDLE);
    const moduleCache = path.join(workDir, "module-cache");
    const guards = nativeGuardBundle(bundle, assertions, moduleCache);
    const inputs = await writeNativeSnapshot(guards, workDir);
    const binary = path.join(workDir, "iterm-guards");
    await run(
      nativeCompileCommand(guards, inputs, binary),
      guards.recipe.compileTimeout
    );
    const stdout = await run([binary], 30000);
    expect(stdout.trim()).toMatch(/^Passed \d+ native iTerm AX guard checks$/);
    const passed = Number(stdout.match(/Passed (\d+)/)[1]);
    expect(passed).toBeGreaterThanOrEqual(250);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}, 240000);
