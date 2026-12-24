import AppKit
import ApplicationServices
import Darwin

struct Failure: Error, CustomStringConvertible { let description: String }
func require(_ ok: Bool, _ message: String) throws {
  if !ok { throw Failure(description: message) }
}

func axErrorName(_ result: AXError) -> String {
  switch result {
  case .success: return "success"
  case .apiDisabled: return "api-disabled"
  case .cannotComplete: return "cannot-complete"
  case .invalidUIElement: return "invalid-ui-element"
  case .attributeUnsupported: return "attribute-unsupported"
  case .actionUnsupported: return "action-unsupported"
  case .noValue: return "no-value"
  case .illegalArgument: return "illegal-argument"
  case .failure: return "failure"
  case .notImplemented: return "not-implemented"
  default: return "unknown"
  }
}

// Opt-in read accounting. ITERM_AX_PROFILE=1 prints one stderr line at exit with
// counts only: no terminal text, titles or paths.
final class AXProfile {
  static let shared: AXProfile? =
    ["1", "sites"].contains(ProcessInfo.processInfo.environment["ITERM_AX_PROFILE"] ?? "")
    ? AXProfile() : nil
  private let listSites = ProcessInfo.processInfo.environment["ITERM_AX_PROFILE"] == "sites"
  private var sites: [String: (walks: Int, nodes: Int)] = [:]
  private let started = Date()
  private var counts: [String: Int] = [:]
  private var seconds: [String: TimeInterval] = [:]

  private init() {
    atexit { AXProfile.shared?.report() }
  }

  func walk(_ site: String, nodes: Int) {
    counts["walk", default: 0] += 1
    let previous = sites[site] ?? (0, 0)
    sites[site] = (previous.walks + 1, previous.nodes + nodes)
  }

  func record(_ kind: String, since start: Date) {
    counts[kind, default: 0] += 1
    seconds[kind, default: 0] += Date().timeIntervalSince(start)
  }

  func count(_ kind: String) { counts[kind, default: 0] += 1 }

  private func report() {
    let parts = counts.keys.sorted().map { key -> String in
      guard let spent = seconds[key] else { return "\(key)=\(counts[key] ?? 0)" }
      return "\(key)=\(counts[key] ?? 0)/\(Int(spent * 1000))ms"
    }
    let line =
      "ax-profile total=\(Int(Date().timeIntervalSince(started) * 1000))ms "
      + parts.joined(separator: " ") + "\n"
    FileHandle.standardError.write(Data(line.utf8))
    guard listSites else { return }
    for (site, total) in sites.sorted(by: { $0.value.nodes > $1.value.nodes }) {
      FileHandle.standardError.write(
        Data("ax-walk \(site) walks=\(total.walks) nodes=\(total.nodes)\n".utf8))
    }
  }
}

func liveAttr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  let started = AXProfile.shared.map { _ in Date() }
  defer { if let started { AXProfile.shared?.record("read", since: started) } }
  var value: CFTypeRef?
  guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else {
    return nil
  }
  return value
}

func liveAttrs(_ element: AXUIElement, _ names: [String]) -> [CFTypeRef?] {
  let started = AXProfile.shared.map { _ in Date() }
  var raw: CFArray?
  let result = AXUIElementCopyMultipleAttributeValues(
    element, names as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &raw)
  if let started { AXProfile.shared?.record("batch", since: started) }
  guard result == .success, let values = raw as? [AnyObject], values.count == names.count else {
    return names.map { liveAttr(element, $0) }
  }
  return values.map { value -> CFTypeRef? in
    if value is NSNull { return nil }
    if CFGetTypeID(value) == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError {
      return nil
    }
    return value
  }
}

func liveParamAttr(_ element: AXUIElement, _ name: String, _ parameter: CFTypeRef) -> CFTypeRef? {
  let started = AXProfile.shared.map { _ in Date() }
  defer { if let started { AXProfile.shared?.record("param", since: started) } }
  var value: CFTypeRef?
  guard
    AXUIElementCopyParameterizedAttributeValue(element, name as CFString, parameter, &value)
      == .success
  else { return nil }
  return value
}

let walkMemoNames = [
  kAXRoleAttribute as String, kAXSubroleAttribute as String, kAXIdentifierAttribute as String,
  kAXRoleDescriptionAttribute as String,
]
let walkReadNames = [kAXChildrenAttribute as String] + walkMemoNames

enum AXWalkMemo {
  static let lifetime: TimeInterval = 0.2
  private static var entries: [AXIdentity: (at: TimeInterval, values: [CFTypeRef?])] = [:]

  static func store(_ element: AXUIElement, _ values: [CFTypeRef?]) {
    if entries.count >= 20_000 { entries.removeAll(keepingCapacity: true) }
    entries[AXIdentity(element: element)] = (ProcessInfo.processInfo.systemUptime, values)
  }

  static func value(
    _ element: AXUIElement, _ name: String, now: TimeInterval = ProcessInfo.processInfo.systemUptime
  ) -> CFTypeRef?? {
    guard let slot = walkMemoNames.firstIndex(of: name), !entries.isEmpty,
      let entry = entries[AXIdentity(element: element)], now - entry.at < lifetime
    else { return nil }
    return .some(entry.values[slot])
  }

  static func invalidate() {
    entries.removeAll(keepingCapacity: true)
  }
}

