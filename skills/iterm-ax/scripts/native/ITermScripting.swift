import AppKit

// Reaching a pane without showing it. Accessibility exposes the panes of a tab only while
// the tab is showing, and keystrokes go only to the focused pane, so this asks iTerm2 through
// AppleScript, which answers without showing the tab, taking focus or coming forward.
// It is used only when macOS already allows it: asking for permission would interrupt the user.
//
// p1, p2 are positions on screen. AppleScript lists panes in the order they were split and
// gives no positions, so a pane that is not showing is named by iTerm2's permanent id: p:<id>.

let paneIdPrefix = "p:"

func paneId(_ ref: String) -> String? {
  guard ref.hasPrefix(paneIdPrefix) else { return nil }
  let id = ref.dropFirst(paneIdPrefix.count)
  let allowed = id.unicodeScalars.allSatisfy {
    $0.isASCII && ($0.properties.isAlphabetic || (48...57).contains($0.value) || $0 == "-")
  }
  return (8...64).contains(id.count) && allowed ? String(id) : nil
}

// MARK: - Which pane

// What AppleScript says about one window: the id of every split pane, by tab, the pane in
// use in each tab, and the pane in use in the tab that is showing.
struct ScriptedTabs: Equatable {
  let panes: [[String]]
  let current: [String]
  let shown: String

  var shownIndex: Int? { panes.firstIndex { $0.contains(shown) }.map { $0 + 1 } }

  // The user moving between panes changes current and shown, but not which tab is which.
  func sameTabs(as other: ScriptedTabs) -> Bool {
    panes == other.panes && shownIndex == other.shownIndex
  }
}

// AppleScript and accessibility number the tabs separately, so a pane is only put under a
// tab when both agree on how many there are and which one is showing.
func tabsAgree(_ scripted: ScriptedTabs, tabCount: Int, shownIndex: Int) -> Bool {
  scripted.panes.count == tabCount && scripted.current.count == tabCount
    && scripted.shownIndex == shownIndex
    && scripted.panes.allSatisfy { !$0.isEmpty && !$0.contains("") }
}

enum PaneChoice: Equatable {
  case panes([String])
  // p2 of several panes: a position, which only the screen can settle.
  case position(Int)
  // Input for a tab with several panes, and nothing says which.
  case unnamed(Int)
}

func choosePanes(
  _ ids: [String], current: String, ref: String?, all: Bool, forInput: Bool
) throws -> PaneChoice {
  if all { return .panes(ids) }
  guard let ref else {
    if ids.count == 1 { return .panes(ids) }
    return forInput || !ids.contains(current) ? .unnamed(ids.count) : .panes([current])
  }
  if let id = paneId(ref) {
    try require(ids.contains(id), "Pane \(ref) is not in this tab")
    return .panes([id])
  }
  if ids.count > 1 { return .position(ids.count) }
  _ = try resolvePaneTarget([PaneTargetDescriptor(index: 1, ref: "p1", focused: nil)], ref: ref)
  return .panes(ids)
}

// MARK: - Why a pane could not be reached this way

enum ScriptingBlock: Equatable {
  case visibleOnly
  case permission
  case position(Int)
  case key(String)
  case textInBox
  case noAnswer(Int)
  case tabsDiffer

  func note(_ target: String) -> String {
    switch self {
    case .visibleOnly:
      return
        "--visible works only on a tab that is showing. Leave it out to read \(target) without showing it."
    case .permission:
      return
        "Using \(target) without showing it needs macOS to allow AppleScript for iTerm2. With the user's agreement, run tabs --processes once and have them accept the macOS prompt."
    case .position(let count):
      return
        "\(target) has \(count) split panes, and p1..p\(count) are positions on screen, so it has to be showing. Run panes for that tab and use a p:<id> reference to leave it hidden."
    case .key(let name):
      return
        "\(name) is sent differently depending on the program, which iTerm2 does not reveal for \(target) unless it is showing."
    case .textInBox:
      return
        "The prompt box in \(target) already holds text and its tab is showing, so the user may be typing there. By its id, a greyed-out suggestion cannot be told from their draft."
    case .noAnswer(let code):
      return
        "iTerm2 did not answer when asked for \(target) without showing it (AppleScript error \(code))."
    case .tabsDiffer:
      return
        "The tabs were changing, or AppleScript and accessibility disagreed about them, so \(target) could not be used without showing it."
    }
  }
}

