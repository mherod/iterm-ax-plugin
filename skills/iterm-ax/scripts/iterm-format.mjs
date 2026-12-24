// Pure CLI parsing and output rendering. Plain text treats all UI/terminal strings as untrusted.

import { foregroundCommands } from "./iterm-interaction.mjs";
import { isPaneId } from "./iterm-output.mjs";
import { describeSession } from "./iterm-programs.mjs";
import { compactUIObservation, formatUIObservation } from "./iterm-ui.mjs";

const formats = new Set(["text", "json", "full-json"]);
export const DEFAULT_WAIT_SECONDS = 60;
const passThroughFlags = new Set(["--help", "--request"]);
export const NAMED_KEYS = new Set([
  "enter",
  "tab",
  "escape",
  "backspace",
  "delete",
  "space",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "page-up",
  "page-down",
  "ctrl-c",
  "ctrl-d",
  "ctrl-z",
  "ctrl-l",
  "ctrl-a",
  "ctrl-e",
  "ctrl-u",
  "ctrl-k",
  "ctrl-w",
  "ctrl-r",
]);

const bareCommands = new Set([
  "permissions",
  "inspect",
  "windows",
  "tabs",
  "panes",
  "read",
  "send",
  "prompt",
  "wait",
  "new-window",
  "new-tab",
  "--help",
]);
const targetCommands = new Set([
  "switch-window",
  "switch-tab",
  "focus-pane",
  "search",
  "scroll",
  "send-key",
  "split",
]);

function usageError(message) {
  const error = new Error(
    `${message}. Use --format=text, --format=json, or --format=full-json; put literal flag-like arguments after --.`
  );
  error.exitCode = 2;
  return error;
}

function validRef(value, label) {
  if (
    typeof value !== "string" ||
    value === "" ||
    value.trim() !== value ||
    Array.from(value).length > 200 ||
    /[\x00-\x1f\x7f-\x9f]/.test(value)
  ) {
    throw usageError(
      `${label} requires 1 to 200 characters without control characters or surrounding whitespace`
    );
  }
  return value;
}

function validPaneRef(value) {
  if (
    typeof value !== "string" ||
    !(/^p[1-9]\d*$/.test(value) || isPaneId(value))
  )
    throw usageError(
      "Pane reference must look like p1, p2, ... or p:<id> as listed by panes"
    );
  return value;
}

const paneIdCommands = new Set([
  "read",
  "search",
  "send",
  "send-key",
  "prompt",
  "wait",
]);

function parseIntInRange(raw, flag, min, max) {
  if (!/^(?:0|[1-9]\d*)$/.test(raw))
    throw usageError(
      `${flag} must be a canonical integer from ${min} to ${max}`
    );
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw usageError(`${flag} must be an integer from ${min} to ${max}`);
  return value;
}

export function validateSendText(raw) {
  if (typeof raw !== "string") throw usageError("--text requires a string");
  const normalized = raw.replace(/\r\n?/g, "\n");
  const chars = Array.from(normalized);
  if (chars.length < 1 || chars.length > 4000)
    throw usageError("--text must contain 1 to 4000 characters");
  for (const ch of chars) {
    const code = ch.codePointAt(0);
    if (code === 10 || code === 9) continue;
    if (code < 32 || (code >= 127 && code <= 159))
      throw usageError(
        "--text cannot contain control characters other than newline and tab; use send-key"
      );
  }
  return normalized;
}

function validSender(value) {
  if (Array.from(validRef(value, "--from")).length > 60 || /[[\]]/.test(value))
    throw usageError("--from accepts at most 60 characters without brackets");
  return value;
}

function validatePromptText(text) {
  if (text === undefined) throw usageError("prompt requires --text=TEXT");
  if (text.trim() === "")
    throw usageError("prompt requires text other than whitespace");
  if (text.trim().includes("\t"))
    throw usageError(
      "prompt text cannot contain tabs, which agents treat as a command"
    );
}

