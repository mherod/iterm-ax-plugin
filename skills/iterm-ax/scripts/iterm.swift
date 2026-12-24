import AppKit
import ApplicationServices
import Darwin

var interrupted = false
signal(SIGINT, SIG_IGN)
signal(SIGTERM, SIG_IGN)
let interruptSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
let terminateSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
interruptSource.setEventHandler { interrupted = true }
terminateSource.setEventHandler { interrupted = true }
interruptSource.resume()
terminateSource.resume()

let itermBundleId = "com.googlecode.iterm2"

var foregroundInteraction: ForegroundInteraction?
var desktopSamples: [[String: Any]] = []
var recoverySteps: [String] = []
var initialForeground: pid_t = 0
var itermPid: pid_t = 0
// Global so every failure path of send and send-key reports it, including failures
// that happen while the target is still being selected.
var inputMayHaveBeenSent = false

// MARK: - Effective AX access probe
struct ITermAXProbe {
  let status: String
  var pid: pid_t?
  var checkedAttributes: [String] = []
  var childCount: Int?
  var windowCount: Int?
  var error: AXError?
  var operation: String?
  var reason: String?
  var accessible: Bool { status == "accessible" }
  var exitCode: Int32 { accessible ? 0 : status == "api-disabled" ? 3 : 1 }
  var accessStatus: String { status == "api-disabled" ? "permission-required" : "unavailable" }

  var receipt: [String: Any] {
    var value: [String: Any] = ["status": status, "checkedAttributes": checkedAttributes]
    if let pid { value["pid"] = pid }
    if let childCount { value["childCount"] = childCount }
    if let windowCount { value["windowCount"] = windowCount }
    if let error {
      value["error"] = [
        "code": error.rawValue, "name": axErrorName(error), "operation": operation ?? "unknown",
      ]
    }
    if let reason { value["reason"] = reason }
    return value
  }

  var message: String {
    if status == "api-disabled" {
      return
        "iTerm2 accessibility API is disabled in this execution context; a trusted-process flag alone does not establish AX access. No command input was attempted"
    }
    if status == "not-running" {
      return "iTerm2 is not running; accessibility access was not verified"
    }
    if status == "ambiguous" {
      return "Multiple running iTerm2 applications prevent an unambiguous accessibility probe"
    }
    if let error {
      return
        "iTerm2 accessibility probe failed at \(operation ?? "unknown") with \(axErrorName(error)) (\(error.rawValue)); terminal access is unverified and no command input was attempted"
    }
    return
      "iTerm2 accessibility application data is unavailable or malformed; terminal access is unverified and no command input was attempted"
  }

  var next: String {
    if status == "api-disabled" { return permissionRecoveryGuidance() }
    if status == "not-running" { return "Open iTerm2, then rerun permissions from the same host." }
    if status == "ambiguous" {
      return "Leave one running iTerm2 application, then rerun permissions from the same host."
    }
    return
      "Check that iTerm2 is responsive, then rerun permissions and inspect --ui from the same host. The failed AX result does not establish missing permission."
  }
}

struct ITermAXAccessFailure: Error, CustomStringConvertible {
  let probe: ITermAXProbe
  var description: String { probe.message }
}

func readITermAXProbe(
  pid: pid_t, configure: () -> AXError,
  read: (String) -> (AXError, CFTypeRef?)
) -> ITermAXProbe {
  var checked: [String] = []
  func failed(_ result: AXError, _ operation: String) -> ITermAXProbe {
    ITermAXProbe(
      status: result == .apiDisabled ? "api-disabled" : "unavailable", pid: pid,
      checkedAttributes: checked, error: result, operation: operation)
  }
  let configured = configure()
  guard configured == .success else { return failed(configured, "messaging-timeout") }
  checked.append(kAXRoleAttribute)
  let (roleResult, roleValue) = read(kAXRoleAttribute)
  guard roleResult == .success else { return failed(roleResult, kAXRoleAttribute) }
  guard roleValue as? String == "AXApplication" else {
    return ITermAXProbe(
      status: "unavailable", pid: pid, checkedAttributes: checked,
      reason: "unexpected-application-role")
  }
  checked.append(kAXChildrenAttribute)
  let (childrenResult, childrenValue) = read(kAXChildrenAttribute)
  guard childrenResult == .success else { return failed(childrenResult, kAXChildrenAttribute) }
  guard let childrenValue, CFGetTypeID(childrenValue) == CFArrayGetTypeID(),
    let children = childrenValue as? [CFTypeRef],
    children.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() })
  else {
    return ITermAXProbe(
      status: "unavailable", pid: pid, checkedAttributes: checked,
      reason: "invalid-children-array")
  }
  checked.append(kAXWindowsAttribute)
  let (windowsResult, windowsValue) = read(kAXWindowsAttribute)
  guard windowsResult == .success else { return failed(windowsResult, kAXWindowsAttribute) }
  guard let windowsValue, CFGetTypeID(windowsValue) == CFArrayGetTypeID(),
    let windows = windowsValue as? [CFTypeRef],
    windows.allSatisfy({ CFGetTypeID($0) == AXUIElementGetTypeID() })
  else {
    return ITermAXProbe(
      status: "unavailable", pid: pid, checkedAttributes: checked,
      reason: "invalid-windows-array")
  }
  return ITermAXProbe(
    status: "accessible", pid: pid, checkedAttributes: checked, childCount: children.count,
    windowCount: windows.count)
}

func itermAXProbe(_ app: AXUIElement, _ pid: pid_t) -> ITermAXProbe {
  readITermAXProbe(
    pid: pid, configure: { AXUIElementSetMessagingTimeout(app, 1) },
    read: { attribute in
      var value: CFTypeRef?
      let result = AXUIElementCopyAttributeValue(app, attribute as CFString, &value)
      return (result, value)
    })
}

func selectedITermAXProbe(_ trusted: Bool) -> ITermAXProbe {
  guard trusted else {
    return ITermAXProbe(status: "not-checked", reason: "accessibility-trust-missing")
  }
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: itermBundleId)
    .filter { !$0.isTerminated }
  guard apps.count == 1 else {
    return ITermAXProbe(status: apps.isEmpty ? "not-running" : "ambiguous")
  }
  return itermAXProbe(
    AXUIElementCreateApplication(apps[0].processIdentifier), apps[0].processIdentifier)
}

func permissionState(_ trusted: Bool, _ postEvent: Bool, _ probe: ITermAXProbe) -> (String, Int32) {
  if !trusted || probe.status == "api-disabled" { return ("permission-required", 3) }
  if !probe.accessible { return ("unavailable", 1) }
  return (postEvent ? "ready" : "inspection-only", 0)
}

func permissionRecoveryGuidance(inspectionOnly: Bool = false) -> String {
  let context =
    "Verify the intended execution host and its approved access first. If the execution tool restricts host access, use its normal approval mechanism, then rerun read-only permissions. Stop if approval is denied. Do not bypass a denied resource. "
  let setup =
    inspectionOnly
    ? "Only if keyboard access is still unavailable in that approved context, check the host's input/Accessibility access in System Settings, then rerun permissions; keyboard input requires ready access. Read-only inspection remains available. "
    : "Only if access is still unavailable in that approved context, explicitly run permissions --request for macOS Accessibility setup and enable the identity macOS names. Rerun permissions there; rerun the original command only after access is ready. "
  return context + setup
    + "No permission is granted and no command is replayed. Inspect any earlier action outcome before retrying."
}

func permissionReceipt(
  _ trusted: Bool, _ postEvent: Bool, _ probe: ITermAXProbe,
  promptRequested: Bool = false, settingsOpenRequested: Bool = false, executable: String
) -> [String: Any] {
  [
    "operation": "permissions",
    "status": permissionState(trusted, postEvent, probe).0,
    "permissionScope": "current-execution-context",
    "accessibilityTrusted": trusted,
    "postEventAccess": postEvent,
    "accessibilityProbe": probe.receipt,
    "promptRequested": promptRequested,
    "settingsOpenRequested": settingsOpenRequested,
    "executable": executable,
    "next": !trusted
      ? permissionRecoveryGuidance()
      : !probe.accessible
        ? probe.next
        : postEvent
          ? "iTerm2 AX application reads succeeded in this execution context. Run the requested command; its window, tab and pane still require verification."
          : permissionRecoveryGuidance(inspectionOnly: true),
    "note":
      "Trust, target AX reads and post-event access describe this execution context; these checks cannot distinguish execution restrictions from missing macOS approval. The probe reads only iTerm2's application role, children and window list, never terminal buffer content. Prompting is asynchronous; opening settings never grants access or resumes input. Rebuilt ad-hoc signed helpers may require renewed approval.",
  ]
}

