import ApplicationServices
import Foundation

// Prompting a coding agent that is running in a pane.
//
// Observed in Claude Code: the prompt box is a rule, a line starting with ❯, indented
// continuation lines, then another rule, with the terminal cursor inside. Questions such as
// "Trust this folder?" also mark the selected answer with ❯ and hold the cursor, so the
// marker alone proves nothing: Return there would answer the question.

struct PromptBox: Equatable {
  // 1-based buffer lines between the two rules.
  let lines: ClosedRange<Int>
  let text: String
  let cursorAtStart: Bool

  var holdsDraft: Bool { !text.isEmpty && !cursorAtStart }
  // Greyed-out hints read exactly like typed text, but leave the cursor in front of them.
  // So does a draft whose author moved the cursor home, which typing one character settles.
  var mayBeHint: Bool { !text.isEmpty && cursorAtStart }
}

struct NoPromptBox: GuidedError {
  let pane: String
  var seesCursor = true
  var description: String {
    "Pane \(pane) shows no agent prompt box \(seesCursor ? "with the cursor in it" : "ready for input"). It may be asking a question, running something else or not be an agent. Nothing was typed"
  }
  var next: String {
    "Read the pane. If the agent is asking a question, leave the answer to the user. For a shell, use send."
  }
}

struct DraftInPromptBox: GuidedError {
  var tested = false
  var description: String {
    "The prompt box already holds text, which may be the user's draft. \(tested ? "One character was typed to find out and taken back out, so the text is" : "It was left") as it was and nothing was submitted"
  }
  var next: String {
    "Ask the user to send or clear their draft, or rerun once the prompt box is empty."
  }
}

struct PromptBoxNotTyping: GuidedError {
  var description: String {
    "The prompt box did not change when one character was typed, so it was taken back out and nothing was submitted. Claude Code may be in vim's normal mode, where letters are commands"
  }
  var next: String {
    "Read the pane, then ask the user to make the prompt box ready for typing. Do not send keys to change its mode."
  }
}

struct PromptNotShown: GuidedError {
  var description: String {
    "The prompt box does not show exactly the message that was typed, so Return was not pressed"
  }
  var next: String {
    "Read the pane: some or all of the message is still in the prompt box. Let the user check it before anything is submitted or cleared."
  }
}

struct PromptStillInBox: GuidedError {
  var description: String {
    "Return was pressed, but the message is still in the prompt box and was not submitted"
  }
  var next: String { "Read the pane before pressing Return again; do not retype the message." }
}

// MARK: - Message

let defaultPromptSender = "another agent"
// Starts a new line in the prompt box, where Return would submit half a message.
let promptNewline = KeySpec(
  name: "ctrl-j", keyCode: 38, modifiers: .maskControl, character: "\n")

func validatePromptSender(_ raw: String) throws -> String {
  try require(
    raw.unicodeScalars.count >= 1 && raw.unicodeScalars.count <= 60
      && raw.trimmingCharacters(in: .whitespacesAndNewlines) == raw
      && !raw.unicodeScalars.contains {
        $0.value < 32 || (127...159).contains($0.value) || $0 == "[" || $0 == "]"
      },
    "--from must be 1 to 60 characters without brackets, control characters or surrounding whitespace"
  )
  return raw
}

func validatePromptText(_ raw: String) throws -> String {
  let text = try validateSendText(raw).trimmingCharacters(in: .whitespacesAndNewlines)
  try require(!text.isEmpty, "prompt requires text other than whitespace")
  try require(
    !text.contains("\t"), "prompt text cannot contain tabs, which agents treat as a command")
  return text
}

// A prompt arrives looking as if the user typed it, so it says otherwise. Leading with the
// label also keeps text such as /clear or !command from being run as one.
func labelledPrompt(_ text: String, from sender: String) -> String {
  "[Automated message from \(sender) via iterm-ax, not typed by the user] \(text)"
}

