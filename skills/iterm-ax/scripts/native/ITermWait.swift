import AppKit
import Darwin

// Waiting until a pane needs someone again: its command finished, or its agent stopped or
// asked something. Reads through AppleScript and macOS only, so nothing is shown or focused.
//
// No single signal answers this. iTerm2's "is processing" means only that the pane was drawn
// to in the last two seconds: it is off during a silent command and on while the user types.
// The program in front and the terminal's line mode settle it for a shell, and what the
// screen shows once drawing stops settles it for an agent.

let defaultWaitSeconds = 60
let waitHold: TimeInterval = 1.5
let waitInterval: TimeInterval = 0.5

enum WaitOutcome: String {
  case finished, idle, question, closed
  case timedOut = "timed-out"
}

struct PaneNeedsId: GuidedError {
  let tab: String
  let window: String
  let count: Int
  var description: String {
    "\(tab) has \(count) split panes, and iTerm2 does not say which program belongs to which position on screen"
  }
  var next: String {
    "Run tabs --processes --window=\(window), then rerun with --pane=p:<id> for the pane you want."
  }
}

struct NoTerminal: GuidedError {
  let ref: String
  var description: String { "Pane \(ref) has no terminal of its own, so what it is running is not known" }
  var next: String { "Read the pane instead. Panes shown through tmux integration work this way." }
}

// MARK: - A shell

struct TerminalProcess: Equatable {
  let pid: pid_t
  let parent: pid_t
  let group: pid_t
  let name: String
}

func frontProcess(_ processes: [TerminalProcess], front: pid_t) -> TerminalProcess? {
  let group = processes.filter { $0.group == front }
  // The process that started a pipeline can finish first, so fall back to the oldest left.
  return group.first { $0.pid == front } ?? group.min { $0.pid < $1.pid }
}

// Each command gets its own group, so a terminal's own shell is in front only between them.
// A shell further down may be a script that is running something else in its own group.
func shellHoldsTerminal(_ processes: [TerminalProcess], front: pid_t) -> Bool {
  guard let lead = frontProcess(processes, front: front), shellNames.contains(lead.name) else {
    return false
  }
  let parent = processes.first { $0.pid == lead.parent }
  return parent == nil || parent?.name == "login"
    || processes.filter { $0.group == front }.count == 1
}

func terminalProcesses(_ device: dev_t) -> (processes: [TerminalProcess], front: pid_t)? {
  var pids = [pid_t](repeating: 0, count: 1024)
  let bytes = proc_listpids(
    UInt32(PROC_TTY_ONLY), UInt32(bitPattern: device), &pids,
    Int32(pids.count * MemoryLayout<pid_t>.stride))
  guard bytes > 0 else { return nil }
  var processes: [TerminalProcess] = []
  var front: pid_t?
  for pid in pids.prefix(Int(bytes) / MemoryLayout<pid_t>.stride) where pid > 0 {
    var brief = proc_bsdshortinfo()
    let briefSize = Int32(MemoryLayout<proc_bsdshortinfo>.size)
    if proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &brief, briefSize) == briefSize {
      let name = withUnsafeBytes(of: brief.pbsi_comm) {
        String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self)
      }
      processes.append(
        TerminalProcess(
          pid: pid, parent: pid_t(brief.pbsi_ppid), group: pid_t(brief.pbsi_pgid), name: name))
    }
    // Every process on a terminal knows which group is in front, but macOS tells only
    // about this user's own.
    var full = proc_bsdinfo()
    let fullSize = Int32(MemoryLayout<proc_bsdinfo>.size)
    if front == nil, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &full, fullSize) == fullSize,
      full.e_tpgid > 0
    {
      front = pid_t(full.e_tpgid)
    }
  }
  return front.map { (processes, $0) }
}

struct TerminalState {
  let front: TerminalProcess?
  // A shell reading a command edits the line itself. While it runs one, even a builtin such
  // as read, it hands line editing back to the terminal.
  let shellAtPrompt: Bool
}