// Thrown before anything is sent. A tab can still be shown instead; a pane id cannot.
struct NeedsShowing: Error { let block: ScriptingBlock }

struct PaneNotReached: GuidedError {
  let ref: String
  let block: ScriptingBlock
  var description: String {
    "\(paneId(ref) == nil ? ref : "Pane \(ref)") was not used. \(block.note(ref))"
  }
  var next: String {
    switch block {
    case .permission: return "Ask the user before running tabs --processes."
    case .visibleOnly: return "Rerun without --visible, or with --tail=N."
    case .key:
      return
        "If the user agrees, switch to its tab with switch-tab, run panes and use its pN reference."
    case .textInBox:
      return "Read the pane and wait until the prompt box is empty before trying again."
    default: return "Rerun the same command. If it stops again, run tabs --processes."
    }
  }
}

struct PaneNotFound: GuidedError {
  let ref: String
  let place: String
  var description: String { "No pane \(ref) is open in \(place). It may have been closed" }
  var next: String {
    "Run tabs --processes to list the open split panes with their p:<id> references."
  }
}

struct PaneNotNamed: GuidedError {
  let tab: String
  let window: String
  let count: Int
  var description: String {
    "\(tab) has \(count) split panes and is not showing, so nothing was sent"
  }
  var next: String {
    "Run panes --window=\(window) --tab=\(tab), then rerun with --pane=p:<id> for the pane you want."
  }
}

struct BroadcastingInput: GuidedError {
  let ref: String
  let window: String
  var description: String {
    "iTerm2 is set to send typing in \(window) to several panes at once, or did not say that it is not, so input for \(ref) was withheld"
  }
  var next: String {
    "Ask the user to turn it off in Shell -> Broadcast Input, then rerun the same command."
  }
}

struct ScriptedWriteStopped: GuidedError {
  let code: Int
  // What iTerm2 confirmed. It may have taken more and failed to say so.
  let characters: Int
  let total: Int
  var description: String {
    "iTerm2 stopped answering (AppleScript error \(code)) after taking at least \(characters) of \(total) characters"
  }
  var next: String {
    "Read the pane before retrying; input may already have reached the terminal."
  }
}

// MARK: - Asking iTerm2

struct ScriptFailure: Error { let code: Int }

let broadcastingCode = 1

// Windows are addressed by id, because a position points at another window once the user
// clicks one, and panes by id for the same reason. Text to send is an argument, never part
// of the script. Only writepane changes anything.
let itermScript = """
  on listed(windowId)
    if application id "\(itermBundleId)" is not running then error number -600
    with timeout of 5 seconds
      tell application id "\(itermBundleId)"
        return {id of sessions of tabs of window id windowId, id of current session of tabs of window id windowId, id of current session of current tab of window id windowId}
      end tell
    end timeout
  end listed

  on readpane(windowId, tabNumber, paneId)
    if application id "\(itermBundleId)" is not running then error number -600
    with timeout of 5 seconds
      tell application id "\(itermBundleId)"
        set thisPane to session id paneId of tab tabNumber of window id windowId
        set foundFolder to ""
        set foundJob to ""
        try
          set foundFolder to variable thisPane named "session.path"
        end try
        try
          set foundJob to variable thisPane named "jobName"
        end try
        return {text of thisPane, foundFolder, foundJob, columns of thisPane, rows of thisPane}
      end tell
    end timeout
  end readpane

  on lookpane(windowId, tabNumber, paneId)
    if application id "\(itermBundleId)" is not running then error number -600
    with timeout of 5 seconds
      tell application id "\(itermBundleId)"
        set thisPane to session id paneId of tab tabNumber of window id windowId
        return {tty of thisPane, is processing of thisPane}
      end tell
    end timeout
  end lookpane

  on findpane(paneId)
    if application id "\(itermBundleId)" is not running then error number -600
    with timeout of 5 seconds
      tell application id "\(itermBundleId)"
        set windowIds to id of windows
        repeat with n from 1 to count of windowIds
          set windowId to item n of windowIds
          set tabPanes to {}
          try
            set tabPanes to id of sessions of tabs of window id windowId
          on error number code
            if code is not -1728 and code is not -1719 then error number code
          end try
          repeat with t from 1 to count of tabPanes
            if item t of tabPanes contains paneId then return {windowId, t}
          end repeat
        end repeat
        return {0, 0}
      end tell
    end timeout
  end findpane

  on writepane(windowId, tabNumber, paneId, pieces)
    set written to 0
    if application id "\(itermBundleId)" is not running then return {0, -600}
    try
      with timeout of 5 seconds
        tell application id "\(itermBundleId)"
          repeat with t from 1 to count of tabs of window id windowId
            repeat with s from 1 to count of sessions of tab t of window id windowId
              if (variable (session s of tab t of window id windowId) named "isBroadcastSource") is not "0" then return {0, \(broadcastingCode)}
            end repeat
          end repeat
          repeat with n from 1 to count of pieces
            set piece to item n of pieces
            if n is greater than 1 then delay 0.01
            if piece is return and n is (count of pieces) then delay 0.03
            tell session id paneId of tab tabNumber of window id windowId to write text piece newline NO
            set written to n
          end repeat
        end tell
      end timeout
    on error number code
      return {written, code}
    end try
    return {written, 0}
  end writepane
  """

