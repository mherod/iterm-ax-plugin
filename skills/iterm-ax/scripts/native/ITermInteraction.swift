import AppKit
import ApplicationServices
import Darwin

enum InteractionMode: String { case background, foreground }

let foregroundCapableOperations = Set([
  "switch-window", "switch-tab", "focus-pane", "panes", "read", "search", "scroll", "send",
  "send-key", "prompt", "new-window", "new-tab", "split",
])

func interactionArguments(_ input: [String]) throws -> (InteractionMode, [String]) {
  var arguments = input
  var mode = InteractionMode.background
  if let first = arguments.first, first.hasPrefix("--interaction=") {
    guard let selected = InteractionMode(rawValue: String(first.dropFirst("--interaction=".count)))
    else { throw Failure(description: "Use --interaction=background or --interaction=foreground") }
    mode = selected
    arguments.removeFirst()
    try require(
      arguments.first?.hasPrefix("--interaction") != true,
      "Specify --interaction only once, before the native command")
  }
  if mode == .foreground {
    try require(
      foregroundCapableOperations.contains(arguments.first ?? ""),
      "Foreground interaction requires a navigation, reading, scroll, layout or input command; inspect, windows, tabs and permissions remain read-only"
    )
  }
  return (mode, arguments)
}

// MARK: - Held input
let heldModifiers: [(flag: CGEventFlags, name: String)] = [
  (.maskCommand, "Command"), (.maskControl, "Control"), (.maskAlternate, "Option"),
  (.maskShift, "Shift"),
]

func heldInput(
  flags: (CGEventSourceStateID) -> CGEventFlags = { CGEventSource.flagsState($0) },
  button: (CGEventSourceStateID, CGMouseButton) -> Bool = {
    CGEventSource.buttonState($0, button: $1)
  }
) -> [String] {
  let down = flags(.hidSystemState)
  return heldModifiers.filter { down.contains($0.flag) }.map { $0.name }
    + (UInt32(0)..<32).compactMap { index in
      guard let candidate = CGMouseButton(rawValue: index), button(.hidSystemState, candidate)
      else { return nil }
      return "mouse button \(index + 1)"
    }
}

struct HeldInputFailure: Error, CustomStringConvertible {
  let held: [String]
  let withheld: String
  var description: String {
    "Physical input held (\(held.joined(separator: ", "))); \(withheld) withheld"
  }
}

func requireNoHeldInput(_ withheld: String, held: [String] = heldInput()) throws {
  if !held.isEmpty { throw HeldInputFailure(held: held, withheld: withheld) }
}

// Someone typing in another app holds Shift for moments at a time; wait those out.
func awaitReleasedInput(
  _ withheld: String, held: () -> [String] = { heldInput() }, attempts: Int = 40,
  wait: () -> Void = { settle(0.05) }
) throws {
  for _ in 0..<attempts where !held().isEmpty { wait() }
  try requireNoHeldInput(withheld, held: held())
}

// Foreground is a one-command capability. Failed commands are never replayed,
// and relinquished foreground ownership can never be reacquired.
final class ForegroundInteraction {
  let reason: String?
  init(reason: String? = nil) { self.reason = reason }
  private(set) var state = "not-started"
  private(set) var activationRequested = false
  private(set) var activationAccepted: Bool?
  private(set) var activated = false
  private(set) var foregroundBefore: pid_t?
  private(set) var pid: pid_t?
  private(set) var ownershipLost = false
  var ready: Bool { state == "activated" || state == "already-foreground" }

  var receipt: [String: Any] {
    var result: [String: Any] = [
      "mode": "foreground", "activationRequested": activationRequested, "activated": activated,
      "state": state, "method": "NSRunningApplication.activate", "focusRestoration": "none",
      "ownershipLost": ownershipLost,
    ]
    if let activationAccepted { result["activationAccepted"] = activationAccepted }
    if let foregroundBefore { result["foregroundBefore"] = foregroundBefore }
    if let pid { result["pid"] = pid }
    if let reason { result["reason"] = reason }
    return result
  }

