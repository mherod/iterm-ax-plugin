import AppKit
import ApplicationServices
import Darwin

struct UIOptions {
  let filter: String
  let limit: Int
  let depth: Int
  init(_ arguments: [String]) throws {
    var filter = ""
    var limit = 80
    var depth = 20
    var seen = Set<String>()
    try require(arguments.contains("--ui"), "UI options require inspect --ui")
    for argument in arguments {
      guard let first = argument.split(separator: "=", maxSplits: 1).first else {
        throw Failure(description: "UI options cannot be empty")
      }
      let key = String(first)
      try require(seen.insert(key).inserted, "Specify \(key) only once")
      switch key {
      case "--ui": try require(argument == key, "--ui does not accept a value")
      case "--filter":
        try require(argument.hasPrefix("--filter="), "Use --filter=TEXT")
        filter = String(argument.dropFirst(9))
        try require(
          filter.unicodeScalars.count <= 200
            && !filter.unicodeScalars.contains {
              $0.value < 32 || (127...159).contains($0.value)
            }, "UI filter must contain at most 200 characters and no control characters")
      case "--limit", "--depth":
        let prefix = key + "="
        try require(argument.hasPrefix(prefix), "Use \(prefix)INTEGER")
        let raw = String(argument.dropFirst(prefix.count))
        try require(
          raw.range(of: #"^(?:0|[1-9][0-9]*)$"#, options: .regularExpression) != nil,
          "UI bounds require canonical nonnegative integers")
        guard let value = Int(raw) else { throw Failure(description: "UI bound is too large") }
        if key == "--limit" {
          try require((1...500).contains(value), "UI limit must be from 1 to 500")
          limit = value
        } else {
          try require((0...40).contains(value), "UI depth must be from 0 to 40")
          depth = value
        }
      default: throw Failure(description: "Unsupported inspect UI option: \(key)")
      }
    }
    self.filter = filter
    self.limit = limit
    self.depth = depth
  }
}

func uiRedaction(_ role: String, _ subrole: String) -> String? {
  if role == "AXSecureTextField" || subrole == "AXSecureTextField" { return "secure-content" }
  return nil
}

func uiObservedRedaction(_ role: String, _ subrole: String, failedReads: Int) -> String? {
  if role.isEmpty || failedReads > 0 { return "unreadable-content" }
  return uiRedaction(role, subrole)
}

func uiSafeChildren<T>(_ redaction: String?, read: () -> [T]) -> [T] {
  guard redaction == nil else { return [] }
  return read()
}

// Keep inspect --ui free of raw terminal buffer dumps while preserving full
// structural and capability diagnostics.
func uiContentPolicy(_ role: String) -> String? {
  if role == "AXTextArea" { return "terminal-content" }
  if [
    "AXApplication", "AXWindow", "AXGroup", "AXScrollArea", "AXSplitGroup", "AXTabGroup",
    "AXToolbar",
  ].contains(role) {
    return "aggregate-content"
  }
  return nil
}

func uiSafeLabel(_ redaction: String?, _ policy: String?, read: (String) -> String) -> String? {
  guard redaction == nil else { return nil }
  if policy == "aggregate-content" { return nil }
  let names =
    policy == "terminal-content"
    ? [kAXTitleAttribute, kAXDescriptionAttribute]
    : [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute]
  for attribute in names {
    let value = read(attribute)
    if !value.isEmpty { return value }
  }
  return ""
}

func uiSafeValue(_ redaction: String?, _ policy: String?, read: () -> String?) -> String? {
  guard redaction == nil, policy == nil else { return nil }
  return read()
}

func uiMatches(_ fields: [String], _ filter: String) -> Bool {
  filter.isEmpty || fields.contains { $0.range(of: filter, options: [.caseInsensitive]) != nil }
}

func uiSelection(_ parents: [Int?], _ matches: [Bool], _ limit: Int, priorities: [Int]? = nil) -> (
  indices: [Int], limited: Bool
) {
  var selected = Set<Int>()
  var limited = false
  let order =
    priorities == nil
    ? Array(matches.indices)
    : matches.indices.sorted {
      priorities![$0] == priorities![$1] ? $0 < $1 : priorities![$0] < priorities![$1]
    }
  for index in order where matches[index] {
    var additions = Set<Int>()
    var current: Int? = index
    while let value = current, !selected.contains(value) {
      additions.insert(value)
      current = parents[value]
    }
    if selected.count + additions.count > limit {
      if priorities == nil { return (selected.sorted(), true) }
      limited = true
      continue
    }
    selected.formUnion(additions)
  }
  return (selected.sorted(), limited)
}

func uiReadFailure(_ result: AXError, required: Bool = false) -> Bool {
  if result == .success { return false }
  if required { return true }
  return result != .attributeUnsupported && result != .actionUnsupported && result != .noValue
}

final class UIReader {
  let deadline: Date
  let maxCalls = 12000
  var calls = 0
  var failedReads = 0
  var errorCodes: [Int32: Int] = [:]
  var reasons: [String] = []