let compiledScript = NSAppleScript(source: itermScript)

// 'ascr', 'psbr' and 'snam' call a handler of a compiled script by name (ASRegistry.h).
func fourCharacters(_ code: String) -> UInt32 { code.utf8.reduce(0) { $0 << 8 | UInt32($1) } }

func handlerCall(_ handler: String, _ arguments: [NSAppleEventDescriptor]) -> NSAppleEventDescriptor
{
  let event = NSAppleEventDescriptor(
    eventClass: fourCharacters("ascr"), eventID: fourCharacters("psbr"),
    targetDescriptor: .null(), returnID: AEReturnID(kAutoGenerateReturnID),
    transactionID: AETransactionID(kAnyTransactionID))
  event.setDescriptor(NSAppleEventDescriptor(string: handler), forKeyword: fourCharacters("snam"))
  let list = NSAppleEventDescriptor.list()
  for (offset, argument) in arguments.enumerated() { list.insert(argument, at: offset + 1) }
  event.setParam(list, forKeyword: keyDirectObject)
  return event
}

func askITerm(_ handler: String, _ arguments: [NSAppleEventDescriptor], answers: Int) throws
  -> [NSAppleEventDescriptor]
{
  var failure: NSDictionary?
  let reply = compiledScript?.executeAppleEvent(handlerCall(handler, arguments), error: &failure)
  AXWalkMemo.invalidate()
  if let failure {
    throw ScriptFailure(code: failure[NSAppleScript.errorNumber] as? Int ?? 0)
  }
  let items = listItems(reply)
  guard items.count == answers else { throw ScriptFailure(code: 0) }
  return items
}

func scriptInteger(_ value: Int) -> NSAppleEventDescriptor {
  NSAppleEventDescriptor(int32: Int32(value))
}

func scriptText(_ value: String) -> NSAppleEventDescriptor { NSAppleEventDescriptor(string: value) }

func listItems(_ value: NSAppleEventDescriptor?) -> [NSAppleEventDescriptor] {
  guard let value, value.numberOfItems > 0 else { return [] }
  return (1...value.numberOfItems).compactMap { value.atIndex($0) }
}

func scriptedTabs(_ answer: [NSAppleEventDescriptor]) -> ScriptedTabs {
  guard answer.count == 3 else { return ScriptedTabs(panes: [], current: [], shown: "") }
  return ScriptedTabs(
    panes: listItems(answer[0]).map { listItems($0).map { $0.stringValue ?? "" } },
    current: listItems(answer[1]).map { $0.stringValue ?? "" }, shown: answer[2].stringValue ?? "")
}

func listedTabs(_ windowId: Int) throws -> ScriptedTabs {
  scriptedTabs(try askITerm("listed", [scriptInteger(windowId)], answers: 3))
}