func emit(_ value: [String: Any]) throws {
  var receipt = value
  // Every command ends here, so borrowed focus is always handed back before reporting.
  sharedFocus?.handBack()
  if let returned = sharedFocus?.receipt { receipt["focusReturn"] = returned }
  if let foregroundInteraction {
    var interaction = foregroundInteraction.receipt
    if let state = sharedFocus?.receipt?["state"] { interaction["focusRestoration"] = state }
    receipt["interaction"] = interaction
  }
  if receipt["recovery"] == nil, !recoverySteps.isEmpty { receipt["recovery"] = recoverySteps }
  let data = try JSONSerialization.data(withJSONObject: receipt, options: [.sortedKeys])
  print(String(decoding: data, as: UTF8.self))
}

func permissions(request: Bool) throws -> Int32 {
  let trusted = AXIsProcessTrusted()
  let postEvent = CGPreflightPostEventAccess()
  let probe = selectedITermAXProbe(trusted)
  let (_, exitCode) = permissionState(trusted, postEvent, probe)
  var promptRequested = false
  var settingsOpened = false
  if request && (!trusted || probe.status == "api-disabled") {
    let options =
      [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    _ = AXIsProcessTrustedWithOptions(options)
    promptRequested = true
    if let url = URL(
      string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
    {
      settingsOpened = NSWorkspace.shared.open(url)
    }
  }
  try emit(
    permissionReceipt(
      trusted, postEvent, probe, promptRequested: promptRequested,
      settingsOpenRequested: settingsOpened,
      executable: URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.path))
  return exitCode
}

// MARK: - Native command argument parsing (verified against wrapper seam)
struct NativeCommand {
  let interaction: InteractionMode
  let operation: String
  let target: String?
  var windowRef: String?
  var tabRef: String?
  var paneRef: String?
  let uiOptions: UIOptions?
  let requestPermissions: Bool
  let sliceMode: ReadSliceMode
  let allPanes: Bool
  let ignoreCase: Bool
  let contextLines: Int
  let searchLimit: Int
  let pages: Int
  let text: String?
  let submit: Bool
  let allowClipboard: Bool
  var tabMatch: String? = nil
  // Set for prompt only, and nil there when the message carries no label.
  var promptSender: String? = nil
  // Set for wait only.
  var waitSeconds: Int? = nil

  // What prompt types, or nil for every other command.
  var promptMessage: String? {
    guard operation == "prompt", let text else { return nil }
    return promptSender.map { labelledPrompt(text, from: $0) } ?? text
  }
}

let nativeBareOperations = Set([
  "permissions", "inspect", "windows", "tabs", "panes", "read", "send", "prompt", "wait",
  "new-window", "new-tab",
])
let nativeTargetOperations = Set([
  "switch-window", "switch-tab", "focus-pane", "search", "scroll", "send-key", "split",
])

func parseNativeArguments(_ rawArguments: [String]) throws -> NativeCommand {
  let (interaction, rest) = try interactionArguments(rawArguments)
  try require(!rest.isEmpty, "Missing native command")
  let op = rest[0]
  try require(
    nativeBareOperations.contains(op) || nativeTargetOperations.contains(op),
    "Unknown native command: \(op)")

  var index = 1
  var target: String?
  if nativeTargetOperations.contains(op) {
    try require(index < rest.count, "\(op) requires a target argument")
    target = rest[index]
    index += 1
  }

  let flags = Array(rest[index...])
  if op == "permissions" {
    if flags.isEmpty {
      return NativeCommand(
        interaction: interaction, operation: op, target: nil, windowRef: nil, tabRef: nil,
        paneRef: nil, uiOptions: nil, requestPermissions: false, sliceMode: .tail(80),
        allPanes: false, ignoreCase: false, contextLines: 1, searchLimit: 50, pages: 1,
        text: nil, submit: false, allowClipboard: false)
    }
    try require(flags == ["--request"], "permissions accepts only optional --request")
    return NativeCommand(
      interaction: interaction, operation: op, target: nil, windowRef: nil, tabRef: nil,
      paneRef: nil, uiOptions: nil, requestPermissions: true, sliceMode: .tail(80),
      allPanes: false, ignoreCase: false, contextLines: 1, searchLimit: 50, pages: 1,
      text: nil, submit: false, allowClipboard: false)
  }

  var windowRef: String?
  var tabRef: String?
  var paneRef: String?
  var uiFlags: [String] = []
  var visible = false
  var tail: Int?
  var fromLine: Int?
  var toLine: Int?
  var allPanes = false
  var ignoreCase = false
  var contextLines = 1
  var searchLimit = 50
  var pages = 1
  var text: String?
  var submit = false
  var allowClipboard = false
  var tabMatch: String?
  var sender: String?
  var unlabelled = false
  var waitSeconds: Int?
  var seen = Set<String>()

  for flag in flags {
    if op == "inspect"
      && (flag == "--ui" || flag.hasPrefix("--filter=") || flag.hasPrefix("--limit=")
        || flag.hasPrefix("--depth="))
    {
      uiFlags.append(flag)
      continue
    }
    let key = String(flag.split(separator: "=", maxSplits: 1).first ?? "")
    try require(seen.insert(key).inserted, "Specify \(key) only once")
    if flag.hasPrefix("--window=") {
      windowRef = String(flag.dropFirst("--window=".count))
      try require(!windowRef!.isEmpty, "--window cannot be empty")
    } else if flag.hasPrefix("--tab=") {
      tabRef = String(flag.dropFirst("--tab=".count))
      try require(!tabRef!.isEmpty, "--tab cannot be empty")
    } else if flag.hasPrefix("--pane=") {
      paneRef = String(flag.dropFirst("--pane=".count))
      try require(!paneRef!.isEmpty, "--pane cannot be empty")
    } else if flag.hasPrefix("--match=") {
      tabMatch = String(flag.dropFirst("--match=".count))
      try require(!tabMatch!.isEmpty, "--match cannot be empty")
    } else if flag.hasPrefix("--from=") {
      sender = try validatePromptSender(String(flag.dropFirst("--from=".count)))
    } else if flag == "--no-label" {
      unlabelled = true
    } else if flag == "--visible" {
      visible = true
    } else if flag.hasPrefix("--tail=") {
      let raw = String(flag.dropFirst("--tail=".count))
      guard let n = Int(raw), (1...5000).contains(n), String(n) == raw else {
        throw Failure(description: "--tail must be an integer from 1 to 5000")
      }
      tail = n
    } else if flag.hasPrefix("--from-line=") {
      let raw = String(flag.dropFirst("--from-line=".count))
      guard let n = Int(raw), n >= 1, String(n) == raw else {
        throw Failure(description: "--from-line must be a positive integer")
      }
      fromLine = n
    } else if flag.hasPrefix("--to-line=") {
      let raw = String(flag.dropFirst("--to-line=".count))
      guard let n = Int(raw), n >= 1, String(n) == raw else {
        throw Failure(description: "--to-line must be a positive integer")
      }
      toLine = n
    } else if flag == "--all-panes" {
      allPanes = true
    } else if flag == "--ignore-case" {
      ignoreCase = true
    } else if flag.hasPrefix("--context=") {
      let raw = String(flag.dropFirst("--context=".count))
      guard let n = Int(raw), (0...10).contains(n), String(n) == raw else {
        throw Failure(description: "--context must be an integer from 0 to 10")
      }
      contextLines = n
    } else if flag.hasPrefix("--limit=") {
      let raw = String(flag.dropFirst("--limit=".count))
      guard let n = Int(raw), (1...200).contains(n), String(n) == raw else {
        throw Failure(description: "--limit must be an integer from 1 to 200")
      }
      searchLimit = n
    } else if flag.hasPrefix("--pages=") {
      let raw = String(flag.dropFirst("--pages=".count))
      guard let n = Int(raw), (1...20).contains(n), String(n) == raw else {
        throw Failure(description: "--pages must be an integer from 1 to 20")
      }
      pages = n
    } else if flag.hasPrefix("--timeout=") {
      let raw = String(flag.dropFirst("--timeout=".count))
      guard let n = Int(raw), (1...3600).contains(n), String(n) == raw else {
        throw Failure(description: "--timeout must be an integer from 1 to 3600 seconds")
      }
      waitSeconds = n
    } else if flag.hasPrefix("--text=") {
      text = String(flag.dropFirst("--text=".count))
    } else if flag == "--submit" {
      submit = true
    } else if flag == "--allow-clipboard" {
      allowClipboard = true
    } else {
      throw Failure(description: "Unsupported native flag \(flag) for \(op)")
    }
  }

  let uiOptions = uiFlags.isEmpty ? nil : try UIOptions(uiFlags)
  if op == "inspect" {
    try require(
      tabRef == nil && paneRef == nil && !visible && tail == nil && fromLine == nil && toLine == nil
        && !allPanes && !ignoreCase && text == nil && !submit && !allowClipboard,
      "Unsupported flag for inspect")
  }
  try require(tabMatch == nil || op == "tabs", "--match requires tabs")
  try require(sender == nil || op == "prompt", "--from requires prompt")
  try require(!unlabelled || op == "prompt", "--no-label requires prompt")
  try require(!unlabelled || sender == nil, "--no-label cannot be combined with --from")
  try require(waitSeconds == nil || op == "wait", "--timeout requires wait")
  if op == "wait" {
    try require(
      windowRef != nil || tabRef != nil || paneRef != nil,
      "wait requires --pane, --tab or --window, because the pane in use may be your own")
  }
  if op == "windows" || op == "switch-window" || op == "new-window" {
    try require(
      windowRef == nil && tabRef == nil && paneRef == nil,
      "\(op) does not accept --window, --tab or --pane")
  }
  if op == "tabs" || op == "switch-tab" || op == "new-tab" {
    try require(tabRef == nil && paneRef == nil, "\(op) does not accept --tab or --pane")
  }
  if op == "panes" || op == "focus-pane" {
    try require(paneRef == nil, "\(op) does not accept --pane")
  }
  if visible || tail != nil || fromLine != nil || toLine != nil {
    try require(op == "read", "Line slicing flags require read")
    if visible {
      try require(
        tail == nil && fromLine == nil && toLine == nil,
        "--visible cannot be combined with --tail, --from-line or --to-line")
    }
    if tail != nil {
      try require(
        fromLine == nil && toLine == nil, "--tail cannot be combined with --from-line or --to-line")
    }
    if let f = fromLine, let t = toLine {
      try require(t >= f, "--to-line must be greater than or equal to --from-line")
    }
  }
  if allPanes || ignoreCase || seen.contains("--context")
    || (op != "inspect" && seen.contains("--limit"))
  {
    try require(op == "search", "Search options require search")
    try require(!(allPanes && paneRef != nil), "--all-panes cannot be combined with --pane")
  }
  if seen.contains("--pages") {
    try require(op == "scroll", "--pages requires scroll")
    try require(
      target == "up" || target == "down", "--pages requires scroll up or scroll down")
  }
  if op == "scroll" {
    try require(
      ["up", "down", "top", "bottom"].contains(target ?? ""),
      "scroll requires up, down, top or bottom")
  }
  if op == "split" {
    try require(
      ["horizontal", "vertical"].contains(target ?? ""), "split requires horizontal or vertical")
  }
  if op == "send" {
    try require(text != nil, "send requires --text=TEXT")
    _ = try validateSendText(text!)
  } else if op == "prompt" {
    try require(text != nil, "prompt requires --text=TEXT")
    text = try validatePromptText(text!)
    if unlabelled { try validateUnlabelledPrompt(text!) }
    try require(
      !submit && !allowClipboard,
      "prompt always types and submits; omit --submit and --allow-clipboard")
  } else {
    try require(
      text == nil && !submit && !allowClipboard,
      "--text requires send or prompt; --submit and --allow-clipboard require send")
  }
  if op == "send-key" {
    _ = try resolveTerminalKey(target ?? "")
  }
  if op == "search" {
    let q = target ?? ""
    try require(
      !q.isEmpty && q.unicodeScalars.count <= 200
        && !q.unicodeScalars.contains { $0.value < 32 || (127...159).contains($0.value) },
      "search query must be 1 to 200 characters without control characters")
  }

  if let paneRef, paneRef.hasPrefix(paneIdPrefix) {
    try require(paneId(paneRef) != nil, "Invalid pane reference \(paneRef); copy p:<id> from panes")
    try require(
      paneIdOperations.contains(op), "\(op) needs a pane on screen; use p1..pN instead of p:<id>")
    try require(
      interaction == .background && !allowClipboard && !visible,
      "A p:<id> pane is used without showing it; omit --interaction=foreground, --allow-clipboard and --visible"
    )
  }

  let sliceMode: ReadSliceMode =
    visible
    ? .visible
    : (fromLine != nil || toLine != nil)
      ? .range(from: fromLine, to: toLine)
      : .tail(tail ?? 80)

  return NativeCommand(
    interaction: interaction, operation: op, target: target, windowRef: windowRef, tabRef: tabRef,
    paneRef: paneRef, uiOptions: uiOptions, requestPermissions: false, sliceMode: sliceMode,
    allPanes: allPanes, ignoreCase: ignoreCase, contextLines: contextLines,
    searchLimit: searchLimit, pages: pages, text: text, submit: submit || op == "prompt",
    allowClipboard: allowClipboard, tabMatch: tabMatch,
    promptSender: op == "prompt" && !unlabelled ? sender ?? defaultPromptSender : nil,
    waitSeconds: op == "wait" ? waitSeconds ?? defaultWaitSeconds : nil)
}

// MARK: - Live execution helpers
func connectITerm() throws -> (app: AXUIElement, running: NSRunningApplication, pid: pid_t) {
  let trusted = AXIsProcessTrusted()
  let probe = selectedITermAXProbe(trusted)
  guard trusted && probe.accessible, let pid = probe.pid else {
    throw ITermAXAccessFailure(probe: probe)
  }
  let apps = NSRunningApplication.runningApplications(withBundleIdentifier: itermBundleId)
    .filter { !$0.isTerminated && $0.processIdentifier == pid }
  guard let running = apps.first else {
    throw ITermAXAccessFailure(probe: ITermAXProbe(status: "not-running"))
  }
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 2.0)
  return (app, running, pid)
}

func selectWindow(
  _ app: AXUIElement, pid: pid_t, ref: String?
) throws -> (windows: [ITermWindow], selected: ITermWindow) {
  let windows = discoverWindows(app, pid: pid)
  try require(!windows.isEmpty, "iTerm2 has no open windows")
  if let ref {
    let idx = try resolveWindowTarget(windows.map(\.descriptor), ref: ref)
    return (windows, windows[idx])
  }
  if let main = windows.first(where: \.main) { return (windows, main) }
  if let focused = windows.first(where: \.focused) { return (windows, focused) }
  let standard = windows.filter { $0.subrole == (kAXStandardWindowSubrole as String) }
  if standard.count == 1 { return (windows, standard[0]) }
  return (windows, windows[0])
}

// raise reorders windows on screen, so only commands meant to show the window ask for it.
func activateWindowBackground(_ window: ITermWindow, raise: Bool = false) throws -> Bool {
  // Read live: activating iTerm2 can change its main window after discovery.
  if (liveAttr(window.element, kAXMainAttribute) as? Bool) == true { return false }
  try require(
    !window.minimized, "Window \(window.ref) is minimized; unminimize it before switching")
  try sampleDesktop("before-switch-window")
  sharedFocus?.tookWindow(window.element)
  if raise { _ = try interactionAXAction(window.element, kAXRaiseAction as CFString) }
  _ = try interactionAXValue(window.element, kAXMainAttribute as CFString, kCFBooleanTrue)
  try require(
    waitUntil(1) {
      (liveAttr(window.element, kAXMainAttribute) as? Bool) == true
        && sameElement(liveInputFocus(window.app).window, window.element)
    }, "Window \(window.ref) did not become main; inspect windows before retrying")
  noteDesktop("after-switch-window")
  return true
}

func activateTab(_ window: ITermWindow, _ tabs: [ITermTab], _ target: ITermTab) throws
  -> (tab: ITermTab, changed: Bool)
{
  if target.active { return (target, false) }
  try requireNoModal(window.element)
  guard let tabElement = target.element else {
    throw Failure(
      description: "Tab \(target.ref) cannot be switched because no tab bar control is exposed")
  }
  try sampleDesktop("before-switch-tab")
  sharedFocus?.changedTab(from: tabs.first(where: \.active)?.element, to: tabElement)
  try pressTab(tabElement)
  try require(
    waitUntil(2.5) { tabIsActive(tabElement) },
    "Tab \(target.ref) did not become active after AXPress; inspect tabs before retrying")
  noteDesktop("after-switch-tab")
  // Match by element, not position: tabs can be reordered while this runs.
  let refreshed = try discoverTabs(window)
  guard let verified = refreshed.first(where: { sameElement($0.element, tabElement) }),
    verified.active
  else {
    throw Failure(
      description: "Tab \(target.ref) was switched away again; run tabs before retrying")
  }
  return (verified, true)
}

func activateTabInWindow(_ window: ITermWindow, ref: String) throws -> (
  tab: ITermTab, changed: Bool
) {
  let tabs = try discoverTabs(window)
  return try activateTab(window, tabs, tabs[try resolveTabTarget(tabs.map(\.descriptor), ref: ref)])
}

// tN is a position in one window. Anything else is a title, looked up in every window
// unless --window narrows it.
func selectTabAnywhere(_ app: AXUIElement, pid: pid_t, windowRef: String?, ref: String) throws
  -> (window: ITermWindow, tabs: [ITermTab], tab: ITermTab)
{
  if windowRef != nil || isTabOrdinal(ref) {
    let (_, window) = try selectWindow(app, pid: pid, ref: windowRef)
    let tabs = try discoverTabs(window)
    let index =
      isTabOrdinal(ref)
      ? try resolveTabTarget(tabs.map(\.descriptor), ref: ref)
      : try resolveTabTitle(
        tabs.map { TabCandidate(window: 0, windowRef: window.ref, tab: $0.descriptor) }, text: ref)
    return (window, tabs, tabs[index])
  }
  let windows = discoverWindows(app, pid: pid)
  try require(!windows.isEmpty, "iTerm2 has no open windows")
  let tabsByWindow = try windows.map(discoverTabs)
  let candidates = windows.indices.flatMap { position in
    tabsByWindow[position].map {
      TabCandidate(window: position, windowRef: windows[position].ref, tab: $0.descriptor)
    }
  }
  let hit = candidates[try resolveTabTitle(candidates, text: ref)]
  let tabs = tabsByWindow[hit.window]
  return (windows[hit.window], tabs, tabs[hit.tab.index - 1])
}

// Only the active tab's panes are exposed, so a tab switch by the user part way through
// would label one tab's text with another's name. Confirm the tab held still.
func whileTabHolds<T>(_ window: ITermWindow, tab expected: ITermTab?, _ body: () throws -> T)
  throws -> (tabs: [ITermTab], active: ITermTab, value: T)
{
  for _ in 0..<3 {
    let tabs = try discoverTabs(window)
    let active = tabs.first(where: \.active) ?? tabs[0]
    if let wanted = expected?.element, !sameElement(active.element, wanted) {
      throw Failure(
        description:
          "The user switched away from tab \(expected!.ref) before it could be read; rerun when they pause"
      )
    }
    let value = try body()
    let held =
      try active.element.map { tabIsActive($0) }
      ?? (try discoverTabs(window).allSatisfy(\.implicit))
    if held { return (tabs, active, value) }
  }
  throw Failure(
    description:
      "The active tab in \(window.ref) kept changing while it was being read; pass --tab=tN")
}

// Decides whether this command may affect the user's keyboard, waits for a pause when it
// may, and brings iTerm2 forward when asked. Call before the command changes anything.
// Pass no window when the command opens its own: like new-tab, it needs a pause but does not
// take over a window, tab or pane other than the one in use.
func claimFocus(
  _ command: NativeCommand, app: AXUIElement, running: NSRunningApplication, pid: pid_t,
  window: ITermWindow?
) throws {
  let op = command.operation
  let allowed = command.interaction == .foreground
  let focus = SharedFocus(
    app: app, pid: pid,
    returnsFocus: !navigationOperations.contains(op) && !layoutOperations.contains(op))
  sharedFocus = focus
  func decide() throws -> FocusDecision {
    let windowIsKey =
      window.map { sameElement(liveInputFocus(app).window, $0.element) } ?? true
    var changesTab = false
    var changesPane = false
    if let window, let tabRef = command.tabRef {
      let tabs = try discoverTabs(window)
      changesTab = !tabs[try resolveTabTarget(tabs.map(\.descriptor), ref: tabRef)].active
    }
    if let window, windowIsKey, !changesTab, keyboardOperations.contains(op),
      let paneRef = command.paneRef
    {
      let panes = try discoverPanes(window)
      changesPane =
        panes[try resolvePaneTarget(panes.map(\.descriptor), ref: paneRef)].focused != true
    }
    let decision = focusDecision(
      operation: op, foregroundAllowed: allowed, itermInFront: frontmostPid() == pid,
      windowIsKey: windowIsKey, changesTab: changesTab, changesPane: changesPane)
    if decision == .refuse { throw FocusInUse(operation: op, window: window?.ref ?? "iTerm2") }
    return decision
  }
  if try decide() == .lease {
    try focus.beginLease()
    // The user may have moved to another window, tab or app while we waited.
    _ = try decide()
    initialForeground = frontmostPid()
    try awaitReleasedInput("focus change")
  }
  try startForegroundIfRequested(command, running: running, pid: pid, verify: {})
}

func focusPaneInWindow(
  _ app: AXUIElement, window: ITermWindow, paneRef: String
) throws -> (pane: ITermPane, changed: Bool, steps: Int) {
  let panes = try discoverPanes(window)
  let idx = try resolvePaneTarget(panes.map(\.descriptor), ref: paneRef)
  let target = panes[idx]
  func requireMenu(_ observed: [ITermPane]) throws {
    let holder = observed.first { $0.focused == true }
    try requireFrontmost(
      "Focusing pane \(paneRef)",
      because:
        "\(holder.map { "pane \($0.ref) has focus" } ?? "another pane has focus") and iTerm2 "
        + "only allows pane switching while it is the active app")
  }
  func verified(changed: Bool, steps: Int) throws -> (ITermPane, Bool, Int) {
    let refreshed = try discoverPanes(window)
    guard let pane = refreshed.first(where: { CFEqual($0.textArea, target.textArea) }),
      pane.focused == true
    else {
      throw Failure(
        description:
          "Pane \(paneRef) lost focus while it was being verified; run panes before retrying")
    }
    return (pane, changed, steps)
  }
  try requireNoModal(window.element)
  // Known to need a pane switch: refuse before changing the main window.
  if target.focused == false { try requireMenu(panes) }
  _ = try activateWindowBackground(window)
  if holdsInputFocus(window, target.textArea) { return try verified(changed: false, steps: 0) }
  try requireMenu(try discoverPanes(window))
  let nextPaneItem = try findMenuItem(
    app, path: ["Window", "Split Pane", "Select Split Pane", "Next Pane"])
  var before: AXUIElement?
  sharedFocus?.changingPane(
    in: window, from: liveInputFocus(app).element, paneCount: panes.count)
  let steps = try cyclePaneFocus(
    maxSteps: panes.count + 1,
    holds: { holdsInputFocus(window, target.textArea) },
    step: { count in
      try sampleDesktop("before-focus-pane-step-\(count)")
      let focus = liveInputFocus(app)
      try require(
        sameElement(focus.window, window.element),
        "Window \(window.ref) is no longer iTerm2's key window; pane switching stopped")
      before = focus.element
      try pressEnabled(nextPaneItem, label: "Next Pane menu item")
    },
    awaitMove: {
      waitUntil(1) { liveInputFocus(app).element.map { !sameElement($0, before) } ?? false }
    })
  guard let steps else {
    throw Failure(
      description:
        "Pane \(paneRef) did not take focus after cycling Next Pane; run panes before retrying")
  }
  noteDesktop("after-focus-pane")
  return try verified(changed: true, steps: steps)
}

func selectActivePane(
  _ window: ITermWindow, paneRef: String?
) throws -> (panes: [ITermPane], pane: ITermPane) {
  let panes = try discoverPanes(window)
  try require(!panes.isEmpty, "No terminal pane is exposed in window \(window.ref)")
  if let paneRef {
    let idx = try resolvePaneTarget(panes.map(\.descriptor), ref: paneRef)
    return (panes, panes[idx])
  }
  if let focused = panes.first(where: { $0.focused == true }) { return (panes, focused) }
  if panes.count == 1 { return (panes, panes[0]) }
  throw Failure(
    description:
      "Window \(window.ref) has \(panes.count) split panes and iTerm2 does not expose which one has focus; pass --pane=p1..p\(panes.count)"
  )
}

func startForegroundIfRequested(
  _ command: NativeCommand, running: NSRunningApplication, pid: pid_t,
  verify: () throws -> Void
) throws {
  guard command.interaction == .foreground else { return }
  let session = ForegroundInteraction()
  foregroundInteraction = session
  try session.start(
    pid: pid, originalForeground: initialForeground, verify: verify,
    foreground: { NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0 },
    interrupted: { interrupted },
    heldInput: { heldInput() },
    activate: { running.activate(options: []) },
    wait: { axPause(until: Date().addingTimeInterval(0.05)) })
}

func executeCommand(_ command: NativeCommand) throws -> Int32 {
  if command.operation == "permissions" {
    return try permissions(request: command.requestPermissions)
  }

  let (app, running, pid) = try connectITerm()
  itermPid = pid
  diagnosticApp = app
  diagnosticExpectedScope = ["operation": command.operation]
  initialForeground = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
  let nowISO = { ISO8601DateFormatter().string(from: Date()) }

  // inspect --ui
  if command.operation == "inspect", let uiOptions = command.uiOptions {
    var targetWindow: AXUIElement?
    if let wRef = command.windowRef {
      let (_, w) = try selectWindow(app, pid: pid, ref: wRef)
      targetWindow = w.element
      noteIfWindowCovered(w.element, pid)
    } else if let w = discoverWindows(app, pid: pid).first(where: \.main) {
      noteIfWindowCovered(w.element, pid)
    }
    try emit(try uiInspection(app, pid, uiOptions, rootWindow: targetWindow))
    return 0
  }

  // windows
  if command.operation == "windows" {
    let windows = discoverWindows(app, pid: pid)
    var entries: [[String: Any]] = []
    for window in windows {
      let tabs = (try? discoverTabs(window)) ?? []
      let panes = (try? discoverPanes(window)) ?? []
      entries.append(window.summary(tabCount: tabs.count, paneCount: panes.count))
    }
    try emit([
      "operation": "windows",
      "status": "ok",
      "pid": pid,
      "observedAt": nowISO(),
      "windows": entries,
    ])
    return 0
  }

  // inspect (semantic summary)
  if command.operation == "inspect" {
    let (windows, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
    noteIfWindowCovered(window.element, pid)
    let tabs = try discoverTabs(window)
    let panes = try discoverPanes(window)
    let modal = modalBlockingWindow(window.element)
    let paneReceipts = panes.map { pane -> [String: Any] in
      let raw = liveAttr(pane.textArea, kAXValueAttribute) as? String ?? ""
      return pane.receipt(lineCount: splitTerminalLines(raw).count)
    }
    try emit([
      "operation": "inspect",
      "status": "ok",
      "pid": pid,
      "observedAt": nowISO(),
      "windowCount": windows.count,
      "window": window.summary(tabCount: tabs.count, paneCount: panes.count),
      "tabs": tabs.map(\.receipt),
      "panes": paneReceipts,
      "modal": modal as Any? ?? NSNull(),
    ])
    return 0
  }

  // tabs
  if command.operation == "tabs" {
    let windows =
      command.windowRef == nil
      ? discoverWindows(app, pid: pid)
      : [try selectWindow(app, pid: pid, ref: command.windowRef).selected]
    try require(!windows.isEmpty, "iTerm2 has no open windows")
    var groups: [[String: Any]] = []
    var totalTabs = 0
    for window in windows {
      let tabs = try discoverTabs(window)
      let shown = tabs.filter { tab in
        command.tabMatch.map { tabTitleMatches(tab.title, $0) } ?? true
      }
      totalTabs += tabs.count
      if command.tabMatch != nil && shown.isEmpty { continue }
      let panes = (try? discoverPanes(window)) ?? []
      groups.append([
        "window": window.summary(tabCount: tabs.count, paneCount: panes.count),
        "tabs": shown.map(\.receipt),
      ])
    }
    try emit([
      "operation": "tabs",
      "status": "ok",
      "pid": pid,
      "observedAt": nowISO(),
      "match": command.tabMatch as Any? ?? NSNull(),
      "windowCount": windows.count,
      "totalTabs": totalTabs,
      "windows": groups,
    ])
    return 0
  }

  // panes
  if command.operation == "panes" {
    func emitPanes(
      window: [String: Any], tab: ITermTab, switched: Bool, source: String, panes: [[String: Any]]
    ) throws {
      try emit([
        "operation": "panes",
        "status": "ok",
        "pid": pid,
        "observedAt": nowISO(),
        "window": window,
        "tab": tab.receipt,
        "tabSwitched": switched,
        "source": source,
        "panes": panes,
      ])
    }
    if let (target, panes) = try readWithoutShowing(command, app: app, pid: pid) {
      try emitPanes(
        window: target.windowSummary, tab: target.tab, switched: false, source: "applescript",
        panes: panes.map { $0.receipt(lineCount: splitTerminalLines($0.text).count) })
      return 0
    }
    let (_, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
    try claimFocus(command, app: app, running: running, pid: pid, window: window)
    let requested = try command.tabRef.map { try activateTabInWindow(window, ref: $0) }
    let (tabs, activeTab, panes) = try whileTabHolds(window, tab: requested?.tab) {
      try discoverPanes(window)
    }
    try emitPanes(
      window: window.summary(tabCount: tabs.count, paneCount: panes.count), tab: activeTab,
      switched: requested?.changed ?? false, source: "accessibility",
      panes: panes.map { pane in
        let raw = liveAttr(pane.textArea, kAXValueAttribute) as? String ?? ""
        return pane.receipt(lineCount: splitTerminalLines(raw).count)
      })
    return 0
  }

  // switch-window
  if command.operation == "switch-window" {
    let requested = command.target!
    let (windows, target) = try selectWindow(app, pid: pid, ref: requested)
    let beforeMain = windows.first(where: \.main)
    try claimFocus(command, app: app, running: running, pid: pid, window: target)
    let changed = try activateWindowBackground(target, raise: true)
    let refreshedWindows = discoverWindows(app, pid: pid)
    let verified = refreshedWindows.first { CFEqual($0.element, target.element) } ?? target
    let tabs = (try? discoverTabs(verified)) ?? []
    let panes = (try? discoverPanes(verified)) ?? []
    try emit([
      "operation": "switch-window",
      "status": "ok",
      "pid": pid,
      "requested": requested,
      "observedAt": nowISO(),
      "window": verified.summary(tabCount: tabs.count, paneCount: panes.count),
      "switch": [
        "requested": requested,
        "attempted": changed,
        "changed": changed,
        "from": beforeMain?.ref as Any? ?? NSNull(),
        "to": verified.ref,
      ],
    ])
    return 0
  }

  // switch-tab
  if command.operation == "switch-tab" {
    let requested = command.target!
    let (window, tabsBefore, target) = try selectTabAnywhere(
      app, pid: pid, windowRef: command.windowRef, ref: requested)
    let mainBefore = discoverWindows(app, pid: pid).first(where: \.main)
    try require(
      !window.minimized, "Window \(window.ref) is minimized; unminimize it before switching")
    try claimFocus(command, app: app, running: running, pid: pid, window: window)
    // Tab first: the window then comes forward already showing the requested tab.
    let (verifiedTab, tabChanged) = try activateTab(window, tabsBefore, target)
    let windowChanged = try activateWindowBackground(window, raise: true)
    let tabsAfter = try discoverTabs(window)
    let stillActive = tabsAfter.first(where: \.active)
    try require(
      stillActive?.implicit == true || sameElement(stillActive?.element, verifiedTab.element),
      "Tab \(verifiedTab.ref) was switched away again; run tabs before retrying")
    let panesAfter = (try? discoverPanes(window)) ?? []
    let refreshed =
      discoverWindows(app, pid: pid).first { sameElement($0.element, window.element) } ?? window
    try emit([
      "operation": "switch-tab",
      "status": "ok",
      "pid": pid,
      "requested": requested,
      "observedAt": nowISO(),
      "window": refreshed.summary(tabCount: tabsAfter.count, paneCount: panesAfter.count),
      "tab": (stillActive ?? verifiedTab).receipt,
      "switch": [
        "requested": requested,
        "attempted": tabChanged || windowChanged,
        "changed": tabChanged || windowChanged,
        "tabChanged": tabChanged,
        "windowChanged": windowChanged,
        "from": tabsBefore.first(where: \.active)?.ref as Any? ?? NSNull(),
        "to": (stillActive ?? verifiedTab).ref,
        "fromWindow": mainBefore?.ref as Any? ?? NSNull(),
        "toWindow": window.ref,
      ],
    ])
    return 0
  }

  // focus-pane
  if command.operation == "focus-pane" {
    let requested = command.target!
    let (_, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
    try claimFocus(command, app: app, running: running, pid: pid, window: window)
    if let tabRef = command.tabRef {
      _ = try activateTabInWindow(window, ref: tabRef)
    }
    let panesBefore = try discoverPanes(window)
    let focusedBefore = panesBefore.first { $0.focused == true }
    let (verifiedPane, changed, steps) = try focusPaneInWindow(
      app, window: window, paneRef: requested)
    let tabs = try discoverTabs(window)
    let activeTab = tabs.first(where: \.active) ?? tabs[0]
    let panesAfter = try discoverPanes(window)
    try emit([
      "operation": "focus-pane",
      "status": "ok",
      "pid": pid,
      "requested": requested,
      "observedAt": nowISO(),
      "window": window.summary(tabCount: tabs.count, paneCount: panesAfter.count),
      "tab": activeTab.receipt,
      "pane": verifiedPane.receipt(),
      "focus": [
        "requested": requested,
        "attempted": changed,
        "changed": changed,
        "steps": steps,
        "from": focusedBefore?.ref as Any? ?? NSNull(),
        "to": verifiedPane.ref,
      ],
    ])
    return 0
  }

  // read
  if command.operation == "read" {
    func emitRead(
      window: [String: Any], tab: ITermTab, pane: [String: Any], slice: LineSliceResult,
      selectedText: String, source: String
    ) throws {
      try emit([
        "operation": "read",
        "status": "ok",
        "pid": pid,
        "observedAt": nowISO(),
        "window": window,
        "tab": tab.receipt,
        "pane": pane,
        "read": [
          "source": source,
          "mode": slice.mode,
          "totalLines": slice.totalLines,
          "startLine": slice.startLine,
          "endLine": slice.endLine,
          "lines": slice.lines,
          "hasOlderInBuffer": slice.hasOlderInBuffer,
          "hasNewerInBuffer": slice.hasNewerInBuffer,
          "selectedText": selectedText.isEmpty ? NSNull() : selectedText,
        ],
      ])
    }
    if let (target, panes) = try readWithoutShowing(command, app: app, pid: pid) {
      let slice = try sliceTerminalLines(
        rawText: panes[0].text, visibleRange: nil, mode: command.sliceMode)
      try emitRead(
        window: target.windowSummary, tab: target.tab,
        pane: panes[0].receipt(lineCount: slice.totalLines), slice: slice, selectedText: "",
        source: "applescript")
      return 0
    }
    let (_, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
    try claimFocus(command, app: app, running: running, pid: pid, window: window)
    let requestedTab = try command.tabRef.map { try activateTabInWindow(window, ref: $0).tab }
    let (tabs, activeTab, captured) = try whileTabHolds(window, tab: requestedTab) {
      let (panes, pane) = try selectActivePane(window, paneRef: command.paneRef)
      let rawText = liveAttr(pane.textArea, kAXValueAttribute) as? String ?? ""
      let visibleLines =
        command.sliceMode == .visible
        ? pane.visibleLines(totalLines: splitTerminalLines(rawText).count) : nil
      return (
        panes: panes, pane: pane, rawText: rawText, visibleLines: visibleLines,
        selectedText: liveAttr(pane.textArea, kAXSelectedTextAttribute) as? String ?? ""
      )
    }
    let (panes, pane, selectedText) = (captured.panes, captured.pane, captured.selectedText)
    let slice = try sliceTerminalLines(
      rawText: captured.rawText, visibleRange: pane.visibleRange, mode: command.sliceMode,
      visibleLines: captured.visibleLines)
    try emitRead(
      window: window.summary(tabCount: tabs.count, paneCount: panes.count), tab: activeTab,
      pane: pane.receipt(lineCount: slice.totalLines), slice: slice, selectedText: selectedText,
      source: "accessibility")
    return 0
  }

  // search
  if command.operation == "search" {
    let query = command.target!
    let windowSummary: [String: Any]
    let tab: ITermTab
    let source: String
    var buffers: [(receipt: (Int) -> [String: Any], text: String)] = []
    if let (target, panes) = try readWithoutShowing(command, app: app, pid: pid) {
      (windowSummary, tab, source) = (target.windowSummary, target.tab, "applescript")
      buffers = panes.map { ($0.receipt, $0.text) }
    } else {
      let (_, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
      try claimFocus(command, app: app, running: running, pid: pid, window: window)
      let requestedTab = try command.tabRef.map { try activateTabInWindow(window, ref: $0).tab }
      let (tabs, activeTab, captured) = try whileTabHolds(window, tab: requestedTab) {
        let all = try discoverPanes(window)
        try require(!all.isEmpty, "No terminal panes exposed in window \(window.ref)")
        let targets =
          command.allPanes ? all : [try selectActivePane(window, paneRef: command.paneRef).pane]
        return (
          paneCount: all.count,
          panes: targets.map { ($0, liveAttr($0.textArea, kAXValueAttribute) as? String ?? "") }
        )
      }
      (windowSummary, tab, source) = (
        window.summary(tabCount: tabs.count, paneCount: captured.paneCount), activeTab,
        "accessibility"
      )
      buffers = captured.panes.map { pane, text in ({ pane.receipt(lineCount: $0) }, text) }
    }
    var remaining = command.searchLimit
    var totalMatches = 0
    var truncated = false
    var paneResults: [[String: Any]] = []
    for (paneReceipt, rawText) in buffers {
      let lines = splitTerminalLines(rawText)
      let found = searchTerminalLines(
        lines, query: query, ignoreCase: command.ignoreCase,
        context: command.contextLines, limit: max(0, remaining))
      totalMatches += found.totalMatches
      if found.truncated { truncated = true }
      remaining = max(0, remaining - found.matches.count)
      paneResults.append([
        "pane": paneReceipt(lines.count),
        "totalMatches": found.totalMatches,
        "matches": found.matches.map(\.receipt),
      ])
    }
    try emit([
      "operation": "search",
      "status": "ok",
      "pid": pid,
      "requested": query,
      "observedAt": nowISO(),
      "window": windowSummary,
      "tab": tab.receipt,
      "search": [
        "source": source,
        "query": query,
        "ignoreCase": command.ignoreCase,
        "allPanes": command.allPanes,
        "context": command.contextLines,
        "limit": command.searchLimit,
        "totalMatches": totalMatches,
        "truncated": truncated,
        "panes": paneResults,
      ],
    ])
    return 0
  }

  // scroll
  if command.operation == "scroll" {
    let direction = command.target!
    let (_, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
    try claimFocus(command, app: app, running: running, pid: pid, window: window)
    if let tabRef = command.tabRef {
      _ = try activateTabInWindow(window, ref: tabRef)
    }
    try requireNoModal(window.element)
    let tabs = try discoverTabs(window)
    let activeTab = tabs.first(where: \.active) ?? tabs[0]
    let (panes, pane) = try selectActivePane(window, paneRef: command.paneRef)
    guard let bar = pane.scrollBar, pane.scrollBarSettable else {
      throw Failure(description: "Pane \(pane.ref) does not expose a scroll bar that can be moved")
    }
    try require(
      pane.scrollable, "Pane \(pane.ref) has no scrollback; everything is already visible")
    func position() -> Double? { (liveAttr(bar, kAXValueAttribute) as? NSNumber)?.doubleValue }
    func moveBar(to value: Double) throws {
      try require(
        try interactionAXValue(bar, kAXValueAttribute as CFString, NSNumber(value: value))
          == .success, "Scroll bar did not accept AXValue \(value)")
    }
    func moved(from old: Double) -> Bool { position().map { abs($0 - old) > 0.00001 } ?? false }
    let beforePos = pane.scrollPosition
    var stepsCompleted = 0
    var stopReason = "completed"
    if direction == "top" || direction == "bottom" {
      let edge: Double = direction == "top" ? 0 : 1
      try sampleDesktop("before-scroll-\(direction)")
      try moveBar(to: edge)
      stepsCompleted = 1
      try require(
        waitUntil(1) { position().map { abs($0 - edge) < 0.001 } ?? false },
        "Scroll bar accepted the move but pane \(pane.ref) did not reach the \(direction)")
    } else {
      // Not AXScrollUpByPage or AXScrollDownByPage: iTerm2 advertises both, but they return
      // an error and scroll the opposite way.
      let edge: Double = direction == "up" ? 0 : 1
      for step in 1...command.pages {
        try sampleDesktop("before-scroll-\(direction)-\(step)")
        guard let old = position() else {
          throw Failure(description: "Pane \(pane.ref) stopped reporting its scroll position")
        }
        if abs(old - edge) < 0.00001 {
          stopReason = "at-\(direction == "up" ? "top" : "bottom")"
          break
        }
        guard let scrollArea = pane.scrollArea, let viewport = try? geometry(scrollArea),
          let document = try? geometry(pane.textArea)
        else {
          throw Failure(description: "Pane \(pane.ref) does not expose the size of a page")
        }
        try moveBar(
          to: scrolledPosition(
            from: old, pages: direction == "up" ? -1 : 1, document: document.height,
            viewport: viewport.height))
        if !waitUntil(0.5, { moved(from: old) }) {
          stopReason = "no-progress"
          break
        }
        stepsCompleted += 1
      }
    }
    noteDesktop("after-scroll-\(direction)")
    let afterPos = position()
    try emit([
      "operation": "scroll",
      "status": "ok",
      "pid": pid,
      "requested": direction,
      "observedAt": nowISO(),
      "window": window.summary(tabCount: tabs.count, paneCount: panes.count),
      "tab": activeTab.receipt,
      "pane": pane.receipt(),
      "scroll": [
        "direction": direction,
        "requestedPages": (direction == "up" || direction == "down") ? command.pages : 1,
        "completedSteps": stepsCompleted,
        "beforePosition": beforePos as Any? ?? NSNull(),
        "afterPosition": afterPos as Any? ?? NSNull(),
        "stopReason": stopReason,
      ],
    ])
    return 0
  }

  // new-window
  if command.operation == "new-window" {
    try claimFocus(command, app: app, running: running, pid: pid, window: nil)
    try requireFrontmost(
      "new-window", because: "a new window opens in front and takes the keyboard")
    let windowsBefore = discoverWindows(app, pid: pid)
    if let main = windowsBefore.first(where: \.main) { try requireNoModal(main.element) }
    let menuItem = try findMenuItem(app, path: ["Shell", "New Window"])
    try sampleDesktop("before-new-window")
    try pressEnabled(menuItem, label: "Shell -> New Window")
    // Compare elements, not positions: every index shifts when a window comes to the front.
    var windowsAfter = windowsBefore
    var added: [ITermWindow] = []
    _ = waitUntil(3) {
      windowsAfter = discoverWindows(app, pid: pid)
      added = windowsAfter.filter { window in
        !windowsBefore.contains { sameElement($0.element, window.element) }
      }
      guard added.count == 1, added[0].cgWindowId != nil, added[0].focused else { return false }
      return (try? discoverPanes(added[0]))?.isEmpty == false
    }
    try require(
      !added.isEmpty,
      "No window appeared after Shell -> New Window (still \(windowsAfter.count)); run windows before retrying"
    )
    // The user can open one at the same moment, and nothing says which is which.
    try require(
      added.count == 1,
      "\(added.count) windows appeared after Shell -> New Window; run windows to choose one")
    noteDesktop("after-new-window")
    let window = added[0]
    let tabs = try discoverTabs(window)
    let panes = try discoverPanes(window)
    guard let pane = panes.first else {
      throw Failure(
        description:
          "Window \(window.ref) opened, but its terminal pane was not exposed; run panes before continuing"
      )
    }
    try emit([
      "operation": "new-window",
      "status": "ok",
      "pid": pid,
      "observedAt": nowISO(),
      "window": window.summary(tabCount: tabs.count, paneCount: panes.count),
      "tab": (tabs.first(where: \.active) ?? tabs[0]).receipt,
      "pane": pane.receipt(),
      "created": [
        "windowCountBefore": windowsBefore.count,
        "windowCountAfter": windowsAfter.count,
      ],
    ])
    return 0
  }

  // new-tab
  if command.operation == "new-tab" {
    let (_, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
    try requireNoModal(window.element)
    try claimFocus(command, app: app, running: running, pid: pid, window: window)
    try requireFrontmost(
      "new-tab", because: "iTerm2 brings itself to the front whenever it opens a tab")
    _ = try activateWindowBackground(window, raise: true)
    let tabsBefore = try discoverTabs(window)
    let menuItem = try findMenuItem(app, path: ["Shell", "New Tab"])
    try sampleDesktop("before-new-tab")
    try pressEnabled(menuItem, label: "Shell -> New Tab")
    let deadline = Date().addingTimeInterval(3.0)
    var tabsAfter = tabsBefore
    while Date() < deadline {
      settle(0.15)
      tabsAfter = try discoverTabs(window)
      if tabsAfter.count == tabsBefore.count + 1 { break }
    }
    try require(
      tabsAfter.count == tabsBefore.count + 1,
      "Tab count did not increase after Shell -> New Tab (before \(tabsBefore.count), after \(tabsAfter.count)); inspect tabs before retrying"
    )
    noteDesktop("after-new-tab")
    // Prefer the tab that was not there before: the user may click another one meanwhile.
    let known = tabsBefore.compactMap(\.element)
    let added =
      known.count == tabsBefore.count
      ? tabsAfter.filter { tab in !known.contains { sameElement($0, tab.element) } } : []
    let activeTab =
      added.count == 1 ? added[0] : tabsAfter.first(where: \.active) ?? tabsAfter.last!
    let panesAfter = try discoverPanes(window)
    try emit([
      "operation": "new-tab",
      "status": "ok",
      "pid": pid,
      "observedAt": nowISO(),
      "window": window.summary(tabCount: tabsAfter.count, paneCount: panesAfter.count),
      "tab": activeTab.receipt,
      "created": [
        "tabCountBefore": tabsBefore.count,
        "tabCountAfter": tabsAfter.count,
        "paneCountAfter": panesAfter.count,
      ],
    ])
    return 0
  }

  // split
  if command.operation == "split" {
    let direction = command.target!
    let (_, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
    try requireNoModal(window.element)
    try claimFocus(command, app: app, running: running, pid: pid, window: window)
    try requireFrontmost(
      "split", because: "iTerm2 disables its split menu items while another app is active")
    _ = try activateWindowBackground(window, raise: true)
    if let tabRef = command.tabRef {
      _ = try activateTabInWindow(window, ref: tabRef)
    }
    if let paneRef = command.paneRef {
      _ = try focusPaneInWindow(app, window: window, paneRef: paneRef)
    }
    let panesBefore = try discoverPanes(window)
    let itemTitle =
      direction == "horizontal"
      ? "Split Horizontally with Current Profile"
      : "Split Vertically with Current Profile"
    let menuItem = try findMenuItem(app, path: ["Shell", itemTitle])
    try sampleDesktop("before-split-\(direction)")
    try pressEnabled(menuItem, label: "Shell -> \(itemTitle)")
    let deadline = Date().addingTimeInterval(3.0)
    var panesAfter = panesBefore
    while Date() < deadline {
      settle(0.15)
      panesAfter = try discoverPanes(window)
      if panesAfter.count == panesBefore.count + 1 { break }
    }
    try require(
      panesAfter.count == panesBefore.count + 1,
      "Pane count did not increase after \(itemTitle) (before \(panesBefore.count), after \(panesAfter.count)); inspect panes before retrying"
    )
    noteDesktop("after-split-\(direction)")
    let tabs = try discoverTabs(window)
    let activeTab = tabs.first(where: \.active) ?? tabs[0]
    // iTerm2 focuses the pane it just created. Comparing elements is not enough on its own:
    // nesting a split rebuilds them, so panes that were already there can look new.
    func createdPane(_ panes: [ITermPane]) -> ITermPane? {
      panes.first { pane in
        pane.focused == true && !panesBefore.contains { sameElement($0.textArea, pane.textArea) }
      }
    }
    let identified = waitUntil(1.5) {
      panesAfter = (try? discoverPanes(window)) ?? panesAfter
      return createdPane(panesAfter) != nil
    }
    guard identified, sharedFocus?.userIntervened != true, let newPane = createdPane(panesAfter)
    else {
      throw Failure(
        description:
          "The pane was split, but which pane is new could not be confirmed; run panes before continuing"
      )
    }
    try emit([
      "operation": "split",
      "status": "ok",
      "pid": pid,
      "requested": direction,
      "observedAt": nowISO(),
      "window": window.summary(tabCount: tabs.count, paneCount: panesAfter.count),
      "tab": activeTab.receipt,
      "pane": newPane.receipt(),
      "created": [
        "direction": direction,
        "paneCountBefore": panesBefore.count,
        "paneCountAfter": panesAfter.count,
      ],
    ])
    return 0
  }

  // wait
  if command.operation == "wait" {
    try emit(try waitReceipt(command, app: app, pid: pid))
    return 0
  }

  // send, send-key and prompt
  if typingOperations.contains(command.operation) {
    if let receipt = try sendWithoutShowing(command, app: app, pid: pid) {
      try emit(receipt)
      return 0
    }
    let (_, window) = try selectWindow(app, pid: pid, ref: command.windowRef)
    try requireNoModal(window.element)
    try claimFocus(command, app: app, running: running, pid: pid, window: window)
    if command.allowClipboard {
      try requireFrontmost(
        "Clipboard paste",
        because:
          "iTerm2 disables Edit -> Paste while another app is active. Omit --allow-clipboard to type the text in the background instead"
      )
    }
    _ = try activateWindowBackground(window)
    if let tabRef = command.tabRef {
      _ = try activateTabInWindow(window, ref: tabRef)
    }
    let targetPane: ITermPane
    if let paneRef = command.paneRef {
      let (focused, _, _) = try focusPaneInWindow(app, window: window, paneRef: paneRef)
      targetPane = focused
    } else {
      let (_, selected) = try selectActivePane(window, paneRef: nil)
      try require(
        selected.focused == true,
        "Pane \(selected.ref) does not hold iTerm2's keyboard focus, which may be in a search or text field; input withheld"
      )
      targetPane = selected
    }
    let expectedWindowId = try windowId(window.element, pid)
    let beforeChars =
      (liveAttr(targetPane.textArea, kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue ?? 0
    let beforeLine =
      (liveAttr(targetPane.textArea, kAXInsertionPointLineNumberAttribute) as? NSNumber)
      .map { $0.intValue + 1 }
    let tabs = try discoverTabs(window)
    let activeTab = tabs.first(where: \.active) ?? tabs[0]
    let panes = try discoverPanes(window)
    let beforeText = liveAttr(targetPane.textArea, kAXValueAttribute) as? String

    // Keystrokes go to whichever pane iTerm2 has focused, not to a pane we name, so this
    // is the only thing standing between the input and the wrong session.
    func verifyPaneFocus() throws {
      try sharedFocus?.check()
      try require(
        holdsInputFocus(window, targetPane.textArea),
        "Pane \(targetPane.ref) lost iTerm2's keyboard focus; remaining input withheld")
    }
    func verifyTargetStillPinned() throws {
      try require(
        try windowId(window.element, pid) == expectedWindowId,
        "iTerm2 window changed immediately before input; input withheld")
      try requireNoModal(window.element)
      try verifyPaneFocus()
    }

    let prompt = command.promptMessage
    var promptDelivery: PromptDelivery?

    do {
      if let prompt {
        let markSent = { inputMayHaveBeenSent = true }
        promptDelivery = try deliverPrompt(
          prompt,
          to: PromptPane(
            ref: targetPane.ref, seesCursor: true, lag: 0,
            read: { readPromptBox(targetPane.textArea) },
            type: {
              try postUnicodeString(
                $0, pid: pid, newline: promptNewline, verifyBefore: verifyTargetStillPinned,
                verifyEach: verifyPaneFocus, markSent: markSent)
            },
            backspace: {
              try postTerminalKey(
                namedTerminalKeys["backspace"]!, pid: pid, verifyBefore: verifyPaneFocus,
                markSent: markSent)
            },
            submit: {
              try postTerminalKey(
                namedTerminalKeys["enter"]!, pid: pid, verifyBefore: verifyTargetStillPinned,
                markSent: markSent)
            }))
      } else if command.operation == "send-key" {
        let spec = try resolveTerminalKey(command.target!)
        try postTerminalKey(spec, pid: pid, verifyBefore: verifyTargetStillPinned) {
          inputMayHaveBeenSent = true
        }
      } else {
        let validText = try validateSendText(command.text!)
        if command.allowClipboard {
          let pasteItem = try findMenuItem(app, path: ["Edit", "Paste"])
          try withPasteClipboard(validText) { checkOwnership in
            try verifyTargetStillPinned()
            try checkOwnership()
            try pressEnabled(pasteItem, label: "Edit -> Paste") { inputMayHaveBeenSent = true }
            settle(0.15)
          }
        } else {
          try postUnicodeString(
            validText, pid: pid, verifyBefore: verifyTargetStillPinned,
            verifyEach: verifyPaneFocus
          ) {
            inputMayHaveBeenSent = true
          }
        }
        if command.submit {
          try postTerminalKey(
            namedTerminalKeys["enter"]!, pid: pid, verifyBefore: verifyTargetStillPinned
          ) {
            inputMayHaveBeenSent = true
          }
        }
      }
    } catch {
      var stopped: [String: Any] = [
        "operation": command.operation,
        "status": "stopped",
        "pid": pid,
        "observedAt": nowISO(),
        "error": String(describing: error),
        "inputMayHaveBeenSent": inputMayHaveBeenSent,
        "next": (error as? GuidedError)?.next
          ?? (inputMayHaveBeenSent
            ? "Read the target pane before retrying; input may already have reached the terminal."
            : "Nothing was sent. Inspect the target pane before retrying.")
          ,
      ]
      if let text = prompt ?? command.text, !command.allowClipboard {
        // prompt ends its message with one extra space, which is not part of the text.
        let length =
          try prompt == nil
          ? validateSendText(text).unicodeScalars.count : text.unicodeScalars.count
        stopped["typed"] = ["characters": min(typedCharacterCount, length), "of": length]
      }
      if let restoration = clipboardRestoration { stopped["clipboardRestoration"] = restoration }
      try emit(stopped)
      return 1
    }

    // The input has been delivered. Nothing below may turn that into a failure: the user
    // is free to switch away, and the command itself may close the pane.
    settle(0.2)
    // Compare the text itself: clearing or replacing characters can leave the count unchanged.
    var afterText = liveAttr(targetPane.textArea, kAXValueAttribute) as? String
    let changeDeadline = Date().addingTimeInterval(0.8)
    while afterText == beforeText, Date() < changeDeadline {
      settle(0.1)
      afterText = liveAttr(targetPane.textArea, kAXValueAttribute) as? String
    }
    let afterChars =
      (liveAttr(targetPane.textArea, kAXNumberOfCharactersAttribute) as? NSNumber)?.intValue ?? 0
    let afterLine =
      (liveAttr(targetPane.textArea, kAXInsertionPointLineNumberAttribute) as? NSNumber)
      .map { $0.intValue + 1 }
    var payload: [String: Any] = [
      "operation": command.operation,
      "status": "ok",
      "pid": pid,
      "observedAt": nowISO(),
      "window": window.summary(tabCount: tabs.count, paneCount: panes.count),
      "tab": activeTab.receipt,
      "pane": targetPane.receipt(),
      "inputMayHaveBeenSent": inputMayHaveBeenSent,
      "delivery": [
        "method": command.operation == "send-key"
          ? "cg-key-event"
          : command.allowClipboard ? "clipboard-paste" : "cg-unicode-events",
        "submit": command.submit,
        "characterCountBefore": beforeChars,
        "characterCountAfter": afterChars,
        "cursorLineBefore": beforeLine as Any? ?? NSNull(),
        "cursorLineAfter": afterLine as Any? ?? NSNull(),
        "bufferChanged": afterText != beforeText || afterLine != beforeLine,
      ],
    ]
    if let requested = command.target { payload["requested"] = requested }
    if let prompt, let promptDelivery {
      payload["prompt"] = [
        "from": command.promptSender as Any? ?? NSNull(),
        "message": prompt,
        "outcome": promptDelivery.outcome.rawValue,
        "boxBefore": promptDelivery.boxBefore,
        "boxAfter": promptDelivery.boxAfter as Any? ?? NSNull(),
      ]
    }
    if let restoration = clipboardRestoration { payload["clipboardRestoration"] = restoration }
    try emit(payload)
    return 0
  }

  throw Failure(description: "Unhandled command: \(command.operation)")
}

// MARK: - Command entry point
do {
  let rawArgs = Array(CommandLine.arguments.dropFirst())
  let command = try parseNativeArguments(rawArgs)
  let exitCode = try executeCommand(command)
  fflush(stdout)
  exit(exitCode)
} catch let access as ITermAXAccessFailure {
  let op = CommandLine.arguments.dropFirst().first { !$0.hasPrefix("--interaction=") } ?? "unknown"
  let receipt: [String: Any] = [
    "operation": op,
    "status": "stopped",
    "accessStatus": access.probe.accessStatus,
    "accessibilityProbe": access.probe.receipt,
    "error": access.description,
    "next": access.probe.next,
  ]
  try? emit(receipt)
  fflush(stdout)
  exit(access.probe.exitCode)
} catch {
  // A command that failed did not move the user where they asked to go, so undo its part.
  sharedFocus?.handBack(afterFailure: true)
  let op = CommandLine.arguments.dropFirst().first { !$0.hasPrefix("--interaction=") } ?? "unknown"
  var receipt: [String: Any] = [
    "operation": op,
    "status": "stopped",
    "error": String(describing: error),
    "next":
      "Inspect iTerm2 state with inspect or inspect --ui before retrying; no input is replayed automatically.",
  ]
  if ["send", "send-key", "prompt"].contains(op) {
    receipt["inputMayHaveBeenSent"] = inputMayHaveBeenSent
  }
  if let guided = error as? GuidedError {
    receipt["next"] = guided.next
  } else if let observation = afterErrorObservation() {
    receipt["observation"] = observation
  }
  try? emit(receipt)
  fflush(stdout)
  exit(1)
}