// Without a label, text can be the first thing in the box, where these characters start a
// command, a shell line or a file search and these words close the agent.
let agentCommandStarts = Set<Character>(["/", "!", "#", "&", "?", "@", ":", "\\"])
let agentCommandWords = Set(["exit", "quit"])

func validateUnlabelledPrompt(_ text: String) throws {
  try require(
    !(text.first.map(agentCommandStarts.contains) ?? true)
      && !agentCommandWords.contains(text.lowercased()),
    "--no-label text cannot start with / ! # & ? @ : or \\, or be only exit or quit, because the agent would run it as a command"
  )
}

// MARK: - Reading the prompt box

// Agents wrap and pad what they show, so only the visible characters are compared.
func agentText(_ value: String) -> String {
  var kept = String.UnicodeScalarView()
  for scalar in value.unicodeScalars
  where scalar.value != 0 && scalar.value != 0xFE0F
    && !CharacterSet.whitespacesAndNewlines.contains(scalar)
  {
    kept.append(scalar)
  }
  return String(kept)
}

func isPromptRule(_ line: String) -> Bool {
  let text = agentText(line)
  return text.hasPrefix(String(repeating: "─", count: 10)) && text.hasSuffix("─")
}

let promptMarker: Character = "❯"

func startsWithPromptMarker(_ line: String) -> Bool {
  guard line.first == promptMarker else { return false }
  guard let next = line.dropFirst().unicodeScalars.first else { return true }
  return next.value == 0 || CharacterSet.whitespaces.contains(next)
}

func shownText(_ line: Substring) -> String {
  line.replacingOccurrences(of: "\0", with: "").trimmingCharacters(in: .whitespacesAndNewlines)
}

// cursorOffset counts UTF-16 units in rawText; nil when the user has text selected.
func findPromptBox(rawText: String, cursorLine: Int, cursorOffset: Int?) -> PromptBox? {
  let lines = rawText.components(separatedBy: "\n")
  let cursor = cursorLine - 1
  guard lines.indices.contains(cursor), !isPromptRule(lines[cursor]),
    let above = lines[..<cursor].lastIndex(where: isPromptRule),
    let below = lines[cursor...].firstIndex(where: isPromptRule)
  else { return nil }
  let first = above + 1
  let body = lines[first..<below]
  guard startsWithPromptMarker(lines[first]),
    body.dropFirst().allSatisfy({ $0.hasPrefix("  ") || agentText($0).isEmpty })
  else { return nil }

  var shown = body.map { shownText(Substring($0)) }
  shown[0] = shownText(lines[first].dropFirst())
  var cursorAtStart = false
  if let cursorOffset, cursor == first {
    let start = lines[..<first].reduce(0) { $0 + $1.utf16.count + 1 }
    let column = min(max(cursorOffset - start, 0), lines[first].utf16.count)
    let typed = String(decoding: Array(lines[first].utf16.prefix(column)), as: UTF16.self)
    cursorAtStart = agentText(String(typed.dropFirst())).isEmpty
  }
  return PromptBox(
    lines: (first + 1)...below,
    text: shown.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines),
    cursorAtStart: cursorAtStart)
}

// AppleScript gives the text of a pane but not its cursor, so this accepts only the last thing
// on screen, with room for the agent's status lines under it: a box further up is left over
// from earlier, and a question below the box would take the input.
// Without the cursor a hint and a draft look the same, so any text may be either until one
// typed character settles it.
func findPromptBoxWithoutCursor(rawText: String) -> PromptBox? {
  let lines = rawText.components(separatedBy: "\n")
  guard let below = lines.lastIndex(where: isPromptRule), lines.count - below <= 11,
    let above = lines[..<below].lastIndex(where: isPromptRule), above + 1 < below,
    !lines[(below + 1)...].contains(where: { shownText($0[...]).first == promptMarker })
  else { return nil }
  return findPromptBox(rawText: rawText, cursorLine: above + 2, cursorOffset: 0)
}