// Never prompts: an undecided or refused permission is simply "no".
func mayScriptITerm(_ pid: pid_t) -> Bool {
  let target = NSAppleEventDescriptor(processIdentifier: pid)
  guard let address = target.aeDesc else { return false }
  return AEDeterminePermissionToAutomateTarget(address, typeWildCard, typeWildCard, false) == noErr
}

// MARK: - Finding the pane

struct ScriptedTarget {
  let window: ITermWindow
  let windowId: Int
  let tabs: [ITermTab]
  let tab: ITermTab
  let seen: ScriptedTabs
  let chosen: [String]

  var tabPanes: [String] { seen.panes[tab.index - 1] }
  var windowSummary: [String: Any] {
    window.summary(tabCount: tabs.count, paneCount: tabPanes.count)
  }

  // A tab with one pane keeps the short reference, which cannot mean another pane.
  func ref(_ id: String, asked: String?) -> String {
    tabPanes.count == 1 && asked.flatMap(paneId) == nil ? "p1" : paneIdPrefix + id
  }

  // Confirms, after a read, that the text still belongs under the tab it was found in.
  func unchanged() throws -> Bool {
    guard try listedTabs(windowId).sameTabs(as: seen) else { return false }
    let now = try discoverTabs(window)
    guard now.count == tabs.count else { return false }
    guard let element = tab.element else { return now.allSatisfy(\.implicit) }
    return sameElement(now[tab.index - 1].element, element)
      && now[tab.index - 1].active == tab.active
  }
}

enum ScriptedRoute {
  case target(ScriptedTarget)
  // The tab is showing, or was asked for in a way that shows it.
  case accessibility
  // The two interfaces disagree, usually because tabs are moving.
  case again
}

let typingOperations = Set(["send", "send-key", "prompt"])
let paneIdOperations = typingOperations.union(["read", "search", "wait"])

func routeByTab(_ command: NativeCommand, app: AXUIElement, pid: pid_t) throws -> ScriptedRoute {
  // Only AppleScript says which terminal a pane uses, so wait goes this way for every tab.
  let waits = command.operation == "wait"
  let window = try selectWindow(app, pid: pid, ref: command.windowRef).selected
  let tabs = try discoverTabs(window)
  let showing = tabs.first(where: \.active)
  guard
    let tab = try command.tabRef.map({
      tabs[try resolveTabTarget(tabs.map(\.descriptor), ref: $0)]
    }) ?? showing
  else { return .again }
  guard waits || (!tab.active && tab.element != nil) else { return .accessibility }
  if command.sliceMode == .visible { throw NeedsShowing(block: .visibleOnly) }
  guard let windowId = window.cgWindowId, let shown = showing else { return .again }
  guard mayScriptITerm(pid) else { throw NeedsShowing(block: .permission) }
  let seen = try listedTabs(windowId)
  guard tabsAgree(seen, tabCount: tabs.count, shownIndex: shown.index) else { return .again }
  let panes = seen.panes[tab.index - 1]
  switch try choosePanes(
    panes, current: seen.current[tab.index - 1], ref: command.paneRef,
    all: command.allPanes || command.operation == "panes",
    forInput: waits || typingOperations.contains(command.operation))
  {
  case .position(let count) where waits, .unnamed(let count) where waits:
    throw PaneNeedsId(tab: tab.ref, window: window.ref, count: count)
  case .position(let count): throw NeedsShowing(block: .position(count))
  case .unnamed(let count): throw PaneNotNamed(tab: tab.ref, window: window.ref, count: count)
  case .panes(let chosen):
    return .target(
      ScriptedTarget(
        window: window, windowId: windowId, tabs: tabs, tab: tab, seen: seen, chosen: chosen))
  }
}