  func start(
    pid: pid_t, originalForeground: pid_t, verify: () throws -> Void,
    foreground: () -> pid_t, interrupted: () -> Bool, heldInput: () -> [String],
    activate: () -> Bool, wait: () -> Void
  ) throws {
    try require(state == "not-started", "Foreground activation cannot be repeated")
    self.pid = pid
    foregroundBefore = originalForeground
    do {
      try require(!interrupted(), "Interrupted before foreground activation")
      try verify()
      try require(
        pid > 0 && originalForeground > 0 && foreground() == originalForeground,
        "Foreground application changed before activation; no activation requested")
      try requireNoHeldInput("foreground activation", held: heldInput())
      try require(!interrupted(), "Interrupted before foreground activation")
      try require(
        foreground() == originalForeground,
        "Foreground application changed before activation; no activation requested")
      if originalForeground == pid {
        state = "already-foreground"
      } else {
        activationRequested = true
        state = "activation-unconfirmed"
        activationAccepted = activate()
        activated = foreground() == pid
        try require(
          activationAccepted == true,
          "iTerm2 foreground activation was not accepted; inspect state before retrying")
        for _ in 0..<20 {
          try require(!interrupted(), "Interrupted while awaiting foreground activation")
          let current = foreground()
          if current == pid {
            activated = true
            break
          }
          try require(
            current == originalForeground,
            "Foreground application changed during activation; no reactivation attempted")
          wait()
        }
        try require(activated, "iTerm2 did not become foreground; no command input attempted")
        state = "activated"
      }
      try verify()
      try check(foreground: foreground(), interrupted: interrupted())
    } catch {
      state = "failed"
      throw error
    }
  }

  func check(foreground: pid_t, interrupted: Bool) throws {
    if interrupted || (ready && foreground != pid) { ownershipLost = true }
    try require(
      ready && !ownershipLost,
      "Foreground interaction interrupted or iTerm2 lost foreground; no reactivation or further input"
    )
  }
}

func requireForegroundInput() throws {
  if let foregroundInteraction {
    try foregroundInteraction.check(
      foreground: NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0,
      interrupted: interrupted)
  }
}

func interactionAXAction(_ element: AXUIElement, _ action: CFString) throws -> AXError {
  try requireForegroundInput()
  AXWalkMemo.invalidate()
  return AXUIElementPerformAction(element, action)
}

func interactionAXValue(_ element: AXUIElement, _ name: CFString, _ value: CFTypeRef) throws
  -> AXError
{
  try requireForegroundInput()
  AXWalkMemo.invalidate()
  return AXUIElementSetAttributeValue(element, name, value)
}

// iTerm2's tab radio buttons often report AXEnabled == false while supporting AXPress.
func pressTab(_ element: AXUIElement) throws {
  try require(
    actions(element).contains(kAXPressAction),
    "Tab control does not expose AXPress; input withheld")
  try require(
    try interactionAXAction(element, kAXPressAction as CFString) == .success,
    "Tab control did not accept AXPress; no coordinate fallback attempted")
}

// willPress runs after the control is known to be pressable, so callers never record
// input as possibly sent when nothing was pressed.
func pressEnabled(
  _ element: AXUIElement, label description: String = "Control", willPress: () -> Void = {}
) throws {
  // Menu items can stay disabled for a moment after iTerm2 is activated.
  let deadline = Date().addingTimeInterval(1)
  while (liveAttr(element, kAXEnabledAttribute) as? Bool) != true, Date() < deadline {
    settle(0.05)
  }
  try require(
    (liveAttr(element, kAXEnabledAttribute) as? Bool) == true
      && actions(element).contains(kAXPressAction),
    "\(description) is disabled or does not expose AXPress; input withheld")
  willPress()
  try require(
    try interactionAXAction(element, kAXPressAction as CFString) == .success,
    "\(description) did not accept AXPress; no coordinate fallback attempted")
}

// While another app is active, iTerm2 disables its split, paste and pane menu items
// (AXPress then reports success and does nothing), and opening a tab makes iTerm2
// bring itself forward. Those commands stop here instead of failing half way.
func requireFrontmost(
  _ what: String, because why: String,
  foreground: pid_t = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0,
  pid: pid_t = itermPid
) throws {
  if foreground != pid { throw ForegroundRequired(what: what, why: why) }
}

// Presses Next Pane until the target holds input focus. Each press waits for focus to
// move before deciding again, so a slow step is never mistaken for a missed one.
func cyclePaneFocus(
  maxSteps: Int, holds: () -> Bool, step: (Int) throws -> Void, awaitMove: () -> Bool
) throws -> Int? {
  if holds() { return 0 }
  guard maxSteps > 0 else { return nil }
  for count in 1...maxSteps {
    try step(count)
    let moved = awaitMove()
    if holds() { return count }
    if !moved { return nil }
  }
  return nil
}