func isTerminalDevice(_ path: String) -> Bool {
  path.range(of: "^/dev/ttys[0-9]+$", options: .regularExpression) != nil
}

// Opened for its settings only: nothing is read from it or written to it.
func terminalState(_ path: String) -> TerminalState? {
  guard isTerminalDevice(path) else { return nil }
  let file = open(path, O_RDONLY | O_NONBLOCK | O_NOCTTY)
  guard file >= 0 else { return nil }
  defer { close(file) }
  var info = stat()
  var mode = termios()
  guard fstat(file, &info) == 0, tcgetattr(file, &mode) == 0,
    let (processes, front) = terminalProcesses(info.st_rdev)
  else { return nil }
  return TerminalState(
    front: frontProcess(processes, front: front),
    shellAtPrompt: mode.c_lflag & tcflag_t(ICANON) == 0
      && shellHoldsTerminal(processes, front: front))
}

// MARK: - An agent

// Only what Claude Code was seen to show: a rule, then answers with ❯ on one. They are
// numbered, except when it asks whether to trust a folder, which shows an indented ❯ and says
// how to cancel. A message in the transcript can look like the first, but has no rule above it
// or a reply below it, and starts at the edge, unlike the second.
func showsAgentQuestion(_ rawText: String) -> Bool {
  let lines = rawText.components(separatedBy: "\n").suffix(60)
  func isAnswer(_ index: Int) -> Bool {
    let text = shownText(lines[index][...])
    if text.range(of: "^❯\\s+[0-9]+\\.\\s", options: .regularExpression) != nil { return true }
    guard text.hasPrefix("❯ "), lines[index].first == " " else { return false }
    // A narrow pane can wrap the hint.
    return lines[index...].map { shownText($0[...]) }.joined(separator: " ").lowercased()
      .contains("esc to cancel")
  }
  guard let selected = lines.indices.last(where: isAnswer),
    let rule = lines[..<selected].lastIndex(where: isPromptRule)
  else { return false }
  return !lines[rule...].contains { shownText($0[...]).hasPrefix("⏺") }
}

// What a screen that has stopped changing says, or nil when nothing on it is recognised.
func judgeAgentScreen(_ rawText: String) -> WaitOutcome? {
  guard let box = findPromptBoxWithoutCursor(rawText: rawText) else {
    return showsAgentQuestion(rawText) ? .question : nil
  }
  // Covers an agent set to show no moving parts while it works.
  let status = rawText.components(separatedBy: "\n").dropFirst(box.lines.upperBound)
  return status.contains { $0.contains("esc to interrupt") } ? nil : .idle
}

func judgePane(shellAtPrompt: Bool, frontIsShell: Bool, drawing: Bool, screen: () throws -> String)
  rethrows -> WaitOutcome?
{
  if shellAtPrompt { return .finished }
  if frontIsShell || drawing { return nil }
  return judgeAgentScreen(try screen())
}

// MARK: - Waiting

// An outcome counts once it has held still: text sent a moment ago may not have started
// anything yet, and an agent passes through its empty prompt box between steps.
func waitForOutcome(
  timeout: TimeInterval, hold: TimeInterval, now: () -> TimeInterval, pause: () throws -> Void,
  look: () throws -> WaitOutcome?
) throws -> (outcome: WaitOutcome, waited: TimeInterval) {
  let started = now()
  var held: (outcome: WaitOutcome, since: TimeInterval)?
  while true {
    let seen = try look()
    let time = now()
    if let seen {
      if held?.outcome != seen { held = (seen, time) }
      if let held, time - held.since >= hold { return (seen, time - started) }
    } else {
      held = nil
    }
    // Something already holding is worth the moment it takes to be sure.
    if time - started >= timeout + (held == nil ? 0 : hold) {
      return (.timedOut, time - started)
    }
    try pause()
  }
}

let missingObjectCodes = Set([Int(errAENoSuchObject), Int(errAEIllegalIndex)])

final class PaneWatch {
  private let id: String
  private var window: Int
  private var tab: Int
  private var screen: String?
  private var unanswered = 0
  private(set) var front: TerminalProcess?