func axPause(until date: Date) {
  AXWalkMemo.invalidate()
  RunLoop.current.run(until: date)
  AXWalkMemo.invalidate()
}

func attr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  if let remembered = AXWalkMemo.value(element, name) {
    AXProfile.shared?.count("memo")
    return remembered
  }
  return liveAttr(element, name)
}

func string(_ element: AXUIElement, _ name: String) -> String {
  attr(element, name) as? String ?? ""
}

func role(_ element: AXUIElement) -> String { string(element, kAXRoleAttribute) }

func label(_ element: AXUIElement) -> String {
  [kAXTitleAttribute, kAXDescriptionAttribute].map { string(element, $0) }.first { !$0.isEmpty }
    ?? ""
}

func actions(_ element: AXUIElement) -> [String] {
  var names: CFArray?
  guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
  return names as? [String] ?? []
}

func isSettable(_ element: AXUIElement, _ name: String) -> Bool {
  var value = DarwinBoolean(false)
  guard AXUIElementIsAttributeSettable(element, name as CFString, &value) == .success else {
    return false
  }
  return value.boolValue
}

func geometry(_ element: AXUIElement) throws -> CGRect {
  let values = liveAttrs(element, [kAXPositionAttribute, kAXSizeAttribute])
  guard let p = values[0], let s = values[1],
    CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID()
  else {
    throw Failure(description: "Window geometry unavailable")
  }
  var point = CGPoint.zero
  var size = CGSize.zero
  try require(
    AXValueGetValue(p as! AXValue, .cgPoint, &point)
      && AXValueGetValue(s as! AXValue, .cgSize, &size),
    "Invalid window geometry")
  return CGRect(origin: point, size: size)
}

func boundsDict(_ rect: CGRect?) -> Any {
  guard let rect,
    [rect.origin.x, rect.origin.y, rect.size.width, rect.size.height].allSatisfy({ $0.isFinite })
  else { return NSNull() }
  return [
    "x": rect.origin.x, "y": rect.origin.y, "width": rect.size.width, "height": rect.size.height,
  ]
}

func cfRangeValue(_ raw: CFTypeRef?) -> CFRange? {
  guard let raw, CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
  var range = CFRange(location: 0, length: 0)
  guard AXValueGetValue(raw as! AXValue, .cfRange, &range) else { return nil }
  return range
}

struct Node {
  let element: AXUIElement
  let depth: Int
  var parent: Int = -1
}

struct AXIdentity: Hashable {
  let element: AXUIElement
  static func == (lhs: AXIdentity, rhs: AXIdentity) -> Bool { CFEqual(lhs.element, rhs.element) }
  func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }
}

final class AXIdentitySet {
  private var identities = Set<AXIdentity>()
  private(set) var repeatedReferences = 0
  var count: Int { identities.count }
  func contains(_ element: AXUIElement) -> Bool {
    identities.contains(AXIdentity(element: element))
  }
  @discardableResult func insert(_ element: AXUIElement) -> Bool {
    let inserted = identities.insert(AXIdentity(element: element)).inserted
    if !inserted { repeatedReferences += 1 }
    return inserted
  }
}

func mergeAXChildren(_ children: [AXUIElement], windows: [AXUIElement]) -> [AXUIElement] {
  let seen = AXIdentitySet()
  for child in children { seen.insert(child) }
  return children + windows.filter { seen.insert($0) }
}

func mergedChildren(_ element: AXUIElement, children: CFTypeRef?, role: CFTypeRef?)
  -> [AXUIElement]
{
  let children = children as? [AXUIElement] ?? []
  guard role as? String == "AXApplication" else { return children }
  return mergeAXChildren(
    children, windows: liveAttr(element, kAXWindowsAttribute) as? [AXUIElement] ?? [])
}

func accessibilityChildren(_ element: AXUIElement) -> [AXUIElement] {
  let values = liveAttrs(element, walkReadNames)
  AXWalkMemo.store(element, Array(values.dropFirst()))
  return mergedChildren(element, children: values[0], role: values[1])
}

func tree(
  _ root: AXUIElement, children: (AXUIElement) -> [AXUIElement] = accessibilityChildren,
  now: () -> Date = { Date() }, maxNodes: Int = 5000, maxDepth: Int = 40, budget: TimeInterval = 8,
  file: String = #fileID, line: Int = #line
) throws -> [Node] {
  var result: [Node] = []
  defer { AXProfile.shared?.walk("\(file):\(line)", nodes: result.count) }
  let deadline = now().addingTimeInterval(budget)
  let seen = AXIdentitySet()
  seen.insert(root)
  var queue = [Node(element: root, depth: 0)]
  var cursor = 0
  while cursor < queue.count {
    try require(
      now() < deadline && result.count < maxNodes,
      "Accessibility traversal exceeded bounds; narrow the visible UI and retry")
    let node = queue[cursor]
    cursor += 1
    result.append(node)
    for child in children(node.element) {
      try require(
        now() < deadline, "Accessibility traversal deadline reached; inspect state before retrying")
      if !seen.insert(child) { continue }
      try require(
        queue.count < maxNodes && node.depth < maxDepth,
        "Accessibility traversal exceeded bounds; narrow the visible UI and retry")
      queue.append(Node(element: child, depth: node.depth + 1, parent: cursor - 1))
    }
    try require(
      now() < deadline, "Accessibility traversal deadline reached; inspect state before retrying")
  }
  return result
}