// An id belongs to one pane for as long as it is open, so it is looked up in every window
// unless --window or --tab says where it should be.
func routeById(_ command: NativeCommand, app: AXUIElement, pid: pid_t, id: String) throws
  -> ScriptedRoute
{
  guard mayScriptITerm(pid) else { throw NeedsShowing(block: .permission) }
  let windows =
    try command.windowRef.map { [try selectWindow(app, pid: pid, ref: $0).selected] }
    ?? discoverWindows(app, pid: pid)
  var searchedAll = true
  for window in windows {
    guard let windowId = window.cgWindowId else {
      searchedAll = false
      continue
    }
    let seen: ScriptedTabs
    do { seen = try listedTabs(windowId) } catch let failure as ScriptFailure {
      // A window can close while the others are searched.
      if windows.count > 1, failure.code != Int(errAEEventNotPermitted) { continue }
      throw failure
    }
    guard let position = seen.panes.firstIndex(where: { $0.contains(id) }) else { continue }
    let tabs = try discoverTabs(window)
    guard let shown = tabs.first(where: \.active),
      tabsAgree(seen, tabCount: tabs.count, shownIndex: shown.index)
    else { return .again }
    if let tabRef = command.tabRef {
      let named = tabs[try resolveTabTarget(tabs.map(\.descriptor), ref: tabRef)]
      try require(
        named.index == position + 1,
        "Pane \(paneIdPrefix)\(id) is in \(tabs[position].ref), not \(named.ref); leave out --tab")
    }
    return .target(
      ScriptedTarget(
        window: window, windowId: windowId, tabs: tabs, tab: tabs[position], seen: seen,
        chosen: [id]))
  }
  guard searchedAll else { return .again }
  throw PaneNotFound(
    ref: paneIdPrefix + id, place: command.windowRef.map { "window \($0)" } ?? "any window")
}

// Runs body on a pane that need not be showing. Returns nil when the command has to go
// through accessibility instead, with a note saying why if that means showing the tab.
// body returns nil to look again, which it must never do once anything has been sent.
func withoutShowing<T>(
  _ command: NativeCommand, app: AXUIElement, pid: pid_t, _ body: (ScriptedTarget) throws -> T?
) throws -> T? {
  let id = command.paneRef.flatMap(paneId)
  // Foreground mode and the clipboard were asked for by name, and both need the tab showing.
  guard
    id != nil || command.operation == "wait"
      || (command.tabRef != nil && command.interaction != .foreground && !command.allowClipboard)
  else { return nil }
  var block = ScriptingBlock.tabsDiffer
  attempts: for attempt in 0..<3 {
    if attempt > 0 { settle(0.1) }
    do {
      let route =
        try id.map { try routeById(command, app: app, pid: pid, id: $0) }
        ?? routeByTab(command, app: app, pid: pid)
      switch route {
      case .accessibility: return nil
      case .again: continue
      case .target(let target): if let value = try body(target) { return value }
      }
    } catch let reason as NeedsShowing {
      block = reason.block
      break attempts
    } catch let failure as ScriptFailure {
      block = failure.code == Int(errAEEventNotPermitted) ? .permission : .noAnswer(failure.code)
      // -1728: the pane or tab is not where it was a moment ago.
      if failure.code != Int(errAENoSuchObject) { break attempts }
    }
  }
  if id != nil || command.operation == "wait" {
    let ref = id == nil ? command.tabRef ?? command.windowRef : command.paneRef
    throw PaneNotReached(ref: ref ?? "The pane", block: block)
  }
  recoverySteps.append(block.note(command.tabRef!))
  return nil
}

// MARK: - Reading

// AppleScript pads each line to where the program last drew and includes the empty rows
// below the cursor. Accessibility reports neither.
func trimScriptedText(_ raw: String) -> String {
  var lines = splitTerminalLines(raw).map { line -> String in
    guard let last = line.lastIndex(where: { $0 != " " }) else { return "" }
    return String(line[...last])
  }
  while lines.last == "" { lines.removeLast() }
  return lines.joined(separator: "\n")
}

func scriptedFolder(_ raw: String?) -> String? {
  raw.flatMap { $0.hasPrefix("/") ? $0 : nil }
}

struct ScriptedPane {
  let ref: String
  let text: String
  let cwd: String?
  let job: String
  let columns: Int
  let rows: Int

