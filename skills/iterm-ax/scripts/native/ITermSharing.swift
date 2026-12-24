import AppKit
import ApplicationServices

// Sharing iTerm2 with the person using it.
//
// Keystrokes go to whichever pane iTerm2 has focused, so focusing a pane for the helper
// also redirects whatever the user is typing in iTerm2. The rules:
//   - Background mode never takes the keyboard from the window, tab or pane in use.
//   - When focus may be taken, wait for a pause in physical input first, stop as soon as
//     physical input arrives, and hand the pane, tab, window and app back afterwards.
//   - Commands whose whole purpose is to move focus leave it where the user asked.

// Errors that already name their cause and remedy, so no diagnostic capture is needed.
protocol GuidedError: Error, CustomStringConvertible { var next: String { get } }

struct ForegroundRequired: GuidedError {
  let what: String
  let why: String
  var description: String {
    "\(what) needs iTerm2 in front: \(why). iTerm2 was left in the background and no input was sent"
  }
  var next: String {
    "If the user allows iTerm2 to come forward, rerun the same command with --interaction=foreground."
  }
}

struct FocusInUse: GuidedError {
  let operation: String
  let window: String
  var description: String {
    "iTerm2 is in use and \(operation) on \(window) would take the keyboard from the window, tab or pane the user is in. Focus was left alone and no input was sent"
  }
  var next: String {
    "If the user allows it, rerun with --interaction=foreground: it waits for a pause in typing, borrows focus briefly and hands it back."
  }
}

struct UserBusy: GuidedError {
  let waited: Int
  var description: String {
    "The user kept typing or clicking for \(waited) seconds, so focus was left alone and no input was sent"
  }
  var next: String { "Rerun the same command when the user pauses." }
}

struct UserInterrupted: GuidedError {
  var description: String {
    "The user typed or clicked while focus was borrowed; stopped to stay out of the way"
  }
  var next: String {
    "Read the target pane to see what arrived, then rerun only the missing part when the user pauses."
  }
}

let navigationOperations = Set(["switch-window", "switch-tab", "focus-pane"])
let layoutOperations = Set(["new-window", "new-tab", "split"])
let keyboardOperations = navigationOperations.union(layoutOperations)
  .union(["send", "send-key", "prompt"])

enum FocusDecision: Equatable {
  // The user's keyboard is not affected.
  case free
  // The keyboard is affected: wait for a pause, watch for the user, hand it back.
  case lease
  // Not allowed without --interaction=foreground.
  case refuse
}

func focusDecision(
  operation: String, foregroundAllowed: Bool, itermInFront: Bool,
  windowIsKey: Bool, changesTab: Bool, changesPane: Bool
) -> FocusDecision {
  // The user is typing into another app and iTerm2 will stay behind it.
  if !itermInFront && !foregroundAllowed { return .free }
  let usesKeyboard = keyboardOperations.contains(operation)
  let takesFocus =
    usesKeyboard ? (!windowIsKey || changesTab || changesPane) : (windowIsKey && changesTab)
  if itermInFront && !foregroundAllowed && takesFocus && !navigationOperations.contains(operation) {
    return .refuse
  }
  // Activating iTerm2 redirects the keyboard whatever the command does next.
  if !itermInFront { return .lease }
  return takesFocus || usesKeyboard ? .lease : .free
}

// MARK: - Physical input

let physicalClicks: [CGEventType] = [.leftMouseDown, .rightMouseDown, .otherMouseDown]
let physicalPresses: [CGEventType] = [.keyDown] + physicalClicks

// Hardware events only: keystrokes this helper posts to iTerm2's process do not count.
func secondsSincePhysical(_ types: [CGEventType]) -> TimeInterval {
  types.map { CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: $0) }.min()
    ?? .infinity
}

let requiredPause: TimeInterval = 0.8
let maximumPauseWait: TimeInterval = 10

func waitForPause(
  quiet: () -> TimeInterval, elapsed: () -> TimeInterval, interrupted: () -> Bool,
  wait: () -> Void
) throws {
  while quiet() < requiredPause {
    try require(!interrupted(), "Interrupted while waiting for the user to pause")
    if elapsed() >= maximumPauseWait { throw UserBusy(waited: Int(maximumPauseWait)) }
    wait()
  }
}

func frontmostPid() -> pid_t {
  NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
}

func sameElement(_ a: AXUIElement?, _ b: AXUIElement?) -> Bool {
  guard let a, let b else { return false }
  return CFEqual(a, b)
}

func tabIsActive(_ tab: AXUIElement) -> Bool {
  let values = liveAttrs(tab, [kAXValueAttribute, kAXSelectedAttribute])
  return (values[0] as? NSNumber)?.intValue == 1 || (values[1] as? Bool) == true
}

func waitUntil(_ timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
  let deadline = Date().addingTimeInterval(timeout)
  while !condition() {
    if Date() >= deadline { return false }
    settle(0.05)
  }
  return true
}