func settle(_ interval: TimeInterval = 0.25) {
  axPause(until: Date().addingTimeInterval(interval))
}

// Records evidence without judging it. Use after an action: work that is already done
// must not be reported as stopped because the user moved on a moment later.
@discardableResult
func noteDesktop(_ stage: String) -> pid_t {
  let foreground = frontmostPid()
  let cursor = CGEvent(source: nil)?.location ?? .zero
  desktopSamples.append([
    "stage": stage, "foregroundPid": foreground, "cursor": [cursor.x, cursor.y],
  ])
  return foreground
}

// Use before an action: throws when the desktop is no longer safe to act on.
func sampleDesktop(_ stage: String) throws {
  try require(!interrupted, "Interrupted; inspect state before resuming")
  let foreground = noteDesktop(stage)
  try sharedFocus?.check()
  if let foregroundInteraction, foregroundInteraction.ready || foregroundInteraction.ownershipLost {
    try foregroundInteraction.check(foreground: foreground, interrupted: interrupted)
    return
  }
  try require(
    initialForeground == itermPid || foreground != itermPid,
    "iTerm2 became foreground; stopped without further input")
}

// MARK: - Covered-window geometry
let minimumVisibleSide: CGFloat = 8

func rectRemainder(_ target: CGRect, minus cover: CGRect) -> [CGRect] {
  let hit = target.intersection(cover)
  guard !hit.isNull, hit.width > 0, hit.height > 0 else { return [target] }
  var parts: [CGRect] = []
  if hit.minY > target.minY {
    parts.append(
      CGRect(x: target.minX, y: target.minY, width: target.width, height: hit.minY - target.minY))
  }
  if hit.maxY < target.maxY {
    parts.append(
      CGRect(x: target.minX, y: hit.maxY, width: target.width, height: target.maxY - hit.maxY))
  }
  if hit.minX > target.minX {
    parts.append(
      CGRect(x: target.minX, y: hit.minY, width: hit.minX - target.minX, height: hit.height))
  }
  if hit.maxX < target.maxX {
    parts.append(
      CGRect(x: hit.maxX, y: hit.minY, width: target.maxX - hit.maxX, height: hit.height))
  }
  return parts
}

func windowFullyCovered(_ target: CGRect, usable: [CGRect], above: [CGRect]) -> Bool {
  var visible = usable.map { target.intersection($0) }.filter {
    !$0.isNull && $0.width > 0 && $0.height > 0
  }
  for cover in above {
    visible = visible.flatMap { rectRemainder($0, minus: cover) }
    if visible.isEmpty { return true }
  }
  return !visible.contains { $0.width >= minimumVisibleSide && $0.height >= minimumVisibleSide }
}

struct WindowStack {
  let target: CGRect
  let above: [(pid: pid_t, bounds: CGRect)]
}

func windowStack(_ window: AXUIElement, _ pid: pid_t) -> WindowStack? {
  guard let rect = try? geometry(window) else { return nil }
  let rows =
    CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]] ?? []
  var above: [(pid: pid_t, bounds: CGRect)] = []
  for row in rows {
    guard (row[kCGWindowLayer as String] as? Int) == 0,
      let owner = row[kCGWindowOwnerPID as String] as? Int32,
      let raw = row[kCGWindowBounds as String] as? [String: Any],
      let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary)
    else { continue }
    if owner == pid && bounds == rect { return WindowStack(target: rect, above: above) }
    if (row[kCGWindowAlpha as String] as? Double ?? 1) >= 0.99 {
      above.append((pid: owner, bounds: bounds))
    }
  }
  return nil
}

func usableScreenAreas() -> [CGRect] {
  guard let primary = NSScreen.screens.first else { return [] }
  return NSScreen.screens.map {
    let frame = $0.visibleFrame
    return CGRect(
      x: frame.minX, y: primary.frame.maxY - frame.maxY, width: frame.width, height: frame.height)
  }
}

func noteIfWindowCovered(_ window: AXUIElement, _ pid: pid_t) {
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier != pid else { return }
  guard let stack = windowStack(window, pid) else { return }
  if windowFullyCovered(
    stack.target, usable: usableScreenAreas(), above: stack.above.map(\.bounds))
  {
    let note =
      "iTerm2's window is currently covered by other windows; window order was left unchanged"
    if !recoverySteps.contains(note) { recoverySteps.append(note) }
  }
}