  init(_ deadline: Date) { self.deadline = deadline }

  func note(_ reason: String) { if !reasons.contains(reason) { reasons.append(reason) } }

  func failed(_ result: AXError) {
    failedReads += 1
    note("ax-read-error")
    if errorCodes[result.rawValue] != nil || errorCodes.count < 16 {
      errorCodes[result.rawValue, default: 0] += 1
    }
  }

  var axErrors: [[String: Any]] {
    errorCodes.keys.sorted().map { code in
      [
        "code": code, "name": AXError(rawValue: code).map(axErrorName) ?? "unknown",
        "count": errorCodes[code]!,
      ]
    }
  }

  var available: Bool {
    if Date() >= deadline {
      note("deadline")
      return false
    }
    if calls >= maxCalls {
      note("operation-limit")
      return false
    }
    return true
  }

  func permit(_ element: AXUIElement) -> Bool {
    guard available else { return false }
    calls += 1
    let configured = AXUIElementSetMessagingTimeout(
      element, Float(min(0.15, max(0.001, deadline.timeIntervalSinceNow))))
    guard configured == .success else {
      failed(configured)
      return false
    }
    return true
  }

  func value(_ element: AXUIElement, _ attribute: String, required: Bool = false) -> CFTypeRef? {
    guard permit(element) else { return nil }
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    if uiReadFailure(result, required: required) { failed(result) }
    guard result == .success else { return nil }
    return value
  }

  func string(_ element: AXUIElement, _ attribute: String) -> String {
    value(element, attribute) as? String ?? ""
  }

  func names(_ element: AXUIElement, actions: Bool) -> [String]? {
    guard permit(element) else { return nil }
    var names: CFArray?
    let result =
      actions
      ? AXUIElementCopyActionNames(element, &names) : AXUIElementCopyAttributeNames(element, &names)
    if uiReadFailure(result) { failed(result) }
    guard result == .success else { return nil }
    return names as? [String] ?? []
  }

  func settable(_ element: AXUIElement, _ attribute: String) -> Bool? {
    guard permit(element) else { return nil }
    var settable = DarwinBoolean(false)
    let result = AXUIElementIsAttributeSettable(element, attribute as CFString, &settable)
    if uiReadFailure(result) { failed(result) }
    guard result == .success else { return nil }
    return settable.boolValue
  }

  func bounds(_ element: AXUIElement) -> Any {
    guard let position = value(element, kAXPositionAttribute),
      let size = value(element, kAXSizeAttribute),
      CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
    else { return NSNull() }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &point),
      AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
      [point.x, point.y, dimensions.width, dimensions.height].allSatisfy({ $0.isFinite })
    else { return NSNull() }
    return ["x": point.x, "y": point.y, "width": dimensions.width, "height": dimensions.height]
  }
}

func uiBounded(_ value: String, _ field: String, _ truncated: inout [String], limit: Int = 1000)
  -> String
{
  if value.unicodeScalars.count <= limit { return value }
  truncated.append(field)
  return String(String.UnicodeScalarView(value.unicodeScalars.prefix(limit)))
}

func uiDiagnosticPriority(_ role: String, _ focused: Bool) -> Int? {
  if focused || ["AXDialog", "AXSheet", "AXMenu", "AXWindow"].contains(role) { return 0 }
  if ["AXTabGroup", "AXRadioButton", "AXTextArea", "AXSplitGroup"].contains(role) { return 1 }
  if ["AXScrollArea", "AXScrollBar", "AXTextField", "AXComboBox"].contains(role) { return 2 }
  if ["AXButton", "AXPopUpButton", "AXCheckBox"].contains(role) { return 3 }
  return nil
}

func uiRootIdentity(_ root: AXUIElement, _ reader: UIReader, isWindow: Bool) -> [String: Any] {
  var clipped: [String] = []
  let kind = reader.value(root, kAXRoleAttribute, required: true) as? String ?? ""
  var result: [String: Any] = [
    "role": uiBounded(kind, "role", &clipped, limit: 128),
    "title": uiBounded(reader.string(root, kAXTitleAttribute), "title", &clipped),
    "bounds": isWindow ? reader.bounds(root) : NSNull(),
  ]
  if !clipped.isEmpty { result["truncatedFields"] = clipped }
  return result
}

