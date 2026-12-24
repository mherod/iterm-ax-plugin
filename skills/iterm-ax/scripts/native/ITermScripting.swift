import AppKit

// Reads a tab that is not showing. Accessibility exposes only its title, so this asks iTerm2
// through AppleScript, which answers without showing the tab, taking focus or coming forward.
// It is used only when macOS already allows it: asking for permission would interrupt the user.

// What AppleScript says about one window: the terminal device of every split pane, by tab,
// and the device of the pane in use in the tab that is showing.
struct ScriptedTabs: Equatable {
  let devices: [[String]]
  let shown: String
}

enum HiddenTabMatch: Equatable {
  case matched
  case splitPanes(Int)
  case differs
}

// AppleScript and accessibility number the tabs separately, so text is only attributed to a
// tab when both agree on how many there are and which one is showing, before and after.
func matchHiddenTab(
  before: ScriptedTabs, after: ScriptedTabs, tabCount: Int, shownIndex: Int, targetIndex: Int
) -> HiddenTabMatch {
  guard
    before == after, before.devices.count == tabCount, shownIndex != targetIndex,
    (1...max(1, tabCount)).contains(shownIndex), (1...max(1, tabCount)).contains(targetIndex),
    !before.shown.isEmpty, before.devices[shownIndex - 1].contains(before.shown)
  else { return .differs }
  let panes = before.devices[targetIndex - 1]
  if panes.count > 1 { return .splitPanes(panes.count) }
  return panes.first.map { !$0.isEmpty } == true ? .matched : .differs
}

// Reads only. The window is addressed by id, because a position points at another window
// once the user clicks one.
func hiddenTabScript(windowId: Int, tabIndex: Int) -> String {
  let window = "window id \(windowId)"
  let session = "session 1 of tab \(tabIndex) of \(window)"
  return """
    if application id "\(itermBundleId)" is not running then error number -600
    with timeout of 5 seconds
      tell application id "\(itermBundleId)"
        set shownBefore to tty of current session of current tab of \(window)
        set devicesBefore to tty of sessions of tabs of \(window)
        set foundText to ""
        set foundFolder to ""
        if (count of devicesBefore) is greater than or equal to \(tabIndex) then
          if (count of item \(tabIndex) of devicesBefore) is 1 then
            set foundText to text of \(session)
            try
              set foundFolder to variable \(session) named "session.path"
            end try
          end if
        end if
        set shownAfter to tty of current session of current tab of \(window)
        set devicesAfter to tty of sessions of tabs of \(window)
        return {shownBefore, devicesBefore, foundText, foundFolder, shownAfter, devicesAfter}
      end tell
    end timeout
    """
}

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

enum HiddenReadBlock: Equatable {
  case visibleOnly
  case permission
  case splitPanes(Int)
  case noAnswer(Int)
  case tabsDiffer

  func note(_ tab: String) -> String {
    switch self {
    case .visibleOnly:
      return
        "--visible works only on a tab that is showing. Leave it out to read \(tab) without showing it."
    case .permission:
      return
        "Reading \(tab) without showing it needs macOS to allow AppleScript for iTerm2. With the user's agreement, run tabs --processes once and have them accept the macOS prompt."
    case .splitPanes(let count):
      return
        "\(tab) has \(count) split panes. It has to be showing to tell which pane is which."
    case .noAnswer(let code):
      return
        "iTerm2 did not answer when asked for \(tab) without showing it (AppleScript error \(code))."
    case .tabsDiffer:
      return
        "The tabs were changing, or AppleScript and accessibility disagreed about them, so \(tab) could not be read without showing it."
    }
  }
}

struct HiddenRead {
  let tab: ITermTab
  let tabCount: Int
  let text: String
  let cwd: String?