func matchingCGWindowIds(_ rect: CGRect, pid: pid_t) -> [Int] {
  let rows =
    CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]] ?? []
  return rows.filter { row in
    guard (row[kCGWindowOwnerPID as String] as? Int32) == pid,
      (row[kCGWindowLayer as String] as? Int) == 0,
      let raw = row[kCGWindowBounds as String] as? [String: Any],
      let bounds = CGRect(dictionaryRepresentation: raw as CFDictionary)
    else { return false }
    return bounds == rect
  }.compactMap { $0[kCGWindowNumber as String] as? Int }
}

func windowId(_ window: AXUIElement, _ pid: pid_t) throws -> Int {
  let rect = try geometry(window)
  let ids = matchingCGWindowIds(rect, pid: pid)
  try require(ids.count == 1, "Cannot uniquely match iTerm2 window; no input posted")
  return ids[0]
}

// MARK: - Pure iTerm2 domain helpers (tested in native guard harness)

func parseFileDocumentURL(_ raw: String?) -> String? {
  guard let raw else { return nil }
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  guard !trimmed.isEmpty, trimmed.lowercased().hasPrefix("file:") else { return nil }
  if let url = URL(string: trimmed), url.isFileURL {
    let path = url.path
    return path.isEmpty ? nil : path
  }
  // AppKit occasionally supplies unescaped file:/Path strings.
  let withoutScheme = String(trimmed.dropFirst("file:".count))
  let normalized = withoutScheme.hasPrefix("//") ? String(withoutScheme.dropFirst(2)) : withoutScheme
  guard normalized.hasPrefix("/") else { return nil }
  return normalized.removingPercentEncoding ?? normalized
}

func isTerminalTextArea(
  role: String, description: String, hasScrollAreaAncestor: Bool,
  hasSplitGroupAncestor: Bool, hasVisibleCharRange: Bool, hasInsertionLine: Bool
) -> Bool {
  guard role == "AXTextArea", hasScrollAreaAncestor else { return false }
  if description == "shell" { return true }
  return hasSplitGroupAncestor && (hasVisibleCharRange || hasInsertionLine)
}

func sortPaneIndices(_ boundsList: [CGRect?], rowTolerance: CGFloat = 8) -> [Int] {
  boundsList.indices.sorted { lhs, rhs in
    switch (boundsList[lhs], boundsList[rhs]) {
    case (let a?, let b?):
      if abs(a.minY - b.minY) > rowTolerance { return a.minY < b.minY }
      if abs(a.minX - b.minX) > 1 { return a.minX < b.minX }
      return lhs < rhs
    case (_?, nil): return true
    case (nil, _?): return false
    case (nil, nil): return lhs < rhs
    }
  }
}

func splitTerminalLines(_ raw: String) -> [String] {
  guard !raw.isEmpty else { return [] }
  // iTerm2 fills the second cell of a wide character, such as an emoji, with NUL.
  let normalized = raw.replacingOccurrences(of: "\0", with: "")
    .replacingOccurrences(of: "\r\n", with: "\n")
    .replacingOccurrences(of: "\r", with: "\n")
  var lines = normalized.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
  if lines.count > 1, lines.last == "" { lines.removeLast() }
  return lines
}

enum ReadSliceMode: Equatable {
  case tail(Int)
  case range(from: Int?, to: Int?)
  case visible
}

struct LineSliceResult {
  let mode: String
  let totalLines: Int
  let startLine: Int
  let endLine: Int
  let lines: [String]
  let hasOlderInBuffer: Bool
  let hasNewerInBuffer: Bool
}

func lineNumberForUTF16Offset(_ text: String, offset: Int) -> Int {
  guard !text.isEmpty else { return 1 }
  let utf16 = text.utf16
  let clamped = max(0, min(offset, utf16.count))
  let targetIndex = utf16.index(utf16.startIndex, offsetBy: clamped)
  var line = 1
  var idx = utf16.startIndex
  while idx < targetIndex {
    if utf16[idx] == 10 { line += 1 }
    idx = utf16.index(after: idx)
  }
  return line
}