  // Focus, bounds, cursor and scroll position exist only while the tab is showing.
  func receipt(lineCount: Int) -> [String: Any] {
    [
      "index": paneId(ref) == nil ? 1 : NSNull(), "ref": ref, "description": "shell",
      "cwd": cwd as Any? ?? NSNull(), "columns": columns, "rows": rows,
      "focused": NSNull(), "bounds": NSNull(), "characterCount": text.utf16.count,
      "lineCount": lineCount, "cursorLine": NSNull(), "selectedTextLength": 0,
      "scrollPosition": NSNull(), "scrollBarHidden": NSNull(), "scrollBarSettable": false,
      "scrollable": false, "scrollActions": [String](), "visibleCharacterRange": NSNull(),
      "selectedTextRange": NSNull(),
    ]
  }
}

func readScriptedPane(_ target: ScriptedTarget, id: String, asked: String?) throws -> ScriptedPane {
  let answer = try askITerm(
    "readpane",
    [scriptInteger(target.windowId), scriptInteger(target.tab.index), scriptText(id)], answers: 5)
  return ScriptedPane(
    ref: target.ref(id, asked: asked), text: trimScriptedText(answer[0].stringValue ?? ""),
    cwd: scriptedFolder(answer[1].stringValue), job: answer[2].stringValue ?? "",
    columns: Int(answer[3].int32Value), rows: Int(answer[4].int32Value))
}

func readWithoutShowing(_ command: NativeCommand, app: AXUIElement, pid: pid_t) throws
  -> (target: ScriptedTarget, panes: [ScriptedPane])?
{
  try withoutShowing(command, app: app, pid: pid) { target in
    let panes = try target.chosen.map {
      try readScriptedPane(target, id: $0, asked: command.paneRef)
    }
    return try target.unchanged() ? (target, panes) : nil
  }
}

// MARK: - Sending

// The bytes a key always sends. Arrows and the keys around them depend on a mode the
// program sets, which AppleScript does not expose.
func scriptedKey(_ key: KeySpec) -> String? {
  key.character.unicodeScalars.allSatisfy { $0.value < 0xF700 } ? key.character : nil
}

// Small pieces, with each new line on its own, as when typing. A program that receives a long
// text or a Return together with the text before it takes them for pasted text.
func scriptedPieces(_ text: String, newline: String = "\r", submit: Bool = false) -> [String] {
  var pieces: [String] = []
  for (offset, line) in text.split(separator: "\n", omittingEmptySubsequences: false).enumerated() {
    if offset > 0 { pieces.append(newline) }
    var rest = line
    while !rest.isEmpty {
      pieces.append(String(rest.prefix(64)))
      rest = rest.dropFirst(64)
    }
  }
  return submit ? pieces + ["\r"] : pieces
}

struct ScriptedWriter {
  let target: ScriptedTarget
  let id: String
  let ref: String

  // The one case where text could land in the middle of what the user is typing: they are
  // in this very pane.
  private var inUse: Bool {
    guard target.tab.active, frontmostPid() == itermPid,
      sameElement(liveInputFocus(target.window.app).window, target.window.element)
    else { return false }
    return (try? listedTabs(target.windowId))?.shown == id
  }

  // Throws ScriptFailure, after which another attempt is safe, only when nothing was sent.
  // Undoing goes ahead even when interrupted, so that no stray character is left in a draft.
  func write(_ pieces: [String], undoing: Bool = false) throws {
    if !inputMayHaveBeenSent, inUse {
      let started = ProcessInfo.processInfo.systemUptime
      try waitForPause(
        quiet: { secondsSincePhysical(physicalPresses + [.flagsChanged]) },
        elapsed: { ProcessInfo.processInfo.systemUptime - started },
        interrupted: { interrupted }, wait: { settle(0.1) })
    }
    func characters(_ list: ArraySlice<String>) -> Int {
      list.reduce(0) { $0 + $1.unicodeScalars.count }
    }
    func stopped(_ code: Int, after count: Int) -> ScriptedWriteStopped {
      ScriptedWriteStopped(
        code: code, characters: characters(pieces.prefix(count)), total: characters(pieces[...]))
    }
    // A few at a time, so that an interruption or broadcasting stops the rest.
    for start in stride(from: 0, to: pieces.count, by: 8) {
      try require(undoing || !interrupted, "Interrupted; no further input was sent")
      let batch = pieces[start..<min(start + 8, pieces.count)]
      let list = NSAppleEventDescriptor.list()
      for (offset, piece) in batch.enumerated() { list.insert(scriptText(piece), at: offset + 1) }
      let sentBefore = inputMayHaveBeenSent
      // iTerm2 may act on the request and still fail to answer it.
      inputMayHaveBeenSent = true
      let answer: [NSAppleEventDescriptor]
      do {
        answer = try askITerm(
          "writepane",
          [scriptInteger(target.windowId), scriptInteger(target.tab.index), scriptText(id), list],
          answers: 2)
      } catch let failure as ScriptFailure {
        throw stopped(failure.code, after: start)
      }
      let (written, code) = (Int(answer[0].int32Value), Int(answer[1].int32Value))
      typedCharacterCount += characters(batch.prefix(written))
      if written == batch.count, code == 0 { continue }
      if written == 0, code != Int(errAETimeout) { inputMayHaveBeenSent = sentBefore }
      if code == broadcastingCode { throw BroadcastingInput(ref: ref, window: target.window.ref) }
      if !inputMayHaveBeenSent { throw ScriptFailure(code: code) }
      throw stopped(code, after: start + written)
    }
  }
}