// MARK: - Menu bar navigation (no coordinate clicks)
func findMenuItem(_ app: AXUIElement, path: [String]) throws -> AXUIElement {
  try require(!path.isEmpty, "Menu path cannot be empty")
  guard let rawBar = liveAttr(app, kAXMenuBarAttribute),
    CFGetTypeID(rawBar) == AXUIElementGetTypeID()
  else {
    throw Failure(description: "iTerm2 menu bar is unavailable")
  }
  var container = rawBar as! AXUIElement
  for (depth, title) in path.enumerated() {
    let children = liveAttr(container, kAXChildrenAttribute) as? [AXUIElement] ?? []
    let matches = children.filter { (liveAttr($0, kAXTitleAttribute) as? String) == title }
    try require(
      matches.count == 1,
      "Menu item \(path.prefix(depth + 1).joined(separator: " -> ")) was not uniquely exposed")
    let item = matches[0]
    if depth == path.count - 1 { return item }
    let subMenus = (liveAttr(item, kAXChildrenAttribute) as? [AXUIElement] ?? []).filter {
      role($0) == "AXMenu"
    }
    try require(
      subMenus.count == 1,
      "Submenu under \(path.prefix(depth + 1).joined(separator: " -> ")) is unavailable")
    container = subMenus[0]
  }
  throw Failure(description: "Menu item resolution failed")
}

// MARK: - Strict named terminal keys & text validation
struct KeySpec: Equatable {
  let name: String
  let keyCode: UInt16
  let modifiers: CGEventFlags
  let character: String
}

let namedTerminalKeys: [String: KeySpec] = [
  "enter": KeySpec(name: "enter", keyCode: 36, modifiers: [], character: "\r"),
  "tab": KeySpec(name: "tab", keyCode: 48, modifiers: [], character: "\t"),
  "escape": KeySpec(name: "escape", keyCode: 53, modifiers: [], character: "\u{1B}"),
  "backspace": KeySpec(name: "backspace", keyCode: 51, modifiers: [], character: "\u{7F}"),
  "delete": KeySpec(name: "delete", keyCode: 117, modifiers: [], character: "\u{F728}"),
  "space": KeySpec(name: "space", keyCode: 49, modifiers: [], character: " "),
  "up": KeySpec(name: "up", keyCode: 126, modifiers: [], character: "\u{F700}"),
  "down": KeySpec(name: "down", keyCode: 125, modifiers: [], character: "\u{F701}"),
  "left": KeySpec(name: "left", keyCode: 123, modifiers: [], character: "\u{F702}"),
  "right": KeySpec(name: "right", keyCode: 124, modifiers: [], character: "\u{F703}"),
  "home": KeySpec(name: "home", keyCode: 115, modifiers: [], character: "\u{F729}"),
  "end": KeySpec(name: "end", keyCode: 119, modifiers: [], character: "\u{F72B}"),
  "page-up": KeySpec(name: "page-up", keyCode: 116, modifiers: [], character: "\u{F72C}"),
  "page-down": KeySpec(name: "page-down", keyCode: 121, modifiers: [], character: "\u{F72D}"),
  "ctrl-c": KeySpec(name: "ctrl-c", keyCode: 8, modifiers: .maskControl, character: "\u{03}"),
  "ctrl-d": KeySpec(name: "ctrl-d", keyCode: 2, modifiers: .maskControl, character: "\u{04}"),
  "ctrl-z": KeySpec(name: "ctrl-z", keyCode: 6, modifiers: .maskControl, character: "\u{1A}"),
  "ctrl-l": KeySpec(name: "ctrl-l", keyCode: 37, modifiers: .maskControl, character: "\u{0C}"),
  "ctrl-a": KeySpec(name: "ctrl-a", keyCode: 0, modifiers: .maskControl, character: "\u{01}"),
  "ctrl-e": KeySpec(name: "ctrl-e", keyCode: 14, modifiers: .maskControl, character: "\u{05}"),
  "ctrl-u": KeySpec(name: "ctrl-u", keyCode: 32, modifiers: .maskControl, character: "\u{15}"),
  "ctrl-k": KeySpec(name: "ctrl-k", keyCode: 40, modifiers: .maskControl, character: "\u{0B}"),
  "ctrl-w": KeySpec(name: "ctrl-w", keyCode: 13, modifiers: .maskControl, character: "\u{17}"),
  "ctrl-r": KeySpec(name: "ctrl-r", keyCode: 15, modifiers: .maskControl, character: "\u{12}"),
]