func sliceTerminalLines(
  rawText: String, visibleRange: CFRange?, mode: ReadSliceMode,
  visibleLines: ClosedRange<Int>? = nil
) throws -> LineSliceResult {
  let all = splitTerminalLines(rawText)
  let total = all.count
  if total == 0 {
    let label: String
    switch mode {
    case .tail: label = "tail"
    case .range: label = "range"
    case .visible: label = "visible"
    }
    return LineSliceResult(
      mode: label, totalLines: 0, startLine: 0, endLine: 0, lines: [],
      hasOlderInBuffer: false, hasNewerInBuffer: false)
  }
  switch mode {
  case .tail(let count):
    try require((1...5000).contains(count), "--tail must be an integer from 1 to 5000")
    let start = max(1, total - count + 1)
    let end = total
    return LineSliceResult(
      mode: "tail", totalLines: total, startLine: start, endLine: end,
      lines: Array(all[(start - 1)..<end]),
      hasOlderInBuffer: start > 1, hasNewerInBuffer: false)
  case .range(let from, let to):
    let start = from ?? 1
    let end = min(total, to ?? min(total, start + 499))
    try require(start >= 1, "--from-line must be at least 1")
    if let to { try require(to >= start, "--to-line must be greater than or equal to --from-line") }
    if start > total {
      return LineSliceResult(
        mode: "range", totalLines: total, startLine: start, endLine: start - 1, lines: [],
        hasOlderInBuffer: true, hasNewerInBuffer: false)
    }
    let clampedEnd = max(start, min(total, end))
    let boundedEnd = min(clampedEnd, start + 4999)
    return LineSliceResult(
      mode: "range", totalLines: total, startLine: start, endLine: boundedEnd,
      lines: Array(all[(start - 1)..<boundedEnd]),
      hasOlderInBuffer: start > 1, hasNewerInBuffer: boundedEnd < total)
  case .visible:
    if let visibleLines {
      let start = min(visibleLines.lowerBound, total)
      let end = min(visibleLines.upperBound, total, start + 4999)
      return LineSliceResult(
        mode: "visible", totalLines: total, startLine: start, endLine: end,
        lines: Array(all[(start - 1)..<end]),
        hasOlderInBuffer: start > 1, hasNewerInBuffer: end < total)
    }
    guard let visibleRange, visibleRange.location >= 0, visibleRange.length >= 0 else {
      let start = max(1, total - 79)
      return LineSliceResult(
        mode: "visible", totalLines: total, startLine: start, endLine: total,
        lines: Array(all[(start - 1)..<total]),
        hasOlderInBuffer: start > 1, hasNewerInBuffer: false)
    }
    let normalized = rawText.replacingOccurrences(of: "\r\n", with: "\n")
      .replacingOccurrences(of: "\r", with: "\n")
    let start = max(1, min(total, lineNumberForUTF16Offset(normalized, offset: visibleRange.location)))
    let endOffset = max(visibleRange.location, visibleRange.location + max(0, visibleRange.length - 1))
    let end = max(start, min(total, lineNumberForUTF16Offset(normalized, offset: endOffset)))
    let boundedEnd = min(end, start + 4999)
    return LineSliceResult(
      mode: "visible", totalLines: total, startLine: start, endLine: boundedEnd,
      lines: Array(all[(start - 1)..<boundedEnd]),
      hasOlderInBuffer: start > 1, hasNewerInBuffer: boundedEnd < total)
  }
}

struct TerminalSearchMatch {
  let lineNumber: Int
  let text: String
  let before: [[String: Any]]
  let after: [[String: Any]]
  var receipt: [String: Any] {
    [
      "line": lineNumber, "text": text, "before": before, "after": after,
    ]
  }
}

struct TerminalSearchResult {
  let totalMatches: Int
  let matches: [TerminalSearchMatch]
  let truncated: Bool
}

func searchTerminalLines(
  _ lines: [String], query: String, ignoreCase: Bool, context: Int, limit: Int
) -> TerminalSearchResult {
  guard !query.isEmpty else {
    return TerminalSearchResult(totalMatches: 0, matches: [], truncated: false)
  }
  let options: String.CompareOptions = ignoreCase ? [.caseInsensitive] : []
  var total = 0
  var matches: [TerminalSearchMatch] = []
  for (idx, line) in lines.enumerated() {
    guard line.range(of: query, options: options) != nil else { continue }
    total += 1
    guard matches.count < limit else { continue }
    let startCtx = max(0, idx - context)
    let endCtx = min(lines.count - 1, idx + context)
    let before: [[String: Any]] =
      startCtx < idx
      ? (startCtx..<idx).map { ["line": $0 + 1, "text": lines[$0]] } : []
    let after: [[String: Any]] =
      idx < endCtx
      ? ((idx + 1)...endCtx).map { ["line": $0 + 1, "text": lines[$0]] } : []
    matches.append(
      TerminalSearchMatch(lineNumber: idx + 1, text: line, before: before, after: after))
  }
  return TerminalSearchResult(totalMatches: total, matches: matches, truncated: total > matches.count)
}

struct WindowTargetDescriptor {
  let index: Int
  let cgWindowId: Int?
  let ref: String
  let title: String
  let main: Bool
}

struct TabTargetDescriptor {
  let index: Int
  let ref: String
  let title: String
  let active: Bool
}

struct PaneTargetDescriptor {
  let index: Int
  let ref: String
  let focused: Bool?
}

// iTerm2 reports AXFocused == true on every split pane of a tab, so that attribute
// cannot tell panes apart. The application's AXFocusedUIElement names the one pane
// that receives keystrokes, but only for iTerm2's key window.
//
// focusedIndex: which pane is the application's focused element, if any.
// focusObservable: the window is iTerm2's key window and it exposes a focused element.
// reported: each pane's own AXFocused, trusted only when it singles out one pane.
// Returns nil for panes whose focus cannot be established.
func resolvePaneFocus(focusedIndex: Int?, focusObservable: Bool, reported: [Bool]) -> [Bool?] {
  if focusObservable { return reported.indices.map { $0 == focusedIndex } }
  if reported.filter({ $0 }).count == 1 { return reported.map { $0 } }
  return reported.map { _ in nil }
}