  init(_ target: ScriptedTarget, id: String) {
    self.id = id
    window = target.windowId
    tab = target.tab.index
  }

  private var place: [NSAppleEventDescriptor] {
    [scriptInteger(window), scriptInteger(tab), scriptText(id)]
  }

  func look() throws -> WaitOutcome? {
    do {
      let outcome = try lookOnce()
      unanswered = 0
      return outcome
    } catch let failure as ScriptFailure {
      unanswered += 1
      // iTerm2 can be busy for a moment. Permission taken away, or iTerm2 gone, is final.
      let final = [Int(errAEEventNotPermitted), Int(procNotFound)].contains(failure.code)
      guard !final, unanswered < 5 else {
        throw PaneNotReached(
          ref: paneIdPrefix + id,
          block: failure.code == Int(errAEEventNotPermitted) ? .permission : .noAnswer(failure.code))
      }
      return nil
    }
  }

  private func lookOnce() throws -> WaitOutcome? {
    let answer: [NSAppleEventDescriptor]
    do { answer = try askITerm("lookpane", place, answers: 2) } catch let failure as ScriptFailure
      where missingObjectCodes.contains(failure.code)
    {
      // Closing a tab renumbers the ones after it, and the user can move a pane elsewhere.
      let found = try askITerm("findpane", [scriptText(id)], answers: 2)
      (window, tab) = (Int(found[0].int32Value), Int(found[1].int32Value))
      screen = nil
      return window == 0 ? .closed : nil
    }
    let device = answer[0].stringValue ?? ""
    guard isTerminalDevice(device) else { throw NoTerminal(ref: paneIdPrefix + id) }
    let drawing = answer[1].booleanValue
    if drawing { screen = nil }
    guard let state = terminalState(device) else { return nil }
    front = state.front
    return try judgePane(
      shellAtPrompt: state.shellAtPrompt,
      frontIsShell: state.front.map { shellNames.contains($0.name) } ?? true, drawing: drawing
    ) {
      // A long history is slow to fetch and cannot change without drawing, so once is enough.
      if let screen { return screen }
      let text = trimScriptedText(
        try askITerm("readpane", place, answers: 5)[0].stringValue ?? "")
      screen = text
      return text
    }
  }
}

func waitReceipt(_ command: NativeCommand, app: AXUIElement, pid: pid_t) throws -> [String: Any] {
  guard var target = try withoutShowing(command, app: app, pid: pid, { $0 }) else {
    throw Failure(description: "The pane to wait for was not found")
  }
  let id = target.chosen[0]
  let watch = PaneWatch(target, id: id)
  let timeout = command.waitSeconds ?? defaultWaitSeconds
  let (outcome, waited) = try waitForOutcome(
    timeout: TimeInterval(timeout), hold: waitHold,
    now: { ProcessInfo.processInfo.systemUptime },
    pause: {
      settle(waitInterval)
      try require(!interrupted, "Interrupted while waiting; nothing was changed")
    }, look: watch.look)

  // Titles change and tabs move during a long wait, so say where the pane is now.
  var byId = command
  (byId.windowRef, byId.tabRef, byId.paneRef) = (nil, nil, paneIdPrefix + id)
  if outcome != .closed, let now = try? withoutShowing(byId, app: app, pid: pid, { $0 }) {
    target = now
  }
  return [
    "operation": "wait",
    "status": "ok",
    "pid": pid,
    "observedAt": ISO8601DateFormatter().string(from: Date()),
    "window": target.windowSummary,
    "tab": target.tab.receipt,
    "pane": ["ref": paneIdPrefix + id],
    "wait": [
      "outcome": outcome.rawValue,
      "waitedSeconds": Int(waited.rounded()),
      "timeoutSeconds": timeout,
      "frontPid": (outcome == .closed ? nil : watch.front?.pid) as Any? ?? NSNull(),
      "shellInFront": watch.front.map { shellNames.contains($0.name) } ?? false,
    ],
  ]
}