func resolveTerminalKey(_ name: String) throws -> KeySpec {
  guard let spec = namedTerminalKeys[name] else {
    throw Failure(
      description:
        "Unsupported key \(name); allowed keys: \(namedTerminalKeys.keys.sorted().joined(separator: ", "))"
    )
  }
  return spec
}

func validateSendText(_ raw: String) throws -> String {
  let normalized = raw.replacingOccurrences(of: "\r\n", with: "\n")
    .replacingOccurrences(of: "\r", with: "\n")
  let count = normalized.unicodeScalars.count
  try require(count >= 1 && count <= 4000, "--text must contain 1 to 4000 characters")
  for scalar in normalized.unicodeScalars {
    let v = scalar.value
    if v == 10 || v == 9 { continue }
    try require(
      !(v < 32 || (127...159).contains(v)),
      "--text cannot contain control characters other than newline and tab; use send-key for control keys"
    )
  }
  return normalized
}

func postTerminalKey(
  _ spec: KeySpec, pid: pid_t, verifyBefore: () throws -> Void,
  markSent: () -> Void
) throws {
  try sampleDesktop("before-key-\(spec.name)")
  try require(
    CGPreflightPostEventAccess(),
    "Post-event access unavailable in this execution context; input withheld. Run read-only permissions through the runner's approved execution context before considering macOS setup; do not replay input automatically"
  )
  try awaitReleasedInput("key input")
  try verifyBefore()
  try requireForegroundInput()
  guard
    let down = CGEvent(keyboardEventSource: nil, virtualKey: spec.keyCode, keyDown: true),
    let up = CGEvent(keyboardEventSource: nil, virtualKey: spec.keyCode, keyDown: false)
  else {
    throw Failure(description: "Cannot construct keyboard event")
  }
  down.flags = spec.modifiers
  up.flags = spec.modifiers
  markSent()
  AXWalkMemo.invalidate()
  do {
    defer { up.postToPid(pid) }
    down.postToPid(pid)
    axPause(until: Date().addingTimeInterval(0.03))
  }
  noteDesktop("after-key-\(spec.name)")
}

// Characters of --text already posted, reported when typing stops part way.
var typedCharacterCount = 0

// Ends a chunk early rather than splitting a surrogate pair across two events.
func unicodeChunkEnd(_ units: [UniChar], from offset: Int, size: Int = 16) -> Int {
  let end = min(offset + size, units.count)
  if end < units.count, end - offset > 1, UTF16.isLeadSurrogate(units[end - 1]) { return end - 1 }
  return end
}

// verifyEach runs before every chunk and key, so typing stops as soon as the target
// pane loses focus instead of continuing into another pane.
func postUnicodeString(
  _ text: String, pid: pid_t, newline: KeySpec = namedTerminalKeys["enter"]!,
  verifyBefore: () throws -> Void, verifyEach: () throws -> Void,
  markSent: () -> Void
) throws {
  try sampleDesktop("before-text-input")
  try require(
    CGPreflightPostEventAccess(),
    "Post-event access unavailable in this execution context; input withheld. Run read-only permissions through the runner's approved execution context before considering macOS setup; do not replay input automatically"
  )
  try awaitReleasedInput("text input")
  try verifyBefore()
  try requireForegroundInput()

  // Split around newlines and tabs so they post with canonical virtual keys,
  // and post printable Unicode text in 16-unit UTF-16 chunks via CGEvent.
  var buffer: [UniChar] = []
  func flushBuffer() throws {
    guard !buffer.isEmpty else { return }
    var offset = 0
    while offset < buffer.count {
      try require(!interrupted, "Interrupted during text input; inspect terminal before retrying")
      try requireForegroundInput()
      let end = unicodeChunkEnd(buffer, from: offset)
      var chunk = Array(buffer[offset..<end])
      guard
        let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
        let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
      else {
        throw Failure(description: "Cannot construct Unicode keyboard event")
      }
      // A fresh event inherits the user's held modifiers unless they are cleared.
      down.flags = []
      up.flags = []
      down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
      up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
      try verifyEach()
      markSent()
      AXWalkMemo.invalidate()
      do {
        defer { up.postToPid(pid) }
        down.postToPid(pid)
        axPause(until: Date().addingTimeInterval(0.015))
      }
      typedCharacterCount += String(decoding: chunk, as: UTF16.self).unicodeScalars.count
      offset = end
    }
    buffer.removeAll(keepingCapacity: true)
  }

  for scalar in text.unicodeScalars {
    if scalar.value == 10 {
      try flushBuffer()
      try postTerminalKey(
        newline, pid: pid, verifyBefore: verifyEach, markSent: markSent)
      typedCharacterCount += 1
    } else if scalar.value == 9 {
      try flushBuffer()
      try postTerminalKey(
        namedTerminalKeys["tab"]!, pid: pid, verifyBefore: verifyEach, markSent: markSent)
      typedCharacterCount += 1
    } else {
      for unit in scalar.utf16 { buffer.append(unit) }
    }
  }
  try flushBuffer()
  noteDesktop("after-text-input")
}