func resolveWindowTarget(_ windows: [WindowTargetDescriptor], ref: String) throws -> Int {
  try require(!windows.isEmpty, "No iTerm2 windows are exposed")
  if ref.hasPrefix("w:") {
    let raw = String(ref.dropFirst(2))
    guard let wantedId = Int(raw), wantedId > 0, String(wantedId) == raw else {
      throw Failure(description: "Invalid window reference \(ref); use w:<windowId>, w<index> or an exact window title")
    }
    let hits = windows.indices.filter { windows[$0].cgWindowId == wantedId }
    try require(!hits.isEmpty, "Window \(ref) was not found among open iTerm2 windows")
    try require(hits.count == 1, "Window \(ref) matched multiple iTerm2 windows")
    return hits[0]
  }
  if ref.hasPrefix("w"), ref.count > 1 {
    let raw = String(ref.dropFirst())
    if let ordinal = Int(raw), ordinal >= 1, String(ordinal) == raw {
      try require(
        ordinal <= windows.count,
        "Window \(ref) is out of range; \(windows.count) window(s) exposed")
      return ordinal - 1
    }
  }
  let exact = windows.indices.filter { windows[$0].title == ref }
  if exact.count == 1 { return exact[0] }
  if exact.count > 1 {
    throw Failure(
      description:
        "Window title \(ref) matched \(exact.count) iTerm2 windows; use a unique w:<id> or w<index> reference from windows")
  }
  throw Failure(
    description:
      "Window \(ref) was not found; run windows to list available window references")
}

func resolveTabTarget(_ tabs: [TabTargetDescriptor], ref: String) throws -> Int {
  try require(!tabs.isEmpty, "No iTerm2 tabs are exposed in this window")
  if ref.hasPrefix("t"), ref.count > 1 {
    let raw = String(ref.dropFirst())
    if let ordinal = Int(raw), ordinal >= 1, String(ordinal) == raw {
      try require(
        ordinal <= tabs.count,
        "Tab \(ref) is out of range; \(tabs.count) tab(s) exposed")
      return ordinal - 1
    }
  }
  let exact = tabs.indices.filter { tabs[$0].title == ref }
  if exact.count == 1 { return exact[0] }
  if exact.count > 1 {
    throw Failure(
      description:
        "Tab title \(ref) matched \(exact.count) tabs; use a unique t<index> reference from tabs")
  }
  throw Failure(
    description: "Tab \(ref) was not found; run tabs to list available tab references")
}

struct TabNotChosen: GuidedError {
  let description: String
  let next: String
}

struct TabCandidate {
  let window: Int
  let windowRef: String
  let tab: TabTargetDescriptor
}

func isTabOrdinal(_ ref: String) -> Bool {
  guard ref.hasPrefix("t"), let ordinal = Int(ref.dropFirst()), ordinal >= 1 else { return false }
  return "t\(ordinal)" == ref
}

func tabTitleMatches(_ title: String, _ text: String) -> Bool {
  title.range(of: text, options: [.caseInsensitive, .diacriticInsensitive]) != nil
}

// Finds one tab by title across windows: an exact title wins, otherwise a unique partial
// match. Never guesses between several.
func resolveTabTitle(_ candidates: [TabCandidate], text: String) throws -> Int {
  let exact = candidates.indices.filter { candidates[$0].tab.title == text }
  let hits =
    exact.isEmpty
    ? candidates.indices.filter { tabTitleMatches(candidates[$0].tab.title, text) } : exact
  if hits.count == 1 { return hits[0] }
  if hits.isEmpty {
    throw TabNotChosen(
      description: "No open tab title contains \(text)",
      next: "Run tabs to list every open tab, then rerun with one of their references.")
  }
  let listed = hits.prefix(8).map {
    "\(candidates[$0].windowRef)/\(candidates[$0].tab.ref) \(candidates[$0].tab.title)"
  }.joined(separator: "; ")
  let more = hits.count > 8 ? "; and \(hits.count - 8) more" : ""
  throw TabNotChosen(
    description: "\(hits.count) tabs match \(text): \(listed)\(more)",
    next: "Choose one and rerun switch-tab tN --window=REF, or give more of its title.")
}

// iTerm2 reports the whole buffer as AXVisibleCharacterRange, so the viewport comes from
// where the first buffer row sits relative to the scroll area. Every row is one line.
func visibleLineRange(totalLines: Int, firstRow: CGRect, viewport: CGRect) -> ClosedRange<Int>? {
  guard totalLines > 0, firstRow.height >= 1, viewport.height > 0,
    [firstRow.minY, firstRow.height, viewport.minY, viewport.maxY].allSatisfy(\.isFinite)
  else { return nil }
  // Rows cut off at an edge count as visible when at least their middle is on screen.
  let top = Int(((viewport.minY - firstRow.minY) / firstRow.height + 0.5).rounded(.up))
  let bottom = Int(((viewport.maxY - firstRow.minY) / firstRow.height + 0.5).rounded(.down))
  let start = min(max(1, top), totalLines)
  return start...max(start, min(bottom, totalLines))
}

// Scroll bars hide themselves when idle, so a hidden bar does not mean no scrollback.
func hasScrollback(barEnabled: Bool?, barHidden: Bool?) -> Bool {
  barEnabled ?? (barHidden != true)
}

func scrolledPosition(from position: Double, pages: Double, document: CGFloat, viewport: CGFloat)
  -> Double
{
  let travel = Double(document - viewport)
  guard travel > 0 else { return position }
  return min(1, max(0, position + pages * Double(viewport) / travel))
}

func resolvePaneTarget(_ panes: [PaneTargetDescriptor], ref: String) throws -> Int {
  try require(!panes.isEmpty, "No terminal split panes are exposed in this tab")
  guard ref.hasPrefix("p"), ref.count > 1,
    let ordinal = Int(String(ref.dropFirst())), ordinal >= 1,
    String(ordinal) == String(ref.dropFirst())
  else {
    throw Failure(description: "Invalid pane reference \(ref); use p1..p\(panes.count)")
  }
  try require(
    ordinal <= panes.count,
    "Pane \(ref) is out of range; \(panes.count) pane(s) exposed in the active tab")
  return ordinal - 1
}