func readPromptBox(_ textArea: AXUIElement) -> (rawText: String, box: PromptBox?) {
  let values = liveAttrs(
    textArea,
    [kAXValueAttribute, kAXInsertionPointLineNumberAttribute, kAXSelectedTextRangeAttribute])
  guard let rawText = values[0] as? String, let line = (values[1] as? NSNumber)?.intValue
  else { return ("", nil) }
  var cursorOffset: Int?
  if let selection = values[2] as CFTypeRef?, CFGetTypeID(selection) == AXValueGetTypeID() {
    var range = CFRange()
    if AXValueGetValue(selection as! AXValue, .cfRange, &range), range.length == 0 {
      cursorOffset = range.location
    }
  }
  return (
    rawText, findPromptBox(rawText: rawText, cursorLine: line + 1, cursorOffset: cursorOffset)
  )
}

// MARK: - What became of the message

enum PromptOutcome: String { case started, queued, unconfirmed }

enum PromptSighting: Equatable {
  case inBox
  case submitted(PromptOutcome)
  // Mid-redraw, or a question has replaced the prompt box.
  case unclear
}

struct SubmittedCopies: Equatable {
  var count = 0
  var latestIsQueued = false
}

// The transcript above the prompt box repeats each submitted message after the same marker.
// It renders Markdown, so only letters and digits can be relied on to match.
func submittedCopies(rawText: String, box: PromptBox, message: String) -> SubmittedCopies {
  func words(_ value: String) -> String {
    String(
      String.UnicodeScalarView(value.unicodeScalars.filter(CharacterSet.alphanumerics.contains)))
  }
  func continues(_ line: String) -> Bool { line.hasPrefix("  ") || agentText(line).isEmpty }
  let expected = words(message)
  let transcript = rawText.components(separatedBy: "\n").prefix(box.lines.lowerBound - 2)
  var copies = SubmittedCopies()
  for start in transcript.indices where startsWithPromptMarker(transcript[start]) {
    var shown = words(transcript[start])
    var next = start + 1
    while next < transcript.endIndex, !shown.hasPrefix(expected), continues(transcript[next]) {
      shown += words(transcript[next])
      next += 1
    }
    guard shown.hasPrefix(expected) else { continue }
    copies.count += 1
    copies.latestIsQueued = transcript[next...].prefix(while: continues)
      .contains { agentText($0).hasPrefix("⎿Queued") }
  }
  return copies
}

// earlierCopies keeps an identical earlier prompt from being taken for this one.
func sightPrompt(rawText: String, box: PromptBox?, message: String, earlierCopies: Int)
  -> PromptSighting
{
  guard let box else { return .unclear }
  if agentText(box.text) == agentText(message) { return .inBox }
  guard !box.holdsDraft else { return .unclear }
  let copies = submittedCopies(rawText: rawText, box: box, message: message)
  guard copies.count > earlierCopies else { return .unclear }
  return .submitted(copies.latestIsQueued ? .queued : .started)
}

// MARK: - Delivery

struct PromptDelivery {
  let boxBefore: String
  let boxAfter: String?
  let outcome: PromptOutcome
}

// How to reach the pane: by keystrokes while it has focus, or by AppleScript while it does not.
struct PromptPane {
  let ref: String
  let seesCursor: Bool
  // The tab is not showing, so the user cannot be typing in the box.
  var hidden = false
  // How far the text that can be read may trail what the agent has drawn.
  let lag: TimeInterval
  let read: () -> (rawText: String, box: PromptBox?)
  let type: (String) throws -> Void
  let backspace: () throws -> Void
  let submit: () throws -> Void
}

// Typed to find out whether text in the box is a hint. In vim's normal mode this waits for
// another key, where a letter could delete a draft.
let promptProbe = "["