  // Focus, bounds, cursor and scroll position exist only while the tab is showing.
  func paneReceipt(lineCount: Int) -> [String: Any] {
    [
      "index": 1, "ref": "p1", "description": "shell", "cwd": cwd as Any? ?? NSNull(),
      "focused": NSNull(), "bounds": NSNull(), "characterCount": text.utf16.count,
      "lineCount": lineCount, "cursorLine": NSNull(), "selectedTextLength": 0,
      "scrollPosition": NSNull(), "scrollBarHidden": NSNull(), "scrollBarSettable": false,
      "scrollable": false, "scrollActions": [String](), "visibleCharacterRange": NSNull(),
      "selectedTextRange": NSNull(),
    ]
  }
}

// Never prompts: an undecided or refused permission is simply "no".
func mayScriptITerm(_ pid: pid_t) -> Bool {
  let target = NSAppleEventDescriptor(processIdentifier: pid)
  guard let address = target.aeDesc else { return false }
  return AEDeterminePermissionToAutomateTarget(address, typeWildCard, typeWildCard, false) == noErr
}

func listItems(_ value: NSAppleEventDescriptor?) -> [NSAppleEventDescriptor] {
  guard let value, value.numberOfItems > 0 else { return [] }
  return (1...value.numberOfItems).compactMap { value.atIndex($0) }
}

func scriptedTabs(shown: NSAppleEventDescriptor?, devices: NSAppleEventDescriptor?) -> ScriptedTabs {
  ScriptedTabs(
    devices: listItems(devices).map { listItems($0).map { $0.stringValue ?? "" } },
    shown: shown?.stringValue ?? "")
}

// Returns nil when the tab is already showing, or when it has to be shown to be read. The
// second case leaves a note in the receipt, so the caller learns why the tab was switched.
func readHiddenTab(_ command: NativeCommand, window: ITermWindow, pid: pid_t) throws -> HiddenRead? {
  // Foreground mode was asked for by name, so it keeps showing the tab.
  guard let tabRef = command.tabRef, command.interaction != .foreground else { return nil }
  var block = HiddenReadBlock.tabsDiffer
  attempts: for _ in 0..<3 {
    let tabs = try discoverTabs(window)
    let target = tabs[try resolveTabTarget(tabs.map(\.descriptor), ref: tabRef)]
    guard !target.active, let element = target.element else { return nil }
    guard let windowId = window.cgWindowId, let shown = tabs.first(where: \.active) else { break }
    if command.sliceMode == .visible { block = .visibleOnly; break }
    guard mayScriptITerm(pid) else { block = .permission; break }

    var failure: NSDictionary?
    let reply = NSAppleScript(source: hiddenTabScript(windowId: windowId, tabIndex: target.index))?
      .executeAndReturnError(&failure)
    AXWalkMemo.invalidate()
    if let failure {
      let code = failure[NSAppleScript.errorNumber] as? Int ?? 0
      block = code == Int(errAEEventNotPermitted) ? .permission : .noAnswer(code)
      break
    }
    guard let reply, reply.numberOfItems == 6 else { block = .noAnswer(0); break }
    let match = matchHiddenTab(
      before: scriptedTabs(shown: reply.atIndex(1), devices: reply.atIndex(2)),
      after: scriptedTabs(shown: reply.atIndex(5), devices: reply.atIndex(6)),
      tabCount: tabs.count, shownIndex: shown.index, targetIndex: target.index)
    switch match {
    case .splitPanes(let count):
      block = .splitPanes(count)
      break attempts
    case .differs:
      settle(0.1)
      continue
    case .matched:
      let now = try discoverTabs(window)
      guard now.count == tabs.count, sameElement(now[target.index - 1].element, element) else {
        continue
      }
      if let paneRef = command.paneRef {
        _ = try resolvePaneTarget(
          [PaneTargetDescriptor(index: 1, ref: "p1", focused: nil)], ref: paneRef)
      }
      return HiddenRead(
        tab: target, tabCount: tabs.count, text: trimScriptedText(reply.atIndex(3)?.stringValue ?? ""),
        cwd: scriptedFolder(reply.atIndex(4)?.stringValue))
    }
  }
  recoverySteps.append(block.note(tabRef))
  return nil
}