// Records what a command changed on its way to the target and puts it back.
final class SharedFocus {
  private let app: AXUIElement
  private let pid: pid_t
  private let returnsFocus: Bool
  private var frontPid: pid_t
  private var keyWindow: AXUIElement?
  private var startedAt = ProcessInfo.processInfo.systemUptime
  private var leased = false
  private var takenWindow: AXUIElement?
  private var changedTabs: [(original: AXUIElement, selected: AXUIElement)] = []
  private var changedPane: (window: ITermWindow, original: AXUIElement, paneCount: Int)?
  private var finished = false
  private(set) var receipt: [String: Any]?

  init(app: AXUIElement, pid: pid_t, returnsFocus: Bool) {
    self.app = app
    self.pid = pid
    self.returnsFocus = returnsFocus
    frontPid = frontmostPid()
    keyWindow = liveInputFocus(app).window
  }

  private var elapsed: TimeInterval { ProcessInfo.processInfo.systemUptime - startedAt }

  func beginLease() throws {
    let waitStarted = ProcessInfo.processInfo.systemUptime
    try waitForPause(
      quiet: { secondsSincePhysical(physicalPresses + [.flagsChanged]) },
      elapsed: { ProcessInfo.processInfo.systemUptime - waitStarted },
      interrupted: { interrupted }, wait: { settle(0.1) })
    // The user may have moved while we waited, so this is what gets handed back.
    frontPid = frontmostPid()
    keyWindow = liveInputFocus(app).window
    startedAt = ProcessInfo.processInfo.systemUptime
    leased = true
  }

  var userIntervened: Bool { leased && secondsSincePhysical(physicalPresses) < elapsed }

  func check() throws { if userIntervened { throw UserInterrupted() } }

  func tookWindow(_ window: AXUIElement) {
    if !sameElement(window, keyWindow) { takenWindow = window }
  }

  func changedTab(from original: AXUIElement?, to selected: AXUIElement) {
    if let original { changedTabs.append((original, selected)) }
  }

  func changingPane(in window: ITermWindow, from original: AXUIElement?, paneCount: Int) {
    if changedPane == nil, let original { changedPane = (window, original, paneCount) }
  }

  // Safe to call more than once. Runs before the receipt is written on every path,
  // including failures, and undoes only what is still as this command left it.
  func handBack(afterFailure: Bool = false) {
    guard !finished else { return }
    finished = true
    let broughtForward = frontPid != pid && frontmostPid() == pid && leased
    guard
      returnsFocus || afterFailure,
      changedPane != nil || !changedTabs.isEmpty || takenWindow != nil || broughtForward
    else { return }
    let intervened = userIntervened
    // A click inside iTerm2 is the user choosing where to be. Leave them there.
    if frontmostPid() == pid, secondsSincePhysical(physicalClicks) < elapsed {
      receipt = ["state": "left-to-user", "returned": [String](), "userIntervened": intervened]
      return
    }
    var returned: [String] = []
    var missed: [String] = []
    func record(_ item: String, _ ok: Bool) { if ok { returned.append(item) } else { missed.append(item) } }

    if let changedPane { record("pane", returnPane(changedPane)) }
    for change in changedTabs.reversed() where tabIsActive(change.selected) {
      AXWalkMemo.invalidate()
      _ = AXUIElementPerformAction(change.original, kAXPressAction as CFString)
      record("tab", waitUntil(1) { tabIsActive(change.original) })
    }
    if let takenWindow, let keyWindow, sameElement(liveInputFocus(app).window, takenWindow) {
      AXWalkMemo.invalidate()
      _ = AXUIElementSetAttributeValue(keyWindow, kAXMainAttribute as CFString, kCFBooleanTrue)
      record("window", waitUntil(1) { sameElement(liveInputFocus(app).window, keyWindow) })
    }
    if broughtForward {
      _ = NSRunningApplication(processIdentifier: frontPid)?.activate(options: [])
      record("app", waitUntil(1.5) { frontmostPid() == frontPid })
    }
    // iTerm2 or the user already moved focus on, for example because the window closed.
    if returned.isEmpty && missed.isEmpty { return }
    var result: [String: Any] = [
      "state": missed.isEmpty ? "returned" : "incomplete", "returned": returned,
      "userIntervened": intervened,
    ]
    if !missed.isEmpty { result["missed"] = missed }
    receipt = result
  }

  private func returnPane(
    _ change: (window: ITermWindow, original: AXUIElement, paneCount: Int)
  ) -> Bool {
    guard
      let nextPane = try? findMenuItem(
        app, path: ["Window", "Split Pane", "Select Split Pane", "Next Pane"])
    else { return false }
    var before: AXUIElement?
    let steps = try? cyclePaneFocus(
      maxSteps: change.paneCount + 1,
      holds: { holdsInputFocus(change.window, change.original) },
      step: { _ in
        let focus = liveInputFocus(app)
        try require(
          sameElement(focus.window, change.window.element), "Key window changed; pane left alone")
        before = focus.element
        AXWalkMemo.invalidate()
        _ = AXUIElementPerformAction(nextPane, kAXPressAction as CFString)
      },
      awaitMove: {
        waitUntil(1) { liveInputFocus(app).element.map { !sameElement($0, before) } ?? false }
      })
    return steps.flatMap { $0 } != nil
  }
}

var sharedFocus: SharedFocus?