// MARK: - Live iTerm2 discovery

func uiElement(_ value: CFTypeRef?) -> AXUIElement? {
  value.flatMap { CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil }
}

// One round trip for the two facts that decide where a keystroke goes.
func liveInputFocus(_ app: AXUIElement) -> (window: AXUIElement?, element: AXUIElement?) {
  let values = liveAttrs(app, [kAXFocusedWindowAttribute, kAXFocusedUIElementAttribute])
  return (uiElement(values[0]), uiElement(values[1]))
}

func holdsInputFocus(_ window: ITermWindow, _ textArea: AXUIElement) -> Bool {
  let focus = liveInputFocus(window.app)
  guard let keyWindow = focus.window, let element = focus.element else { return false }
  return CFEqual(keyWindow, window.element) && CFEqual(element, textArea)
}

struct ITermWindow {
  let app: AXUIElement
  let element: AXUIElement
  let index: Int
  let cgWindowId: Int?
  let ref: String
  let title: String
  let subrole: String
  let main: Bool
  let focused: Bool
  let minimized: Bool
  let fullscreen: Bool
  let modal: Bool
  let bounds: CGRect?

  var descriptor: WindowTargetDescriptor {
    WindowTargetDescriptor(index: index, cgWindowId: cgWindowId, ref: ref, title: title, main: main)
  }

  func summary(tabCount: Int, paneCount: Int) -> [String: Any] {
    [
      "index": index,
      "ref": ref,
      "windowId": cgWindowId as Any? ?? NSNull(),
      "title": title,
      "subrole": subrole,
      "main": main,
      "focused": focused,
      "minimized": minimized,
      "fullscreen": fullscreen,
      "modal": modal,
      "tabCount": tabCount,
      "paneCount": paneCount,
      "bounds": boundsDict(bounds),
    ]
  }
}

struct ITermTab {
  let element: AXUIElement?
  let index: Int
  let ref: String
  let title: String
  let active: Bool
  let implicit: Bool
  let hasCloseButton: Bool
  let canPress: Bool

  var descriptor: TabTargetDescriptor {
    TabTargetDescriptor(index: index, ref: ref, title: title, active: active)
  }

  var receipt: [String: Any] {
    [
      "index": index,
      "ref": ref,
      "title": title,
      "active": active,
      "implicit": implicit,
      "hasCloseButton": hasCloseButton,
      "canPress": canPress,
    ]
  }
}

struct ITermPane {
  let textArea: AXUIElement
  let scrollArea: AXUIElement?
  let scrollBar: AXUIElement?
  let index: Int
  let ref: String
  let description: String
  let cwd: String?
  // nil when iTerm2 does not expose which pane has focus, such as a split tab in a
  // window that is not key.
  let focused: Bool?
  let bounds: CGRect?
  let characterCount: Int
  let cursorLine: Int?
  let visibleRange: CFRange?
  let selectedRange: CFRange?
  let selectedTextLength: Int
  let scrollPosition: Double?
  let scrollBarHidden: Bool?
  let scrollBarSettable: Bool
  let scrollBarEnabled: Bool?
  let scrollAreaActions: [String]

  var scrollable: Bool {
    scrollBar != nil && hasScrollback(barEnabled: scrollBarEnabled, barHidden: scrollBarHidden)
  }

  func visibleLines(totalLines: Int) -> ClosedRange<Int>? {
    guard let scrollArea, let viewport = try? geometry(scrollArea) else { return nil }
    var firstCharacter = CFRange(location: 0, length: 1)
    var row = CGRect.zero
    guard let parameter = AXValueCreate(.cfRange, &firstCharacter),
      let raw = liveParamAttr(
        textArea, kAXBoundsForRangeParameterizedAttribute as String, parameter),
      CFGetTypeID(raw) == AXValueGetTypeID(), AXValueGetValue(raw as! AXValue, .cgRect, &row)
    else { return nil }
    return visibleLineRange(totalLines: totalLines, firstRow: row, viewport: viewport)
  }

  var descriptor: PaneTargetDescriptor {
    PaneTargetDescriptor(index: index, ref: ref, focused: focused)
  }

  func receipt(lineCount: Int? = nil) -> [String: Any] {
    var result: [String: Any] = [
      "index": index,
      "ref": ref,
      "description": description,
      "cwd": cwd as Any? ?? NSNull(),
      "focused": focused as Any? ?? NSNull(),
      "bounds": boundsDict(bounds),
      "characterCount": characterCount,
      "cursorLine": cursorLine as Any? ?? NSNull(),
      "selectedTextLength": selectedTextLength,
      "scrollPosition": scrollPosition as Any? ?? NSNull(),
      "scrollBarHidden": scrollBarHidden as Any? ?? NSNull(),
      "scrollBarSettable": scrollBarSettable,
      "scrollable": scrollable,
      "scrollActions": scrollAreaActions,
    ]
    if let lineCount { result["lineCount"] = lineCount }
    if let visibleRange {
      result["visibleCharacterRange"] = [
        "location": visibleRange.location, "length": visibleRange.length,
      ]
    } else {
      result["visibleCharacterRange"] = NSNull()
    }
    if let selectedRange {
      result["selectedTextRange"] = [
        "location": selectedRange.location, "length": selectedRange.length,
      ]
    } else {
      result["selectedTextRange"] = NSNull()
    }
    return result
  }
}