// MARK: - Guarded temporary clipboard preservation
var clipboardRestoration: String?

func withPasteClipboard<T>(
  _ text: String, board: NSPasteboard = .general,
  _ body: (_ checkOwnership: () throws -> Void) throws -> T
) throws -> T {
  if #available(macOS 15.4, *), board.name == .general {
    try require(
      board.accessBehavior == .alwaysAllow, "Silent clipboard access unavailable; no clipboard read"
    )
  }
  let originalCount = board.changeCount
  guard let items = board.pasteboardItems else {
    throw Failure(description: "Clipboard items unavailable; unchanged")
  }
  var saved: [NSPasteboardItem] = []
  var bytes = 0
  for item in items {
    try require(saved.count < 64, "Clipboard exceeds preservation bound; unchanged")
    let copy = NSPasteboardItem()
    for type in item.types {
      guard let data = item.data(forType: type) else {
        throw Failure(description: "Clipboard representation unavailable; unchanged")
      }
      bytes += data.count
      try require(
        bytes <= 16 * 1024 * 1024 && copy.setData(data, forType: type),
        "Clipboard exceeds preservation bound; unchanged")
    }
    saved.append(copy)
  }
  try require(
    board.changeCount == originalCount, "Clipboard changed during preservation; paste withheld")
  let tagType = NSPasteboard.PasteboardType("org.iterm-ax.paste-lease")
  let tag = UUID().uuidString
  let payload = NSPasteboardItem()
  try require(
    payload.setString(text, forType: .string) && payload.setString(tag, forType: tagType),
    "Paste clipboard payload unavailable")
  let clearedCount = board.prepareForNewContents(with: [.currentHostOnly])
  var ownedCount = clearedCount
  defer {
    let ownsPayload = board.string(forType: tagType) == tag
    let ownsEmpty = ownedCount == clearedCount && board.pasteboardItems?.isEmpty == true
    if (ownsPayload || ownsEmpty) && board.changeCount == ownedCount {
      let restoreCount = board.prepareForNewContents(with: [.currentHostOnly])
      if board.changeCount == restoreCount && (saved.isEmpty || board.writeObjects(saved)) {
        let verificationCount = board.changeCount
        let restored = board.pasteboardItems ?? []
        let equal =
          restored.count == saved.count
          && zip(restored, saved).allSatisfy { left, right in
            left.types == right.types
              && left.types.allSatisfy { left.data(forType: $0) == right.data(forType: $0) }
          }
        clipboardRestoration =
          equal && board.changeCount == verificationCount
          ? "restored" : "changed-during-restoration"
      } else {
        clipboardRestoration = "restoration-failed-or-contended"
      }
    } else {
      clipboardRestoration = "newer-copy-preserved"
    }
    recoverySteps.append("Temporary paste clipboard: \(clipboardRestoration!)")
  }
  try require(board.changeCount == clearedCount, "Clipboard changed after claim; paste withheld")
  try require(board.writeObjects([payload]), "Clipboard paste write failed")
  ownedCount = board.changeCount
  func checkOwnership() throws {
    try require(
      board.string(forType: tagType) == tag && board.changeCount == ownedCount,
      "Clipboard changed before paste; paste withheld")
  }
  try checkOwnership()
  return try body(checkOwnership)
}