func uiCapture(
  _ app: AXUIElement, _ options: UIOptions, rootWindow: AXUIElement? = nil,
  budget: TimeInterval = 8, diagnostic: Bool = false
) -> [String: Any] {
  let start = Date()
  let deadline = start.addingTimeInterval(budget)
  let reader = UIReader(deadline)
  let root = rootWindow ?? app
  let isWindow = rootWindow != nil
  let before = uiRootIdentity(root, reader, isWindow: isWindow)
  var records: [[String: Any]] = []
  var elements: [AXUIElement] = []
  var parents: [Int?] = []
  var matches: [Bool] = []
  var redactedCount = 0
  var priorities: [Int] = []
  let seen = AXIdentitySet()
  func note(_ reason: String) { reader.note(reason) }

  func visit(_ element: AXUIElement, _ parent: Int?, _ depth: Int) {
    guard reader.available else { return }
    if !seen.insert(element) { return }
    guard records.count < 5000 else {
      note("visited-limit")
      return
    }
    let discriminatorFailures = reader.failedReads
    let rawKind = reader.value(element, kAXRoleAttribute, required: true) as? String ?? ""
    let rawSubrole = reader.string(element, kAXSubroleAttribute)
    let redacted = uiObservedRedaction(
      rawKind, rawSubrole, failedReads: reader.failedReads - discriminatorFailures)
    var clipped: [String] = []
    let kind = uiBounded(rawKind, "role", &clipped, limit: 128)
    let subrole = uiBounded(rawSubrole, "subrole", &clipped, limit: 128)
    let id = uiBounded(reader.string(element, kAXIdentifierAttribute), "id", &clipped)
    let policy = uiContentPolicy(kind)
    let safeLabel = uiSafeLabel(redacted, policy, read: { reader.string(element, $0) })
    let name = safeLabel.map { uiBounded($0, "label", &clipped) } ?? ""
    let priority =
      diagnostic
      ? uiDiagnosticPriority(
        kind, (reader.value(element, kAXFocusedAttribute) as? Bool) == true)
      : nil
    let matched =
      diagnostic
      ? priority != nil : uiMatches([kind, subrole, id, name], options.filter)
    let index = records.count
    var record: [String: Any] = [
      "index": index, "parent": parent as Any? ?? NSNull(), "depth": depth, "matched": matched,
      "role": kind, "subrole": subrole, "id": id,
      "label": safeLabel != nil ? name as Any : NSNull(),
      "value": NSNull(), "actions": NSNull(), "attributeNames": NSNull(),
      "settableAttributeNames": NSNull(), "unknownSettableAttributeNames": NSNull(),
      "enabled": NSNull(), "focused": NSNull(), "selected": NSNull(),
      "bounds": NSNull(), "redacted": redacted as Any? ?? NSNull(),
    ]
    if let policy { record["contentOmitted"] = policy }
    if let redacted {
      record["redacted"] = redacted
      redactedCount += 1
      note("redacted-subtree")
    }
    if !clipped.isEmpty {
      record["truncatedFields"] = Array(Set(clipped)).sorted()
      note("field-limit")
    }
    records.append(record)
    elements.append(element)
    parents.append(parent)
    matches.append(matched)
    priorities.append(priority ?? 4)
    if !diagnostic && uiSelection(parents, matches, options.limit).limited {
      note("result-limit")
      return
    }
    var children = uiSafeChildren(
      redacted,
      read: {
        reader.value(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
      })
    if rawKind == "AXApplication", redacted == nil {
      children = mergeAXChildren(
        children, windows: reader.value(element, kAXWindowsAttribute) as? [AXUIElement] ?? [])
    }
    if depth == options.depth {
      if children.contains(where: { !seen.contains($0) }) { note("depth-limit") }
      return
    }
    for child in children {
      if reader.reasons.contains("result-limit") || !reader.available
        || reader.reasons.contains("visited-limit")
      {
        break
      }
      visit(child, index, depth + 1)
    }
  }

  visit(root, nil, 0)
  let selected = uiSelection(
    parents, matches, options.limit, priorities: diagnostic ? priorities : nil)
  if selected.limited { note("result-limit") }

  for index in selected.indices {
    guard reader.available else { break }
    let element = elements[index]
    var clipped = records[index]["truncatedFields"] as? [String] ?? []
    if records[index]["redacted"] is NSNull && records[index]["contentOmitted"] == nil {
      let scalar = uiSafeValue(
        nil, nil,
        read: {
          let raw = reader.value(element, kAXValueAttribute)
          return (raw as? String) ?? (raw as? NSNumber)?.stringValue
        })
      if let value = scalar { records[index]["value"] = uiBounded(value, "value", &clipped) }
    }
    for (key, attribute) in [
      ("enabled", kAXEnabledAttribute), ("focused", kAXFocusedAttribute),
      ("selected", kAXSelectedAttribute),
    ] {
      records[index][key] = (reader.value(element, attribute) as? Bool) as Any? ?? NSNull()
    }
    records[index]["bounds"] = reader.bounds(element)
    if !clipped.isEmpty {
      records[index]["truncatedFields"] = Array(Set(clipped)).sorted()
      note("field-limit")
    }
    if let names = reader.names(element, actions: true) {
      if names.contains(where: { $0.unicodeScalars.count > 128 }) {
        note("capability-limit")
      } else {
        records[index]["actions"] = Array(names.prefix(128))
      }
      if names.count > 128 { note("capability-limit") }
    }
    if let allNames = reader.names(element, actions: false) {
      let names = Array(allNames.prefix(128))
      if names.contains(where: { $0.unicodeScalars.count > 128 }) {
        note("capability-limit")
        continue
      }
      records[index]["attributeNames"] = names
      if allNames.count > 128 { note("capability-limit") }
      var settable: [String] = []
      var unknown: [String] = []
      for name in names {
        if let enabled = reader.settable(element, name) {
          if enabled { settable.append(name) }
        } else {
          unknown.append(name)
        }
      }
      records[index]["settableAttributeNames"] = settable
      records[index]["unknownSettableAttributeNames"] = unknown
    }
  }

  let after = uiRootIdentity(root, reader, isWindow: isWindow)
  if before["truncatedFields"] != nil || after["truncatedFields"] != nil { note("field-limit") }
  let identityMatched: Any =
    reader.failedReads == 0 && before["truncatedFields"] == nil && after["truncatedFields"] == nil
    ? NSDictionary(dictionary: before).isEqual(to: after) : NSNull()
  let reasons = reader.reasons
  return [
    "captureId": UUID().uuidString,
    "captureStartedAt": ISO8601DateFormatter().string(from: start),
    "observedAt": ISO8601DateFormatter().string(from: Date()),
    "root": [
      "kind": isWindow ? "window" : "application",
      "before": before,
      "after": after,
      "viewIdentityMatched": identityMatched,
    ],
    "nodes": selected.indices.map { records[$0] },
    "coverage": [
      "complete": false,
      "scanComplete": !reasons.contains(where: {
        !["capability-limit", "field-limit"].contains($0)
      }),
      "selectionMode": diagnostic ? "diagnostic-controls" : "substring",
      "visitedCount": records.count,
      "repeatedReferences": seen.repeatedReferences,
      "matchedCount": matches.filter { $0 }.count,
      "returnedCount": selected.indices.count,
      "redactedCount": redactedCount,
      "limit": options.limit,
      "maxDepth": options.depth,
      "filter": options.filter,
      "truncated": !reasons.isEmpty,
      "reasons": reasons,
      "readCalls": reader.calls,
      "maxReadCalls": reader.maxCalls,
      "failedReadCalls": reader.failedReads,
      "axErrors": reader.axErrors,
      "budgetMs": Int(budget * 1000),
    ],
  ]
}

var diagnosticApp: AXUIElement?
var diagnosticExpectedScope: [String: Any] = [:]

func afterErrorObservation() -> [String: Any]? {
  guard !interrupted, let app = diagnosticApp, AXIsProcessTrusted(),
    let options = try? UIOptions(["--ui", "--limit=60", "--depth=20"])
  else { return nil }
  return [
    "phase": "after-error",
    "readOnly": true,
    "expectedScope": diagnosticExpectedScope,
    "ui": uiCapture(app, options, budget: 2, diagnostic: true),
  ]
}

func uiInspection(
  _ app: AXUIElement, _ pid: pid_t, _ options: UIOptions, rootWindow: AXUIElement? = nil
) throws -> [String: Any] {
  let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  let cursor = CGEvent(source: nil)?.location ?? .zero
  let capture = uiCapture(app, options, rootWindow: rootWindow)
  let afterForeground = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  let afterCursor = CGEvent(source: nil)?.location ?? .zero
  return [
    "operation": "inspect",
    "mode": "ui",
    "pid": pid,
    "ui": capture,
    "desktop": [
      "foregroundBefore": foreground,
      "foregroundAfter": afterForeground,
      "cursorBefore": [cursor.x, cursor.y],
      "cursorAfter": [afterCursor.x, afterCursor.y],
      "samples": desktopSamples,
      "scope":
        "Before/after evidence only; UI inspection posts no input. User app switching is allowed.",
    ],
    "verification":
      "Bounded current accessibility observations; capture-local indexes are not input targets",
  ]
}