func discoverWindows(_ app: AXUIElement, pid: pid_t) -> [ITermWindow] {
  let rawWindows = liveAttr(app, kAXWindowsAttribute) as? [AXUIElement] ?? []
  let mainWindow = liveAttr(app, kAXMainWindowAttribute).flatMap {
    CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil
  }
  let focusedWindow = liveAttr(app, kAXFocusedWindowAttribute).flatMap {
    CFGetTypeID($0) == AXUIElementGetTypeID() ? ($0 as! AXUIElement) : nil
  }
  let seen = AXIdentitySet()
  var ordered: [AXUIElement] = []
  for window in rawWindows where seen.insert(window) { ordered.append(window) }
  var result: [ITermWindow] = []
  var usedIds = Set<Int>()
  for (offset, window) in ordered.enumerated() {
    let values = liveAttrs(
      window,
      [
        kAXTitleAttribute, kAXSubroleAttribute, kAXMainAttribute, kAXFocusedAttribute,
        kAXMinimizedAttribute, "AXFullScreen", kAXModalAttribute,
      ])
    let title = values[0] as? String ?? ""
    let subrole = values[1] as? String ?? ""
    let isMain = (values[2] as? Bool) ?? (mainWindow.map { CFEqual($0, window) } ?? false)
    // iTerm2 windows report AXFocused == false even while key, so ask the application first.
    let isFocused = focusedWindow.map { CFEqual($0, window) } ?? (values[3] as? Bool) ?? false
    let minimized = (values[4] as? Bool) ?? false
    let fullscreen = (values[5] as? Bool) ?? false
    let modal = (values[6] as? Bool) ?? false
    let bounds = try? geometry(window)
    var cgId: Int?
    if let bounds {
      let matches = matchingCGWindowIds(bounds, pid: pid)
      if matches.count == 1 && !usedIds.contains(matches[0]) {
        cgId = matches[0]
        usedIds.insert(matches[0])
      }
    }
    let index = offset + 1
    let ref = cgId.map { "w:\($0)" } ?? "w\(index)"
    result.append(
      ITermWindow(
        app: app, element: window, index: index, cgWindowId: cgId, ref: ref, title: title, subrole: subrole,
        main: isMain, focused: isFocused, minimized: minimized, fullscreen: fullscreen,
        modal: modal, bounds: bounds))
  }
  return result
}

func discoverTabs(_ window: ITermWindow) throws -> [ITermTab] {
  let nodes = try tree(window.element, maxNodes: 600, maxDepth: 12, budget: 4)
  if let tabGroupNode = nodes.first(where: { role($0.element) == "AXTabGroup" }) {
    let rawTabs =
      (liveAttr(tabGroupNode.element, kAXTabsAttribute) as? [AXUIElement])
      ?? ((liveAttr(tabGroupNode.element, kAXChildrenAttribute) as? [AXUIElement] ?? []).filter {
        role($0) == "AXRadioButton"
      })
    var tabs: [ITermTab] = []
    for (offset, tab) in rawTabs.enumerated() {
      let values = liveAttrs(
        tab,
        [
          kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXSelectedAttribute,
          kAXChildrenAttribute,
        ])
      let title =
        [values[0] as? String ?? "", values[1] as? String ?? ""].first { !$0.isEmpty } ?? ""
      let valueNum = (values[2] as? NSNumber)?.intValue
      let selected = (values[3] as? Bool) ?? false
      let active = valueNum == 1 || selected
      let children = values[4] as? [AXUIElement] ?? []
      let hasClose = children.contains {
        role($0) == "AXButton"
          && (label($0).localizedCaseInsensitiveContains("close"))
      }
      let canPress = actions(tab).contains(kAXPressAction)
      let index = offset + 1
      tabs.append(
        ITermTab(
          element: tab, index: index, ref: "t\(index)", title: title, active: active,
          implicit: false, hasCloseButton: hasClose, canPress: canPress))
    }
    if !tabs.isEmpty { return tabs }
  }
  // Single-tab windows with hidden tab bars expose no AXTabGroup.
  return [
    ITermTab(
      element: nil, index: 1, ref: "t1", title: window.title, active: true, implicit: true,
      hasCloseButton: false, canPress: false)
  ]
}