func deliverPrompt(_ message: String, to pane: PromptPane) throws -> PromptDelivery {
  var seen: (rawText: String, box: PromptBox?) = ("", nil)
  func shows(_ expected: String, within timeout: TimeInterval) -> Bool {
    waitUntil(timeout + pane.lag) {
      seen = pane.read()
      return seen.box.map { agentText($0.text) == expected } ?? false
    }
  }

  // An agent that is working redraws often, so allow a moment for a complete frame.
  _ = waitUntil(1.5) {
    seen = pane.read()
    return seen.box != nil
  }
  guard let before = seen.box else {
    throw NoPromptBox(pane: pane.ref, seesCursor: pane.seesCursor)
  }
  let draft = agentText(before.text)
  if !pane.seesCursor, !pane.hidden, !draft.isEmpty { throw NeedsShowing(block: .textInBox) }
  if before.holdsDraft { throw DraftInPromptBox() }
  let earlierCopies = submittedCopies(rawText: seen.rawText, box: before, message: message).count

  // The space ends any @file or \ at the end of the message, where Return would pick a
  // suggestion or start a new line instead of submitting.
  var remaining = Substring(message + " ")
  if before.mayBeHint || !pane.seesCursor {
    // A hint disappears at the first character. A draft takes it in, so take it back out.
    // Without the cursor, this also proves that the box is what receives the input.
    let first = String(remaining.first!)
    // The test character can be swapped for the message only where the user cannot be typing.
    let typed = pane.hidden ? promptProbe : first
    if !draft.isEmpty, typed != promptProbe { throw DraftInPromptBox() }
    let expected = agentText(typed)
    if draft == expected { throw DraftInPromptBox() }
    try pane.type(typed)
    var shown: String?
    var changed: Date?
    _ = waitUntil(1 + pane.lag) {
      seen = pane.read()
      let now = seen.box.map { agentText($0.text) }
      if now != shown { changed = nil }
      shown = now
      if now == expected { return true }
      // Other new text means a draft, once it is not a screen caught halfway through drawing.
      guard now != nil, now != draft else { return false }
      if changed == nil { changed = Date() }
      return Date().timeIntervalSince(changed!) >= 0.3
    }
    if shown != expected {
      // While the tab is showing, anything unexpected may be the user's typing, which a
      // backspace would damage. While it is hidden, a backspace undoes exactly one character
      // even if it was typed out of sight or taken as a command.
      guard pane.hidden || shown == expected + draft else { throw PromptNotShown() }
      try pane.backspace()
      guard shows(draft, within: 1) else { throw PromptNotShown() }
      typedCharacterCount = 0
      if shown == draft { throw PromptBoxNotTyping() }
      throw DraftInPromptBox(tested: true)
    }
    if typed == first {
      remaining.removeFirst()
    } else {
      try pane.backspace()
      let cleared = waitUntil(1 + pane.lag) {
        seen = pane.read()
        return seen.box.map { agentText($0.text) != expected } ?? false
      }
      guard cleared else { throw PromptNotShown() }
      typedCharacterCount = 0
    }
  }
  try pane.type(String(remaining))
  guard shows(agentText(message), within: 2) else { throw PromptNotShown() }
  try pane.submit()

  // Believe a result only once it has held still, because a message can pass through the
  // queue on its way to an idle agent.
  let deadline = Date().addingTimeInterval(3 + pane.lag)
  var latest = PromptSighting.unclear
  var since = Date()
  while Date() < deadline {
    settle(0.1)
    seen = pane.read()
    let sighting = sightPrompt(
      rawText: seen.rawText, box: seen.box, message: message, earlierCopies: earlierCopies)
    if sighting != latest {
      latest = sighting
      since = Date()
    }
    if case .submitted = latest, Date().timeIntervalSince(since) >= 0.5 { break }
    // The user is back, so stop holding their focus just to watch.
    if sharedFocus?.userIntervened == true { break }
  }
  var outcome = PromptOutcome.unconfirmed
  switch latest {
  case .inBox where sharedFocus?.userIntervened != true: throw PromptStillInBox()
  case .submitted(let result): outcome = result
  default: break
  }
  return PromptDelivery(
    boxBefore: before.mayBeHint ? "hint" : "empty", boxAfter: seen.box?.text, outcome: outcome)
}