function validateUnlabelledPrompt(text) {
  if (/^([/!#&?@:\\]|(exit|quit)$)/i.test(text.trim()))
    throw usageError(
      "--no-label text cannot start with / ! # & ? @ : or \\, or be only exit or quit, because the agent would run it as a command"
    );
}

export function parseCLI(argv) {
  if (
    !Array.isArray(argv) ||
    argv.some((argument) => typeof argument !== "string")
  )
    throw usageError("Arguments must be strings");
  const args = [];
  let format = "text",
    formatSeen = false;
  let interaction = "background",
    interactionSeen = false;
  let lockTimeout, windowRef, tabRef, paneRef, match;
  let processes = false;
  let visible = false,
    tail,
    fromLine,
    toLine;
  let allPanes = false,
    ignoreCase = false,
    contextLines,
    searchLimit,
    pages;
  let text,
    from,
    unlabelled = false,
    timeout,
    submit = false,
    allowClipboard = false;
  const uiOptions = {};
  const uiSeen = new Set();
  let limitSeen = false;
  let rawLimitValue;
  let literal = false;

  try {
    for (let index = 0; index < argv.length; index += 1) {
      const argument = argv[index];
      if (literal) {
        args.push(argument);
        continue;
      }
      if (argument === "--") {
        literal = true;
        continue;
      }
      if (argument.startsWith("--format=")) {
        if (formatSeen) throw usageError("Specify --format only once");
        const requested = argument.slice("--format=".length);
        if (!formats.has(requested))
          throw usageError(
            `Unknown output format ${JSON.stringify(requested)}`
          );
        format = requested;
        formatSeen = true;
        continue;
      }
      if (
        argument === "--interaction" ||
        argument.startsWith("--interaction=")
      ) {
        if (interactionSeen)
          throw usageError("Specify --interaction only once");
        const requested =
          argument === "--interaction"
            ? argv[++index]
            : argument.slice("--interaction=".length);
        if (!["background", "foreground"].includes(requested))
          throw usageError("--interaction must be background or foreground");
        interaction = requested;
        interactionSeen = true;
        continue;
      }
      if (argument.startsWith("--lock-timeout=")) {
        if (lockTimeout !== undefined)
          throw usageError("Specify --lock-timeout only once");
        lockTimeout = parseIntInRange(
          argument.slice("--lock-timeout=".length),
          "--lock-timeout",
          0,
          120
        );
        continue;
      }
      if (argument.startsWith("--window=")) {
        if (windowRef !== undefined)
          throw usageError("Specify --window only once");
        windowRef = validRef(argument.slice("--window=".length), "--window");
        continue;
      }
      if (argument.startsWith("--tab=")) {
        if (tabRef !== undefined) throw usageError("Specify --tab only once");
        tabRef = validRef(argument.slice("--tab=".length), "--tab");
        continue;
      }
      if (argument.startsWith("--pane=")) {
        if (paneRef !== undefined) throw usageError("Specify --pane only once");
        paneRef = validPaneRef(argument.slice("--pane=".length));
        continue;
      }
      if (argument.startsWith("--match=")) {
        if (match !== undefined) throw usageError("Specify --match only once");
        match = validRef(argument.slice("--match=".length), "--match");
        continue;
      }
      if (argument === "--processes") {
        if (processes) throw usageError("Specify --processes only once");
        processes = true;
        continue;
      }
      if (argument === "--ui") {
        if (uiSeen.has("ui")) throw usageError("Specify --ui only once");
        uiSeen.add("ui");
        uiOptions.ui = true;
        continue;
      }
      if (argument.startsWith("--filter=")) {
        if (uiSeen.has("filter"))
          throw usageError("Specify --filter only once");
        const value = argument.slice("--filter=".length);
        if (
          Array.from(value).length > 200 ||
          /[\x00-\x1f\x7f-\x9f]/.test(value)
        )
          throw usageError(
            "--filter accepts at most 200 characters without control characters"
          );
        uiSeen.add("filter");
        uiOptions.filter = value;
        continue;
      }
      if (argument.startsWith("--depth=")) {
        if (uiSeen.has("depth")) throw usageError("Specify --depth only once");
        uiSeen.add("depth");
        uiOptions.depth = parseIntInRange(
          argument.slice("--depth=".length),
          "--depth",
          0,
          40
        );
        continue;
      }
      if (argument.startsWith("--limit=")) {
        if (limitSeen) throw usageError("Specify --limit only once");
        limitSeen = true;
        rawLimitValue = argument.slice("--limit=".length);
        continue;
      }
      if (argument === "--visible") {
        if (visible) throw usageError("Specify --visible only once");
        visible = true;
        continue;
      }
      if (argument.startsWith("--tail=")) {
        if (tail !== undefined) throw usageError("Specify --tail only once");
        tail = parseIntInRange(
          argument.slice("--tail=".length),
          "--tail",
          1,
          5000
        );
        continue;
      }
      if (argument.startsWith("--from-line=")) {
        if (fromLine !== undefined)
          throw usageError("Specify --from-line only once");
        fromLine = parseIntInRange(
          argument.slice("--from-line=".length),
          "--from-line",
          1,
          1_000_000
        );
        continue;
      }
      if (argument.startsWith("--to-line=")) {
        if (toLine !== undefined)
          throw usageError("Specify --to-line only once");
        toLine = parseIntInRange(
          argument.slice("--to-line=".length),
          "--to-line",
          1,
          1_000_000
        );
        continue;
      }
      if (argument === "--all-panes") {
        if (allPanes) throw usageError("Specify --all-panes only once");
        allPanes = true;
        continue;
      }
      if (argument === "--ignore-case") {
        if (ignoreCase) throw usageError("Specify --ignore-case only once");
        ignoreCase = true;
        continue;
      }
      if (argument.startsWith("--context=")) {
        if (contextLines !== undefined)
          throw usageError("Specify --context only once");
        contextLines = parseIntInRange(
          argument.slice("--context=".length),
          "--context",
          0,
          10
        );
        continue;
      }
      if (argument.startsWith("--pages=")) {
        if (pages !== undefined) throw usageError("Specify --pages only once");
        pages = parseIntInRange(
          argument.slice("--pages=".length),
          "--pages",
          1,
          20
        );
        continue;
      }
      if (argument.startsWith("--text=")) {
        if (text !== undefined) throw usageError("Specify --text only once");
        text = validateSendText(argument.slice("--text=".length));
        continue;
      }
      if (argument.startsWith("--from=")) {
        if (from !== undefined) throw usageError("Specify --from only once");
        from = validSender(argument.slice("--from=".length));
        continue;
      }
      if (argument === "--no-label") {
        if (unlabelled) throw usageError("Specify --no-label only once");
        unlabelled = true;
        continue;
      }
      if (argument.startsWith("--timeout=")) {
        if (timeout !== undefined)
          throw usageError("Specify --timeout only once");
        timeout = parseIntInRange(
          argument.slice("--timeout=".length),
          "--timeout",
          1,
          3600
        );
        continue;
      }
      if (argument === "--submit") {
        if (submit) throw usageError("Specify --submit only once");
        submit = true;
        continue;
      }
      if (argument === "--allow-clipboard") {
        if (allowClipboard)
          throw usageError("Specify --allow-clipboard only once");
        allowClipboard = true;
        continue;
      }
      if (argument.startsWith("-") && !passThroughFlags.has(argument))
        throw usageError(`Unknown option ${JSON.stringify(argument)}`);
      args.push(argument);
    }

    const op = args[0];
    if (!op) throw usageError("Missing command");
    if (op === "--help") {
      if (args.length !== 1) throw usageError("--help takes no arguments");
      return { args, format, interaction };
    }
    if (op === "permissions") {
      const validPerm =
        args.length === 1 || (args.length === 2 && args[1] === "--request");
      if (!validPerm)
        throw usageError("permissions accepts only optional --request");
    } else if (bareCommands.has(op)) {
      if (args.length !== 1)
        throw usageError(`${op} does not accept positional arguments`);
    } else if (targetCommands.has(op)) {
      if (args.length !== 2)
        throw usageError(`${op} requires one target argument`);
    } else {
      throw usageError(`Unknown command ${JSON.stringify(op)}`);
    }

    if (limitSeen) {
      if (op === "inspect" && uiSeen.has("ui")) {
        uiSeen.add("limit");
        uiOptions.limit = parseIntInRange(rawLimitValue, "--limit", 1, 500);
      } else if (op === "search") {
        searchLimit = parseIntInRange(rawLimitValue, "--limit", 1, 200);
      } else {
        throw usageError("--limit requires inspect --ui or search");
      }
    }

    if (interaction === "foreground" && !foregroundCommands.has(op))
      throw usageError(
        "--interaction=foreground requires a navigation, reading, scroll, layout or input command"
      );

    if (uiSeen.size > 0 && (op !== "inspect" || !uiSeen.has("ui")))
      throw usageError("--ui, --filter and --depth require inspect --ui");

    if (match !== undefined && op !== "tabs")
      throw usageError("--match requires tabs");
    if (processes && op !== "tabs")
      throw usageError("--processes requires tabs");
    const windowless = [
      "permissions",
      "windows",
      "switch-window",
      "new-window",
    ];
    if (windowRef !== undefined && windowless.includes(op))
      throw usageError(`${op} does not accept --window`);
    if (
      tabRef !== undefined &&
      [...windowless, "inspect", "tabs", "switch-tab", "new-tab"].includes(op)
    )
      throw usageError(`${op} does not accept --tab`);
    if (
      paneRef !== undefined &&
      ![
        "read",
        "search",
        "scroll",
        "send",
        "send-key",
        "prompt",
        "wait",
        "split",
      ].includes(op)
    )
      throw usageError(`${op} does not accept --pane`);
    if (isPaneId(paneRef) && !paneIdCommands.has(op))
      throw usageError(
        `${op} needs a pane on screen; use p1, p2, ... instead of p:<id>`
      );
    if (
      isPaneId(paneRef) &&
      (interaction === "foreground" || allowClipboard || visible)
    )
      throw usageError(
        "A p:<id> pane is used without showing it; omit --interaction=foreground, --allow-clipboard and --visible"
      );

    if (
      visible ||
      tail !== undefined ||
      fromLine !== undefined ||
      toLine !== undefined
    ) {
      if (op !== "read")
        throw usageError(
          "--visible, --tail, --from-line and --to-line require read"
        );
      if (
        visible &&
        (tail !== undefined || fromLine !== undefined || toLine !== undefined)
      )
        throw usageError(
          "--visible cannot be combined with --tail, --from-line or --to-line"
        );
      if (
        tail !== undefined &&
        (fromLine !== undefined || toLine !== undefined)
      )
        throw usageError(
          "--tail cannot be combined with --from-line or --to-line"
        );
      if (fromLine !== undefined && toLine !== undefined && toLine < fromLine)
        throw usageError(
          "--to-line must be greater than or equal to --from-line"
        );
    }

    if (
      allPanes ||
      ignoreCase ||
      contextLines !== undefined ||
      searchLimit !== undefined
    ) {
      if (op !== "search")
        throw usageError(
          "--all-panes, --ignore-case, --context and search --limit require search"
        );
      if (allPanes && paneRef !== undefined)
        throw usageError("--all-panes cannot be combined with --pane");
    }

    if (op === "search") {
      const q = args[1];
      if (!q || Array.from(q).length > 200 || /[\x00-\x1f\x7f-\x9f]/.test(q))
        throw usageError(
          "search query must be 1 to 200 characters without control characters"
        );
    }

    if (op === "switch-window") validRef(args[1], "switch-window target");
    if (op === "switch-tab") validRef(args[1], "switch-tab target");
    if (op === "focus-pane" && isPaneId(validPaneRef(args[1])))
      throw usageError(
        "focus-pane needs a pane on screen; use p1, p2, ... instead of p:<id>"
      );

    if (op === "scroll") {
      if (!["up", "down", "top", "bottom"].includes(args[1]))
        throw usageError("scroll requires up, down, top or bottom");
      if (pages !== undefined && !["up", "down"].includes(args[1]))
        throw usageError("--pages requires scroll up or scroll down");
    } else if (pages !== undefined) {
      throw usageError("--pages requires scroll up or scroll down");
    }

    if (op === "split" && !["horizontal", "vertical"].includes(args[1]))
      throw usageError("split requires horizontal or vertical");

    if (from !== undefined && op !== "prompt")
      throw usageError("--from requires prompt");
    if (unlabelled && op !== "prompt")
      throw usageError("--no-label requires prompt");
    if (unlabelled && from !== undefined)
      throw usageError("--no-label cannot be combined with --from");
    if (op === "wait") {
      if (
        windowRef === undefined &&
        tabRef === undefined &&
        paneRef === undefined
      )
        throw usageError(
          "wait requires --pane, --tab or --window, because the pane in use may be your own"
        );
      timeout ??= DEFAULT_WAIT_SECONDS;
    } else if (timeout !== undefined) {
      throw usageError("--timeout requires wait");
    }
    if (op === "send") {
      if (text === undefined) throw usageError("send requires --text=TEXT");
    } else if (op === "prompt") {
      validatePromptText(text);
      if (unlabelled) validateUnlabelledPrompt(text);
      if (submit || allowClipboard)
        throw usageError(
          "prompt always types and submits; omit --submit and --allow-clipboard"
        );
    } else if (text !== undefined || submit || allowClipboard) {
      throw usageError(
        "--text requires send or prompt; --submit and --allow-clipboard require send"
      );
    }

    if (op === "send-key" && !NAMED_KEYS.has(args[1]))
      throw usageError(
        `Unsupported key ${JSON.stringify(args[1])}; allowed: ${Array.from(NAMED_KEYS).sort().join(", ")}`
      );
  } catch (error) {
    error.format = format;
    throw error;
  }

  return {
    args,
    format,
    interaction,
    ...(lockTimeout !== undefined ? { lockTimeout } : {}),
    ...(windowRef !== undefined ? { windowRef } : {}),
    ...(tabRef !== undefined ? { tabRef } : {}),
    ...(paneRef !== undefined ? { paneRef } : {}),
    ...(match !== undefined ? { match } : {}),
    ...(processes ? { processes } : {}),
    ...(visible ? { visible } : {}),
    ...(tail !== undefined ? { tail } : {}),
    ...(fromLine !== undefined ? { fromLine } : {}),
    ...(toLine !== undefined ? { toLine } : {}),
    ...(allPanes ? { allPanes } : {}),
    ...(ignoreCase ? { ignoreCase } : {}),
    ...(contextLines !== undefined ? { contextLines } : {}),
    ...(searchLimit !== undefined ? { searchLimit } : {}),
    ...(pages !== undefined ? { pages } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(unlabelled ? { unlabelled } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(submit ? { submit } : {}),
    ...(allowClipboard ? { allowClipboard } : {}),
    ...(uiSeen.has("ui")
      ? {
          ui: {
            filter: "",
            limit: 80,
            depth: 20,
            ...Object.fromEntries(
              Object.entries(uiOptions).filter(([k]) => k !== "ui")
            ),
          },
        }
      : {}),
  };
}

export function stripTerminalControls(value) {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/\r\n?/g, "\n")
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[P^_][\s\S]*?\x1b\\/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
      ""
    );
}

const inline = (value) =>
  stripTerminalControls(value).replace(/\s+/g, " ").trim();
const short = (value, max = 140) => {
  const chars = Array.from(inline(value));
  return chars.length > max
    ? `${chars.slice(0, max - 1).join("")}…`
    : chars.join("");
};

function formatNavCommand(nav) {
  if (!nav?.command) return null;
  const quoted = (arg) =>
    /^[A-Za-z0-9_@:#.=/-]+$/.test(arg)
      ? arg
      : `'${arg.replace(/'/g, "'\\''")}'`;
  return [nav.command, ...(nav.args ?? []).map(quoted)].join(" ");
}

const promptOutcomes = {
  started: "The agent has started on it.",
  queued: "The agent is busy, so the message is queued and will be read later.",
  unconfirmed:
    "Submitted, but the screen does not show whether the agent took it. Read the pane; do not resend.",
};

function describeWait({ outcome, waitedSeconds, program }, place) {
  const after = `after ${waitedSeconds}s`;
  const name = program ? short(program, 60) : null;
  switch (outcome) {
    case "finished":
      return [
        `Finished ${after}: ${place} is at the ${name ?? "shell"} prompt, with nothing running.`,
      ];
    case "idle":
      return [
        `Ready ${after}: the agent in ${place} has stopped working and can be prompted.`,
      ];
    case "question":
      return [
        `Question ${after}: the agent in ${place} is asking something and will not go on without an answer.`,
        "Read it and leave the answer to the user, unless they have already told you what to choose.",
      ];
    case "closed":
      return [`Closed ${after}: ${place} is no longer open.`];
    default:
      return [
        `Timed out ${after}: ${place} is still running ${name ?? "something"}, which was left alone.`,
        "Only a shell prompt and the Claude Code screen are recognised, so read the pane if it runs something else.",
      ];
  }
}

// AppleScript can also reach a pane that is on screen.
const notShown = (source, tab) => source === "applescript" && !tab.active;

const focusItems = {
  pane: "pane",
  tab: "tab",
  window: "window",
  app: "the previous app",
};

function formatFocusReturn(focus) {
  const name = (items) =>
    items.map((item) => focusItems[item] ?? item).join(", ");
  if (focus.state === "left-to-user")
    return "Focus: left alone because the user clicked in iTerm2 meanwhile.";
  if (focus.state === "incomplete")
    return `Focus: could not hand back ${name(focus.missed)}; the user may need to switch back.`;
  return `Focus: handed back ${name(focus.returned)}.`;
}

function renderText(compact) {
  const lines = [];
  if (compact.operation === "permissions") {
    lines.push(`iTerm2 permissions: ${compact.status}.`);
    lines.push(
      `Scope: ${compact.permissionScope} · Accessibility trust: ${compact.accessibilityTrusted} · Post-event: ${compact.postEventAccess} · iTerm2 AX: ${compact.accessibilityProbe?.status ?? "unknown"}${compact.accessibilityProbe?.windowCount !== undefined ? ` (${compact.accessibilityProbe.windowCount} windows)` : ""}.`
    );
    if (compact.accessibilityProbe?.error) {
      const e = compact.accessibilityProbe.error;
      lines.push(`AX error: ${e.name} (${e.code}) on ${e.operation}.`);
    }
    if (compact.promptRequested || compact.settingsOpenRequested) {
      lines.push(
        `Setup requested: prompt=${compact.promptRequested} · settings=${compact.settingsOpenRequested}.`
      );
    }
    lines.push(`Next: ${inline(compact.next)}`);
    return lines.join("\n");
  }

  if (compact.status === "stopped") {
    lines.push(`Stopped (${compact.operation}): ${inline(compact.error)}`);
    if (compact.inputMayHaveBeenSent === true)
      lines.push("Warning: input may already have reached the terminal.");
    else if (compact.inputMayHaveBeenSent === false)
      lines.push("Nothing was sent to the terminal.");
    if (compact.typed?.characters)
      lines.push(
        `Typed ${compact.typed.characters} of ${compact.typed.of} characters.`
      );
    if (compact.clipboardRestoration)
      lines.push(`Clipboard: ${compact.clipboardRestoration}.`);
    if (compact.focusReturn) lines.push(formatFocusReturn(compact.focusReturn));
    if (compact.accessibilityProbe)
      lines.push(`iTerm2 AX probe: ${compact.accessibilityProbe.status}.`);
    if (compact.next) lines.push(`Next: ${inline(compact.next)}`);
    if (compact.observation) {
      try {
        lines.push(
          formatUIObservation(compactUIObservation(compact.observation))
        );
      } catch {
        // Ignore malformed optional after-error observation.
      }
    }
    if (compact.recovery?.length) {
      for (const step of compact.recovery) lines.push(`Note: ${inline(step)}`);
    }
    return lines.join("\n");
  }

  if (compact.operation === "windows") {
    lines.push(`iTerm2 windows (${compact.windows.length}):`);
    for (const w of compact.windows) {
      const flags = [
        w.main ? "main" : "",
        w.focused ? "focused" : "",
        w.minimized ? "minimized" : "",
        w.fullscreen ? "fullscreen" : "",
        w.modal ? "modal" : "",
      ].filter(Boolean);
      lines.push(
        `- ${w.ref}  ${short(w.title || "(untitled)")}  [${w.tabCount} tabs, ${w.paneCount} panes${flags.length ? `, ${flags.join(", ")}` : ""}] · ${formatNavCommand(w.navigation.tabs)}`
      );
    }
  } else if (compact.operation === "inspect") {
    const w = compact.window;
    lines.push(
      `iTerm2: ${short(w.title || "(untitled)")} (${w.ref}, ${compact.windowCount} window${compact.windowCount === 1 ? "" : "s"}).`
    );
    if (compact.modal) lines.push(`Blocking modal: ${short(compact.modal)}`);
    lines.push(
      `Tabs (${compact.tabs.length}): ${compact.tabs.map((t) => `${t.active ? "*" : ""}${t.ref} ${short(t.title || "(untitled)", 40)}`).join(" | ")}`
    );
    lines.push(`Split panes in active tab (${compact.panes.length}):`);
    for (const p of compact.panes) {
      const parts = [
        p.focused ? "focused" : p.focused === null ? "focus unknown" : null,
        p.cwd ? `cwd=${short(p.cwd, 70)}` : null,
        p.lineCount !== undefined
          ? `${p.lineCount} lines`
          : `${p.characterCount} chars`,
        p.cursorLine !== null ? `cursor=${p.cursorLine}` : null,
        p.scrollPosition !== null
          ? `scroll=${Math.round(p.scrollPosition * 100)}%`
          : null,
      ].filter(Boolean);
      lines.push(
        `- ${p.ref} (${parts.join(", ")}) · ${formatNavCommand(p.navigation.read)}`
      );
    }
  } else if (compact.operation === "tabs") {
    const plural = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
    const scope = `${plural(compact.totalTabs, "tab")} in ${plural(compact.windowCount, "window")}`;
    lines.push(
      compact.match === null
        ? `iTerm2 tabs: ${scope}. * marks the tab each window is showing.`
        : `${plural(compact.coverage.observedCount, "tab title")} matching ${JSON.stringify(inline(compact.match))} (searched ${scope}). * marks the tab each window is showing.`
    );
    for (const group of compact.windows) {
      const w = group.window;
      const flags = [
        w.main ? "main" : "",
        w.minimized ? "minimized" : "",
      ].filter(Boolean);
      lines.push(
        `${w.ref}  ${short(w.title || "(untitled)", 60)}${flags.length ? `  [${flags.join(", ")}]` : ""}:`
      );
      for (const t of group.tabs) {
        lines.push(
          `- ${t.active ? "*" : " "}${t.ref}  ${short(t.title || "(untitled)", 80)}${t.implicit ? "  [only tab]" : ""} · ${formatNavCommand(t.active ? t.navigation.read : t.navigation.switch)}`
        );
        const sessions = t.sessions ?? [];
        for (const session of sessions) {
          lines.push(`       ${short(describeSession(session))}`);
          // A tab's only pane needs no name of its own.
          if (sessions.length > 1 && session.ref)
            lines.push(`         ${session.ref}`);
        }
      }
    }
    if (compact.processes?.reason) {
      const label =
        compact.processes.status === "partial" ? "incomplete" : "unavailable";
      lines.push(
        `Running programs ${label}: ${inline(compact.processes.reason)}.`
      );
      lines.push(`Next: ${compact.processes.next}`);
    }
  } else if (compact.operation === "panes") {
    lines.push(
      `Panes in ${compact.window.ref} / ${compact.tab.ref} (${short(compact.tab.title || "(untitled)", 60)})${notShown(compact.source, compact.tab) ? ", a hidden tab, not switched to" : ""}:`
    );
    for (const p of compact.panes) {
      const parts = [
        p.focused === null
          ? compact.source === "applescript"
            ? null
            : "focus unknown"
          : p.focused
            ? "focused"
            : "inactive",
        p.columns ? `${p.columns}x${p.rows}` : null,
        p.cwd ? `cwd=${short(p.cwd, 70)}` : null,
        p.lineCount !== undefined
          ? `${p.lineCount} lines`
          : `${p.characterCount} chars`,
        p.cursorLine !== null ? `cursor=${p.cursorLine}` : null,
        p.scrollPosition !== null
          ? `scroll=${Math.round(p.scrollPosition * 100)}%`
          : null,
      ].filter(Boolean);
      lines.push(
        `- ${p.ref}  [${parts.join(", ")}] · ${formatNavCommand(p.navigation.read)}`
      );
    }
  } else if (compact.operation === "switch-window") {
    const sw = compact.switch;
    lines.push(
      sw.changed
        ? `Switched main window: ${sw.from ?? "none"} → ${sw.to} (${short(compact.window.title)}).`
        : `Window ${sw.to} (${short(compact.window.title)}) was already main.`
    );
  } else if (compact.operation === "switch-tab") {
    const sw = compact.switch;
    lines.push(
      sw.tabChanged
        ? `Switched tab in ${compact.window.ref}: ${sw.from ?? "none"} → ${sw.to} (${short(compact.tab.title)}).`
        : `Tab ${sw.to} (${short(compact.tab.title)}) was already active in ${compact.window.ref}.`
    );
    if (sw.windowChanged)
      lines.push(
        `Brought its window to the main position: ${sw.fromWindow ?? "none"} → ${sw.toWindow}.`
      );
    lines.push(`Read: ${formatNavCommand(compact.tab.navigation.read)}`);
  } else if (compact.operation === "focus-pane") {
    const f = compact.focus;
    lines.push(
      f.changed
        ? `Focused pane ${f.to} in ${compact.window.ref}/${compact.tab.ref} (${f.steps} step${f.steps === 1 ? "" : "s"}).`
        : `Pane ${f.to} was already focused.`
    );
    lines.push(`Read: ${formatNavCommand(compact.pane.navigation.read)}`);
  } else if (compact.operation === "read") {
    const r = compact.read;
    const p = compact.pane;
    const headerParts = [
      `${compact.window.ref}/${compact.tab.ref}/${p.ref}`,
      p.cwd ? `cwd=${short(p.cwd, 70)}` : null,
      `lines ${r.startLine}-${r.endLine} of ${r.totalLines} (${r.mode})`,
      p.cursorLine !== null ? `cursor=${p.cursorLine}` : null,
      p.scrollPosition !== null
        ? `scroll=${Math.round(p.scrollPosition * 100)}%`
        : null,
      notShown(r.source, compact.tab) ? "hidden tab, not switched to" : null,
    ].filter(Boolean);
    lines.push(`Terminal ${headerParts.join(" · ")}`);
    const maxTextLines = 200;
    const shown = r.lines.slice(-maxTextLines);
    const firstShownLine = r.startLine + (r.lines.length - shown.length);
    if (r.lines.length > maxTextLines) {
      lines.push(
        `(${r.lines.length - maxTextLines} earlier selected lines omitted in text mode; pass --format=json for all ${r.lines.length} lines.)`
      );
    }
    const width = String(Math.max(1, r.endLine)).length;
    for (let i = 0; i < shown.length; i += 1) {
      const num = String(firstShownLine + i).padStart(width, " ");
      const cleaned = stripTerminalControls(shown[i]);
      lines.push(`${num} | ${cleaned}`);
    }
    if (!shown.length) lines.push("(empty terminal buffer)");
    if (compact.navigation.older)
      lines.push(`Older: ${formatNavCommand(compact.navigation.older)}`);
    if (compact.navigation.newer)
      lines.push(`Newer: ${formatNavCommand(compact.navigation.newer)}`);
    if (compact.navigation.scrollUp && !compact.navigation.older)
      lines.push(`Scroll up: ${formatNavCommand(compact.navigation.scrollUp)}`);
  } else if (compact.operation === "search") {
    const s = compact.search;
    lines.push(
      `Search ${JSON.stringify(s.query)} in ${compact.window.ref}/${compact.tab.ref} (${s.totalMatches} match${s.totalMatches === 1 ? "" : "es"}${s.truncated ? `, capped at ${s.limit}` : ""}${notShown(s.source, compact.tab) ? "; hidden tab, not switched to" : ""}):`
    );
    for (const entry of s.panes) {
      if (!entry.matches.length) continue;
      lines.push(`Pane ${entry.pane.ref} (${entry.totalMatches} matches):`);
      for (const m of entry.matches.slice(0, 30)) {
        for (const b of m.before)
          lines.push(`  ${b.line}   ${short(b.text, 160)}`);
        lines.push(`> ${m.line} | ${short(m.text, 160)}`);
        for (const a of m.after)
          lines.push(`  ${a.line}   ${short(a.text, 160)}`);
      }
      if (entry.matches.length > 30) {
        lines.push(
          `  (${entry.matches.length - 30} more matches in ${entry.pane.ref}; pass --format=json for all.)`
        );
      }
    }
    if (s.totalMatches === 0)
      lines.push("No matches in exposed terminal buffer.");
  } else if (compact.operation === "scroll") {
    const sc = compact.scroll;
    const fmtPct = (v) => (v === null ? "unknown" : `${Math.round(v * 100)}%`);
    lines.push(
      `Scrolled ${compact.window.ref}/${compact.pane.ref} ${sc.direction} (${sc.completedSteps} step${sc.completedSteps === 1 ? "" : "s"}, ${sc.stopReason}): ${fmtPct(sc.beforePosition)} → ${fmtPct(sc.afterPosition)}.`
    );
    lines.push(`Read: ${formatNavCommand(compact.pane.navigation.read)}`);
  } else if (compact.operation === "new-window") {
    lines.push(
      `Opened window ${compact.window.ref} (${compact.created.windowCountBefore} → ${compact.created.windowCountAfter} windows).`
    );
    if (!compact.window.focused)
      lines.push("It does not have the keyboard: another window took focus.");
    lines.push(`Read: ${formatNavCommand(compact.pane.navigation.read)}`);
  } else if (compact.operation === "new-tab") {
    lines.push(
      `Opened tab ${compact.tab.ref} in ${compact.window.ref} (${compact.created.tabCountBefore} → ${compact.created.tabCountAfter} tabs).`
    );
    lines.push(`Read: ${formatNavCommand(compact.tab.navigation.read)}`);
  } else if (compact.operation === "split") {
    lines.push(
      `Split ${compact.created.direction} in ${compact.window.ref}/${compact.tab.ref}: new pane ${compact.pane.ref} (${compact.created.paneCountBefore} → ${compact.created.paneCountAfter} panes).`
    );
    lines.push(`Read: ${formatNavCommand(compact.pane.navigation.read)}`);
  } else if (compact.operation === "prompt") {
    const p = compact.prompt;
    lines.push(
      `Prompted the agent in ${compact.window.ref}/${compact.tab.ref}/${compact.pane.ref} ${p.from === null ? "without a label" : `as ${short(p.from, 60)}`}: ${p.outcome}.`
    );
    lines.push(promptOutcomes[p.outcome]);
    if (notShown(compact.delivery.method, compact.tab))
      lines.push("The tab is hidden and was not switched to.");
    lines.push(`Read: ${formatNavCommand(compact.pane.navigation.read)}`);
  } else if (compact.operation === "wait") {
    const place = `${compact.window.ref}/${compact.tab.ref}/${compact.pane.ref}`;
    lines.push(...describeWait(compact.wait, place));
    if (compact.pane.navigation)
      lines.push(`Read: ${formatNavCommand(compact.pane.navigation.read)}`);
  } else if (compact.operation === "send" || compact.operation === "send-key") {
    const d = compact.delivery;
    lines.push(
      `${compact.operation === "send-key" ? `Sent key ${compact.requested}` : `Sent text${d.submit ? " and submitted" : ""}`} to ${compact.window.ref}/${compact.tab.ref}/${compact.pane.ref} via ${d.method}.`
    );
    const cursor =
      d.method === "applescript"
        ? ""
        : `, cursor line ${d.cursorLineBefore ?? "?"} → ${d.cursorLineAfter ?? "?"}`;
    lines.push(
      `Buffer: ${d.characterCountBefore} → ${d.characterCountAfter} chars${cursor} (changed=${d.bufferChanged}).`
    );
    if (notShown(d.method, compact.tab))
      lines.push("The tab is hidden and was not switched to.");
    if (compact.clipboardRestoration)
      lines.push(`Clipboard: ${compact.clipboardRestoration}.`);
    lines.push(`Read: ${formatNavCommand(compact.pane.navigation.read)}`);
  }

  if (compact.focusReturn) lines.push(formatFocusReturn(compact.focusReturn));
  else if (compact.interaction?.mode === "foreground")
    lines.push(
      `Foreground mode: ${compact.interaction.state} (iTerm2 left in front).`
    );
  if (compact.recovery?.length) {
    for (const step of compact.recovery) lines.push(`Note: ${inline(step)}`);
  }
  return lines.join("\n");
}

export function formatOutput(compact, format = "text", receipt = undefined) {
  if (format === "full-json") {
    if (receipt === undefined)
      throw new Error("Full JSON receipt is unavailable");
    return JSON.stringify(receipt, null, 2);
  }
  if (format === "json") return JSON.stringify(compact, null, 2);
  if (format === "text") return renderText(compact);
  throw new Error(`Unknown output format ${JSON.stringify(format)}`);
}