func discoverPanes(_ window: ITermWindow) throws -> [ITermPane] {
  let nodes = try tree(window.element, maxNodes: 2000, maxDepth: 25, budget: 5)
  struct RawPane {
    let textArea: AXUIElement
    let scrollArea: AXUIElement?
    let scrollBar: AXUIElement?
    let description: String
    let cwd: String?
    let focused: Bool
    let bounds: CGRect?
    let characterCount: Int
    let cursorLine: Int?
    let visibleRange: CFRange?
    let selectedRange: CFRange?
    let selectedTextLength: Int
    let scrollPosition: Double?
    let scrollBarHidden: Bool?
    let scrollBarSettable: Bool
    let scrollBarEnabled: Bool?
    let scrollAreaActions: [String]
  }
  var candidates: [RawPane] = []
  for (index, node) in nodes.enumerated() {
    guard role(node.element) == "AXTextArea" else { continue }
    var scrollArea: AXUIElement?
    var hasSplitGroup = false
    var cursor = node.parent
    while cursor >= 0 {
      let ancestorRole = role(nodes[cursor].element)
      if scrollArea == nil && ancestorRole == "AXScrollArea" {
        scrollArea = nodes[cursor].element
      }
      if ancestorRole == "AXSplitGroup" { hasSplitGroup = true }
      cursor = nodes[cursor].parent
    }
    let values = liveAttrs(
      node.element,
      [
        kAXDescriptionAttribute, kAXDocumentAttribute, kAXFocusedAttribute,
        kAXNumberOfCharactersAttribute, kAXInsertionPointLineNumberAttribute,
        kAXVisibleCharacterRangeAttribute, kAXSelectedTextRangeAttribute,
        kAXSelectedTextAttribute,
      ])
    let desc = values[0] as? String ?? ""
    let visibleRange = cfRangeValue(values[5])
    // AXInsertionPointLineNumber counts from 0; every line number we print counts from 1.
    let cursorLine = (values[4] as? NSNumber).map { $0.intValue + 1 }
    guard
      isTerminalTextArea(
        role: "AXTextArea", description: desc, hasScrollAreaAncestor: scrollArea != nil,
        hasSplitGroupAncestor: hasSplitGroup, hasVisibleCharRange: visibleRange != nil,
        hasInsertionLine: cursorLine != nil)
    else { continue }
    let docRaw = (values[1] as? URL)?.absoluteString ?? (values[1] as? String)
    let cwd = parseFileDocumentURL(docRaw)
    let focused = (values[2] as? Bool) ?? false
    let charCount = (values[3] as? NSNumber)?.intValue ?? 0
    let selectedRange = cfRangeValue(values[6])
    let selectedText = values[7] as? String ?? ""
    let bounds = try? geometry(node.element)
    var scrollBar: AXUIElement?
    var scrollPosition: Double?
    var scrollBarHidden: Bool?
    var scrollBarSettable = false
    var scrollBarEnabled: Bool?
    var scrollAreaActions: [String] = []
    if let scrollArea {
      scrollAreaActions = actions(scrollArea)
      if let rawBar = liveAttr(scrollArea, kAXVerticalScrollBarAttribute),
        CFGetTypeID(rawBar) == AXUIElementGetTypeID()
      {
        let bar = rawBar as! AXUIElement
        scrollBar = bar
        let barValues = liveAttrs(bar, [kAXValueAttribute, "AXHidden", kAXEnabledAttribute])
        scrollPosition = (barValues[0] as? NSNumber)?.doubleValue
        scrollBarHidden = barValues[1] as? Bool
        scrollBarEnabled = barValues[2] as? Bool
        scrollBarSettable = isSettable(bar, kAXValueAttribute)
      }
    }
    candidates.append(
      RawPane(
        textArea: node.element, scrollArea: scrollArea, scrollBar: scrollBar,
        description: desc, cwd: cwd, focused: focused, bounds: bounds,
        characterCount: charCount, cursorLine: cursorLine, visibleRange: visibleRange,
        selectedRange: selectedRange, selectedTextLength: selectedText.count,
        scrollPosition: scrollPosition, scrollBarHidden: scrollBarHidden,
        scrollBarSettable: scrollBarSettable, scrollBarEnabled: scrollBarEnabled,
        scrollAreaActions: scrollAreaActions))
    _ = index
  }
  let inputFocus = liveInputFocus(window.app)
  let focus = resolvePaneFocus(
    focusedIndex: inputFocus.element.flatMap { element in
      candidates.firstIndex { CFEqual($0.textArea, element) }
    },
    focusObservable: inputFocus.element != nil
      && inputFocus.window.map { CFEqual($0, window.element) } == true,
    reported: candidates.map(\.focused))
  let order = sortPaneIndices(candidates.map(\.bounds))
  return order.enumerated().map { sortedIndex, originalIndex in
    let item = candidates[originalIndex]
    let ordinal = sortedIndex + 1
    return ITermPane(
      textArea: item.textArea, scrollArea: item.scrollArea, scrollBar: item.scrollBar,
      index: ordinal, ref: "p\(ordinal)", description: item.description, cwd: item.cwd,
      focused: focus[originalIndex], bounds: item.bounds, characterCount: item.characterCount,
      cursorLine: item.cursorLine, visibleRange: item.visibleRange,
      selectedRange: item.selectedRange, selectedTextLength: item.selectedTextLength,
      scrollPosition: item.scrollPosition, scrollBarHidden: item.scrollBarHidden,
      scrollBarSettable: item.scrollBarSettable, scrollBarEnabled: item.scrollBarEnabled,
      scrollAreaActions: item.scrollAreaActions)
  }
}

func modalBlockingWindow(_ window: AXUIElement) -> String? {
  if (liveAttr(window, kAXModalAttribute) as? Bool) == true {
    return "iTerm2 window is modal"
  }
  if let children = liveAttr(window, kAXChildrenAttribute) as? [AXUIElement] {
    for child in children {
      let r = role(child)
      if r == "AXSheet" || r == "AXDialog" {
        let title = label(child)
        return title.isEmpty
          ? "An open \(r) blocks this iTerm2 window"
          : "An open \(r) (\(title)) blocks this iTerm2 window"
      }
    }
  }
  return nil
}

func requireNoModal(_ window: AXUIElement) throws {
  if let reason = modalBlockingWindow(window) {
    throw Failure(description: "\(reason); dismiss it before retrying")
  }
}