let shellNames = Set([
  "zsh", "bash", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "pwsh", "xonsh", "elvish",
  "login",
])

func sendWithoutShowing(_ command: NativeCommand, app: AXUIElement, pid: pid_t) throws
  -> [String: Any]?
{
  let key = try command.operation == "send-key" ? resolveTerminalKey(command.target!) : nil
  return try withoutShowing(command, app: app, pid: pid) { target in
    let bytes = try key.map { key -> String in
      guard let bytes = scriptedKey(key) else { throw NeedsShowing(block: .key(key.name)) }
      return bytes
    }
    let id = target.chosen[0]
    let asked = command.paneRef
    let writer = ScriptedWriter(target: target, id: id, ref: target.ref(id, asked: asked))
    let before = try readScriptedPane(target, id: id, asked: asked)
    var promptReceipt: [String: Any]?
    if let message = command.promptMessage {
      func box() -> (rawText: String, box: PromptBox?) {
        guard let pane = try? readScriptedPane(target, id: id, asked: asked),
          !shellNames.contains(pane.job)
        else { return ("", nil) }
        return (pane.text, findPromptBoxWithoutCursor(rawText: pane.text))
      }
      let delivery = try deliverPrompt(
        message,
        to: PromptPane(
          ref: writer.ref, seesCursor: false, hidden: !target.tab.active, lag: 2, read: box,
          type: { try writer.write(scriptedPieces($0, newline: promptNewline.character)) },
          backspace: {
            try writer.write([namedTerminalKeys["backspace"]!.character], undoing: true)
          },
          submit: { try writer.write(["\r"]) }))
      promptReceipt = [
        "from": command.promptSender as Any? ?? NSNull(), "message": message,
        "outcome": delivery.outcome.rawValue,
        "boxBefore": delivery.boxBefore, "boxAfter": delivery.boxAfter as Any? ?? NSNull(),
      ]
    } else if let bytes {
      try writer.write([bytes])
    } else {
      try writer.write(scriptedPieces(try validateSendText(command.text!), submit: command.submit))
    }

    // Delivered. Nothing below may turn that into a failure or a second attempt.
    var after = before
    _ = waitUntil(2) {
      if let now = try? readScriptedPane(target, id: id, asked: asked) { after = now }
      return after.text != before.text
    }
    var receipt: [String: Any] = [
      "operation": command.operation,
      "status": "ok",
      "pid": pid,
      "observedAt": ISO8601DateFormatter().string(from: Date()),
      "window": target.windowSummary,
      "tab": target.tab.receipt,
      "pane": after.receipt(lineCount: splitTerminalLines(after.text).count),
      "inputMayHaveBeenSent": inputMayHaveBeenSent,
      "delivery": [
        "method": "applescript",
        "submit": command.submit,
        "characterCountBefore": before.text.utf16.count,
        "characterCountAfter": after.text.utf16.count,
        "cursorLineBefore": NSNull(),
        "cursorLineAfter": NSNull(),
        "bufferChanged": after.text != before.text,
      ],
    ]
    if let requested = command.target { receipt["requested"] = requested }
    if let promptReceipt { receipt["prompt"] = promptReceipt }
    return receipt
  }
}
