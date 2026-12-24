// Independent JS validation and semantic projection of native iTerm2 receipts.

function requireField(condition, message) {
  if (!condition) throw new Error(`Invalid iTerm2 receipt: ${message}`);
}

function asObject(value, name) {
  requireField(
    value !== null && typeof value === "object" && !Array.isArray(value),
    name
  );
  return value;
}

function asString(value, name, nullable = false) {
  if (nullable && (value === null || value === undefined)) return null;
  requireField(typeof value === "string", name);
  return value;
}

function asInt(value, name, nullable = false) {
  if (nullable && (value === null || value === undefined)) return null;
  requireField(Number.isSafeInteger(value), name);
  return value;
}

function asBool(value, name, nullable = false) {
  if (nullable && (value === null || value === undefined)) return null;
  requireField(typeof value === "boolean", name);
  return value;
}

function asNumber(value, name, nullable = false) {
  if (nullable && (value === null || value === undefined)) return null;
  requireField(typeof value === "number" && Number.isFinite(value), name);
  return value;
}

function projectBounds(value) {
  if (value === null || value === undefined) return null;
  asObject(value, "bounds");
  return {
    x: asNumber(value.x, "bounds.x"),
    y: asNumber(value.y, "bounds.y"),
    width: asNumber(value.width, "bounds.width"),
    height: asNumber(value.height, "bounds.height"),
  };
}

function projectRange(value) {
  if (value === null || value === undefined) return null;
  asObject(value, "range");
  return {
    location: asInt(value.location, "range.location"),
    length: asInt(value.length, "range.length"),
  };
}

function projectWindow(value) {
  asObject(value, "window");
  const ref = asString(value.ref, "window.ref");
  return {
    index: asInt(value.index, "window.index"),
    ref,
    windowId: asInt(value.windowId, "window.windowId", true),
    title: asString(value.title, "window.title"),
    subrole: asString(value.subrole, "window.subrole"),
    main: asBool(value.main, "window.main"),
    focused: asBool(value.focused, "window.focused"),
    minimized: asBool(value.minimized, "window.minimized"),
    fullscreen: asBool(value.fullscreen, "window.fullscreen"),
    modal: asBool(value.modal, "window.modal"),
    tabCount: asInt(value.tabCount, "window.tabCount"),
    paneCount: asInt(value.paneCount, "window.paneCount"),
    bounds: projectBounds(value.bounds),
    navigation: {
      switch: { command: "switch-window", args: [ref] },
      tabs: { command: "tabs", args: [`--window=${ref}`] },
      read: { command: "read", args: [`--window=${ref}`] },
    },
  };
}

function projectTab(value, windowRef) {
  asObject(value, "tab");
  const ref = asString(value.ref, "tab.ref");
  const scopeArgs = windowRef ? [`--window=${windowRef}`] : [];
  return {
    index: asInt(value.index, "tab.index"),
    ref,
    title: asString(value.title, "tab.title"),
    active: asBool(value.active, "tab.active"),
    implicit: asBool(value.implicit, "tab.implicit"),
    hasCloseButton: asBool(value.hasCloseButton, "tab.hasCloseButton"),
    canPress: asBool(value.canPress, "tab.canPress"),
    navigation: {
      switch: { command: "switch-tab", args: [ref, ...scopeArgs] },
      read: { command: "read", args: [...scopeArgs, `--tab=${ref}`] },
    },
  };
}

/** iTerm2's permanent id of a pane, unlike p1, p2, which are positions on screen. */
export const isPaneId = (ref) => /^p:[A-Za-z0-9-]{8,64}$/.test(ref ?? "");

// Accessibility reaches only the tab that is showing and names panes by position. AppleScript
// reaches any pane without focus, but knows no positions, so it names them by id. A receipt
// that mixes the two has put one pane's text, or the input, under another's name.
function checkRoute(source, { window, tab, panes, receipt, asked, mode }) {
  requireField(
    ["accessibility", "applescript"].includes(source),
    `source ${source}`
  );
  const fail = (problem) => `source ${source}: ${problem}`;
  const ids = panes.filter((pane) => isPaneId(pane.ref)).length;
  if (source === "accessibility") {
    requireField(tab.active, fail(`tab ${tab.ref} is not showing`));
    requireField(ids === 0, fail("a pane was named by id"));
  } else {
    requireField(window.windowId !== null, fail("no window id"));
    requireField(!receipt.focusReturn, fail("focus was moved"));
    requireField(mode !== "visible", fail("no visible lines are known"));
    requireField(
      panes.every((pane) => pane.focused === null && pane.cursorLine === null),
      fail("focus and cursor are not known")
    );
    requireField(
      ids === panes.length ||
        (panes.length === 1 && window.paneCount === 1 && !tab.active),
      fail("a pane was named by its position")
    );
  }
  requireField(
    !isPaneId(asked) || (panes.length === 1 && panes[0].ref === asked),
    `asked for pane ${asked}, observed ${panes.map((pane) => pane.ref).join(", ")}`
  );
  return source;
}

const paneScope = (windowRef, tabRef, ref) =>
  isPaneId(ref)
    ? [`--pane=${ref}`]
    : [
        ...(windowRef ? [`--window=${windowRef}`] : []),
        ...(tabRef ? [`--tab=${tabRef}`] : []),
        `--pane=${ref}`,
      ];

function projectPane(value, windowRef, tabRef) {
  asObject(value, "pane");
  const ref = asString(value.ref, "pane.ref");
  const byId = isPaneId(ref);
  requireField(byId || /^p[1-9]\d*$/.test(ref), `pane.ref ${ref}`);
  const scopeArgs = [
    ...(windowRef ? [`--window=${windowRef}`] : []),
    ...(tabRef ? [`--tab=${tabRef}`] : []),
  ];
  return {
    index: asInt(value.index, "pane.index", byId),
    ref,
    description: asString(value.description, "pane.description"),
    cwd: asString(value.cwd, "pane.cwd", true),
    // null: iTerm2 did not expose which pane has focus.
    focused: asBool(value.focused, "pane.focused", true),
    bounds: projectBounds(value.bounds),
    ...(value.columns !== undefined
      ? {
          columns: asInt(value.columns, "pane.columns"),
          rows: asInt(value.rows, "pane.rows"),
        }
      : {}),
    characterCount: asInt(value.characterCount, "pane.characterCount"),
    ...(value.lineCount !== undefined
      ? { lineCount: asInt(value.lineCount, "pane.lineCount") }
      : {}),
    cursorLine: asInt(value.cursorLine, "pane.cursorLine", true),
    selectedTextLength: asInt(
      value.selectedTextLength,
      "pane.selectedTextLength"
    ),
    scrollPosition: asNumber(value.scrollPosition, "pane.scrollPosition", true),
    scrollBarHidden: asBool(
      value.scrollBarHidden,
      "pane.scrollBarHidden",
      true
    ),
    scrollBarSettable: asBool(
      value.scrollBarSettable,
      "pane.scrollBarSettable"
    ),
    scrollable: asBool(value.scrollable, "pane.scrollable"),
    scrollActions: Array.isArray(value.scrollActions)
      ? value.scrollActions.map((a) => asString(a, "pane.scrollAction"))
      : [],
    visibleCharacterRange: projectRange(value.visibleCharacterRange),
    selectedTextRange: projectRange(value.selectedTextRange),
    navigation: {
      read: { command: "read", args: paneScope(windowRef, tabRef, ref) },
      focus: byId ? null : { command: "focus-pane", args: [ref, ...scopeArgs] },
    },
  };
}

// Keystrokes reach one pane only, so a receipt naming several focused panes is wrong.
function projectPanes(values, windowRef, tabRef) {
  const panes = values.map((pane) => projectPane(pane, windowRef, tabRef));
  requireField(
    panes.filter((pane) => pane.focused === true).length <= 1,
    "pane focus: more than one pane reported as focused"
  );
  return panes;
}

function projectFocusedPane(value, windowRef, tabRef, label) {
  const pane = projectPane(value, windowRef, tabRef);
  requireField(
    pane.focused === true,
    `${label}: pane ${pane.ref} was not verified as focused`
  );
  return pane;
}

const focusItems = new Set(["pane", "tab", "window", "app"]);

// What happened to focus the command borrowed from the user.
function projectFocusReturn(value) {
  asObject(value, "focusReturn");
  const state = asString(value.state, "focusReturn.state");
  requireField(
    ["returned", "incomplete", "left-to-user"].includes(state),
    `focusReturn.state ${state}`
  );
  const items = (list, name) => {
    requireField(
      Array.isArray(list) && list.every((item) => focusItems.has(item)),
      name
    );
    return [...list];
  };
  const missed = items(value.missed ?? [], "focusReturn.missed");
  requireField(
    (state === "incomplete") === missed.length > 0,
    `focusReturn: state ${state} with ${missed.length} item(s) not handed back`
  );
  const returned = items(value.returned, "focusReturn.returned");
  requireField(
    state !== "returned" || returned.length > 0,
    "focusReturn: nothing was handed back"
  );
  return {
    state,
    returned,
    ...(missed.length ? { missed } : {}),
    userIntervened: asBool(value.userIntervened, "focusReturn.userIntervened"),
  };
}

function projectTyped(value) {
  asObject(value, "typed");
  const typed = {
    characters: asInt(value.characters, "typed.characters"),
    of: asInt(value.of, "typed.of"),
  };
  requireField(
    typed.characters >= 0 && typed.characters <= typed.of,
    "typed.characters range"
  );
  return typed;
}

const visibleText = (value) => value.replace(/[\s\0\ufe0f]/g, "");

// Checks the helper's account of a prompt against the text it says it saw.
function projectPrompt(value, delivery, tab, unlabelled) {
  asObject(value, "prompt");
  const from = asString(value.from, "prompt.from", true);
  const message = asString(value.message, "prompt.message");
  const outcome = asString(value.outcome, "prompt.outcome");
  const boxBefore = asString(value.boxBefore, "prompt.boxBefore");
  const boxAfter = asString(value.boxAfter, "prompt.boxAfter", true);
  requireField(
    ["started", "queued", "unconfirmed"].includes(outcome),
    "prompt.outcome"
  );
  // AppleScript does not show the cursor. Text in a box is tested by typing only while its tab
  // is hidden, because the user could be typing in one that is showing.
  requireField(
    boxBefore === "empty" ||
      (boxBefore === "hint" &&
        (delivery.method !== "applescript" || !tab.active)),
    "prompt was typed over existing text"
  );
  requireField(delivery.submit === true, "prompt was not submitted");
  requireField(
    unlabelled ||
      message.startsWith(
        `[Automated message from ${from} via iterm-ax, not typed by the user] `
      ),
    "prompt is missing its sender label"
  );
  requireField(
    !unlabelled || from === null,
    "prompt has a sender label that was not asked for"
  );
  requireField(
    outcome === "unconfirmed" ||
      (boxAfter !== null && visibleText(boxAfter) !== visibleText(message)),
    `prompt reported as ${outcome} while still in the prompt box`
  );
  return { from, message, outcome, boxBefore, boxAfter };
}

const waitOutcomes = new Set([
  "finished",
  "idle",
  "question",
  "closed",
  "timed-out",
]);

/** Exit code 4 stops "wait && send" from typing into a question or a running program. */
export const waitExitCode = (outcome) =>
  ["finished", "idle"].includes(outcome) ? 0 : 4;

function projectWait(value) {
  asObject(value, "wait");
  const outcome = asString(value.outcome, "wait.outcome");
  requireField(waitOutcomes.has(outcome), `wait.outcome ${outcome}`);
  const waitedSeconds = asInt(value.waitedSeconds, "wait.waitedSeconds");
  const timeoutSeconds = asInt(value.timeoutSeconds, "wait.timeoutSeconds");
  const shellInFront = asBool(value.shellInFront, "wait.shellInFront");
  const frontPid = asInt(value.frontPid, "wait.frontPid", true);
  requireField(
    waitedSeconds >= 0 &&
      (outcome !== "timed-out" || waitedSeconds >= timeoutSeconds),
    `wait: ${outcome} after ${waitedSeconds} of ${timeoutSeconds} seconds`
  );
  // An agent that runs a command stays in front of it, and a finished command leaves its shell.
  requireField(
    outcome !== "finished" || (shellInFront && frontPid !== null),
    "wait: finished without a shell in front"
  );
  requireField(
    !["idle", "question"].includes(outcome) ||
      (!shellInFront && frontPid !== null),
    `wait: ${outcome} without an agent in front`
  );
  return {
    outcome,
    ready: waitExitCode(outcome) === 0,
    waitedSeconds,
    timeoutSeconds,
    program: asString(value.program, "wait.program", true),
  };
}

function projectProbe(value) {
  if (!value || typeof value !== "object") return null;
  const probe = {
    status: asString(value.status, "accessibilityProbe.status"),
    checkedAttributes: Array.isArray(value.checkedAttributes)
      ? value.checkedAttributes.map((a) =>
          asString(a, "accessibilityProbe.checkedAttribute")
        )
      : [],
  };
  if (value.childCount !== undefined)
    probe.childCount = asInt(value.childCount, "probe.childCount");
  if (value.windowCount !== undefined)
    probe.windowCount = asInt(value.windowCount, "probe.windowCount");
  if (value.reason !== undefined)
    probe.reason = asString(value.reason, "probe.reason");
  if (value.error && typeof value.error === "object") {
    probe.error = {
      code: asInt(value.error.code, "probe.error.code"),
      name: asString(value.error.name, "probe.error.name"),
      operation: asString(value.error.operation, "probe.error.operation"),
    };
  }
  return probe;
}

function projectPermissions(receipt) {
  return {
    schemaVersion: 1,
    operation: "permissions",
    status: asString(receipt.status, "permissions.status"),
    permissionScope: asString(
      receipt.permissionScope,
      "permissions.permissionScope"
    ),
    accessibilityTrusted: asBool(
      receipt.accessibilityTrusted,
      "permissions.accessibilityTrusted"
    ),
    postEventAccess: asBool(
      receipt.postEventAccess,
      "permissions.postEventAccess"
    ),
    accessibilityProbe: projectProbe(receipt.accessibilityProbe),
    promptRequested: asBool(
      receipt.promptRequested,
      "permissions.promptRequested"
    ),
    settingsOpenRequested: asBool(
      receipt.settingsOpenRequested,
      "permissions.settingsOpenRequested"
    ),
    executable: asString(receipt.executable, "permissions.executable"),
    next: asString(receipt.next, "permissions.next"),
    note: asString(receipt.note, "permissions.note"),
  };
}

export function compactOutput(
  receipt,
  expectedOperation,
  requested = null,
  asked = null,
  { unlabelled = false } = {}
) {
  asObject(receipt, "receipt");
  const operation = receipt.operation ?? expectedOperation;
  const recovery = Array.isArray(receipt.recovery)
    ? receipt.recovery.filter((s) => typeof s === "string")
    : [];

  if (operation === "permissions") return projectPermissions(receipt);

  if (receipt.status === "stopped" || receipt.error) {
    return {
      schemaVersion: 1,
      operation,
      requested: receipt.requested ?? requested ?? null,
      status: "stopped",
      ...(receipt.accessStatus
        ? { accessStatus: asString(receipt.accessStatus, "accessStatus") }
        : {}),
      ...(receipt.accessibilityProbe
        ? { accessibilityProbe: projectProbe(receipt.accessibilityProbe) }
        : {}),
      ...(receipt.inputMayHaveBeenSent !== undefined
        ? {
            inputMayHaveBeenSent: asBool(
              receipt.inputMayHaveBeenSent,
              "inputMayHaveBeenSent",
              true
            ),
          }
        : {}),
      ...(receipt.typed ? { typed: projectTyped(receipt.typed) } : {}),
      ...(receipt.clipboardRestoration
        ? {
            clipboardRestoration: asString(
              receipt.clipboardRestoration,
              "clipboardRestoration"
            ),
          }
        : {}),
      ...(receipt.focusReturn
        ? { focusReturn: projectFocusReturn(receipt.focusReturn) }
        : {}),
      error: asString(receipt.error ?? "Unknown helper error", "error"),
      next: asString(
        receipt.next ??
          "Inspect iTerm2 state before retrying; no input is replayed.",
        "next"
      ),
      ...(receipt.interaction ? { interaction: receipt.interaction } : {}),
      ...(recovery.length ? { recovery } : {}),
      ...(receipt.observation ? { observation: receipt.observation } : {}),
    };
  }

  const base = {
    schemaVersion: 1,
    operation,
    requested: receipt.requested ?? requested ?? null,
    status: "ok",
    observedAt: asString(receipt.observedAt, "observedAt"),
    ...(receipt.focusReturn
      ? { focusReturn: projectFocusReturn(receipt.focusReturn) }
      : {}),
    ...(receipt.interaction ? { interaction: receipt.interaction } : {}),
    ...(recovery.length ? { recovery } : {}),
  };

  if (operation === "windows") {
    requireField(Array.isArray(receipt.windows), "windows array");
    const windows = receipt.windows.map(projectWindow);
    return {
      ...base,
      windows,
      coverage: {
        scope: "exposed-iterm2-windows",
        complete: false,
        observedCount: windows.length,
      },
    };
  }

  if (operation === "inspect") {
    const window = projectWindow(receipt.window);
    requireField(Array.isArray(receipt.tabs), "inspect.tabs");
    requireField(Array.isArray(receipt.panes), "inspect.panes");
    const tabs = receipt.tabs.map((t) => projectTab(t, window.ref));
    const activeTab = tabs.find((t) => t.active) ?? tabs[0] ?? null;
    const panes = projectPanes(receipt.panes, window.ref, activeTab?.ref);
    return {
      ...base,
      windowCount: asInt(receipt.windowCount, "windowCount"),
      window,
      tabs,
      panes,
      modal: asString(receipt.modal, "modal", true),
      coverage: {
        scope: "active-iterm2-window",
        complete: false,
        windowCount: receipt.windowCount,
        tabCount: tabs.length,
        paneCount: panes.length,
      },
    };
  }

  if (operation === "tabs") {
    requireField(Array.isArray(receipt.windows), "tabs.windows array");
    const match = asString(receipt.match, "tabs.match", true);
    const windowCount = asInt(receipt.windowCount, "tabs.windowCount");
    const totalTabs = asInt(receipt.totalTabs, "tabs.totalTabs");
    const windows = receipt.windows.map((entry) => {
      asObject(entry, "tabs.windowEntry");
      const window = projectWindow(entry.window);
      requireField(Array.isArray(entry.tabs), "tabs array");
      const tabs = entry.tabs.map((t) => projectTab(t, window.ref));
      requireField(
        tabs.filter((t) => t.active).length <= 1,
        `tabs: ${window.ref} reported more than one active tab`
      );
      return { window, tabs };
    });
    const observedCount = windows.reduce(
      (count, entry) => count + entry.tabs.length,
      0
    );
    requireField(
      match === null ? observedCount === totalTabs : observedCount <= totalTabs,
      `tabs: ${observedCount} listed of ${totalTabs}`
    );
    return {
      ...base,
      match,
      windowCount,
      totalTabs,
      windows,
      coverage: {
        // iTerm2 exposes only the titles of tabs that are not showing.
        scope: "exposed-tab-titles",
        complete: false,
        observedCount,
      },
    };
  }

  if (operation === "panes") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    requireField(Array.isArray(receipt.panes), "panes array");
    const panes = projectPanes(receipt.panes, window.ref, tab.ref);
    const source = checkRoute(receipt.source, { window, tab, panes, receipt });
    return {
      ...base,
      window,
      tab,
      tabSwitched: asBool(receipt.tabSwitched, "tabSwitched"),
      source,
      panes,
      coverage: {
        scope: tab.active ? "active-tab-panes" : "hidden-tab-panes",
        complete: false,
        observedCount: panes.length,
      },
    };
  }

  if (operation === "switch-window") {
    const window = projectWindow(receipt.window);
    const sw = asObject(receipt.switch, "switch");
    return {
      ...base,
      window,
      switch: {
        requested: asString(sw.requested, "switch.requested"),
        attempted: asBool(sw.attempted, "switch.attempted"),
        changed: asBool(sw.changed, "switch.changed"),
        from: asString(sw.from, "switch.from", true),
        to: asString(sw.to, "switch.to"),
      },
    };
  }

  if (operation === "switch-tab") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const sw = asObject(receipt.switch, "switch");
    const toWindow = asString(sw.toWindow, "switch.toWindow");
    requireField(
      tab.active && sw.to === tab.ref,
      `switch target: tab ${tab.ref} was not verified as active`
    );
    requireField(
      window.main && toWindow === window.ref,
      `switch target: window ${window.ref} was not verified as main`
    );
    return {
      ...base,
      window,
      tab,
      switch: {
        requested: asString(sw.requested, "switch.requested"),
        attempted: asBool(sw.attempted, "switch.attempted"),
        changed: asBool(sw.changed, "switch.changed"),
        tabChanged: asBool(sw.tabChanged, "switch.tabChanged"),
        windowChanged: asBool(sw.windowChanged, "switch.windowChanged"),
        from: asString(sw.from, "switch.from", true),
        to: asString(sw.to, "switch.to"),
        fromWindow: asString(sw.fromWindow, "switch.fromWindow", true),
        toWindow,
      },
    };
  }

  if (operation === "focus-pane") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const pane = projectFocusedPane(
      receipt.pane,
      window.ref,
      tab.ref,
      "focus target"
    );
    const focus = asObject(receipt.focus, "focus");
    requireField(
      focus.to === pane.ref && focus.requested === pane.ref,
      `focus target: requested ${focus.requested}, observed ${pane.ref}`
    );
    return {
      ...base,
      window,
      tab,
      pane,
      focus: {
        requested: asString(focus.requested, "focus.requested"),
        attempted: asBool(focus.attempted, "focus.attempted"),
        changed: asBool(focus.changed, "focus.changed"),
        steps: asInt(focus.steps, "focus.steps"),
        from: asString(focus.from, "focus.from", true),
        to: asString(focus.to, "focus.to"),
      },
    };
  }

  if (operation === "read") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const pane = projectPane(receipt.pane, window.ref, tab.ref);
    const read = asObject(receipt.read, "read");
    const source = checkRoute(read.source, {
      window,
      tab,
      panes: [pane],
      receipt,
      asked,
      mode: read.mode,
    });
    requireField(Array.isArray(read.lines), "read.lines");
    const lines = read.lines.map((line) => asString(line, "read.line"));
    const totalLines = asInt(read.totalLines, "read.totalLines");
    const startLine = asInt(read.startLine, "read.startLine");
    const endLine = asInt(read.endLine, "read.endLine");
    const hasOlder = asBool(read.hasOlderInBuffer, "read.hasOlderInBuffer");
    const hasNewer = asBool(read.hasNewerInBuffer, "read.hasNewerInBuffer");
    // Name the tab: it may not be the active one by the time the hint is used.
    const scopeArgs = paneScope(window.ref, tab.ref, pane.ref);
    const span = Math.max(20, Math.min(200, lines.length || 80));
    const olderNav =
      hasOlder && startLine > 1
        ? {
            command: "read",
            args: [
              ...scopeArgs,
              `--from-line=${Math.max(1, startLine - span)}`,
              `--to-line=${startLine - 1}`,
            ],
          }
        : null;
    const newerNav =
      hasNewer && endLine < totalLines
        ? {
            command: "read",
            args: [
              ...scopeArgs,
              `--from-line=${endLine + 1}`,
              `--to-line=${Math.min(totalLines, endLine + span)}`,
            ],
          }
        : null;
    return {
      ...base,
      window,
      tab,
      pane,
      read: {
        source,
        mode: asString(read.mode, "read.mode"),
        totalLines,
        startLine,
        endLine,
        returnedLines: lines.length,
        lines,
        hasOlderInBuffer: hasOlder,
        hasNewerInBuffer: hasNewer,
        selectedText: asString(read.selectedText, "read.selectedText", true),
      },
      navigation: {
        older: olderNav,
        newer: newerNav,
        scrollUp:
          pane.scrollable &&
          (pane.scrollPosition === null || pane.scrollPosition > 0)
            ? { command: "scroll", args: ["up", ...scopeArgs] }
            : null,
      },
      coverage: {
        scope: tab.active ? "exposed-terminal-buffer" : "hidden-tab-buffer",
        complete: false,
        totalExposedLines: totalLines,
        returnedLines: lines.length,
      },
    };
  }

  if (operation === "search") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const search = asObject(receipt.search, "search");
    requireField(Array.isArray(search.panes), "search.panes");
    const panes = search.panes.map((entry) => {
      asObject(entry, "search.paneEntry");
      const pane = projectPane(entry.pane, window.ref, tab.ref);
      requireField(Array.isArray(entry.matches), "search.matches");
      const matches = entry.matches.map((m) => {
        asObject(m, "search.match");
        const line = asInt(m.line, "match.line");
        return {
          line,
          text: asString(m.text, "match.text"),
          before: Array.isArray(m.before)
            ? m.before.map((b) => ({
                line: asInt(b.line, "before.line"),
                text: asString(b.text, "before.text"),
              }))
            : [],
          after: Array.isArray(m.after)
            ? m.after.map((a) => ({
                line: asInt(a.line, "after.line"),
                text: asString(a.text, "after.text"),
              }))
            : [],
          navigation: {
            command: "read",
            args: [
              ...paneScope(window.ref, tab.ref, pane.ref),
              `--from-line=${Math.max(1, line - 15)}`,
              `--to-line=${line + 15}`,
            ],
          },
        };
      });
      return {
        pane,
        totalMatches: asInt(entry.totalMatches, "search.pane.totalMatches"),
        matches,
      };
    });
    const source = checkRoute(search.source, {
      window,
      tab,
      panes: panes.map((entry) => entry.pane),
      receipt,
      asked,
    });
    return {
      ...base,
      window,
      tab,
      search: {
        source,
        query: asString(search.query, "search.query"),
        ignoreCase: asBool(search.ignoreCase, "search.ignoreCase"),
        allPanes: asBool(search.allPanes, "search.allPanes"),
        context: asInt(search.context, "search.context"),
        limit: asInt(search.limit, "search.limit"),
        totalMatches: asInt(search.totalMatches, "search.totalMatches"),
        truncated: asBool(search.truncated, "search.truncated"),
        panes,
      },
      coverage: {
        scope: !tab.active
          ? "hidden-tab-buffer"
          : search.allPanes
            ? "exposed-active-tab-buffers"
            : "exposed-terminal-buffer",
        complete: false,
        scannedPanes: panes.length,
        totalMatches: search.totalMatches,
      },
    };
  }

  if (operation === "scroll") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const pane = projectPane(receipt.pane, window.ref, tab.ref);
    const scroll = asObject(receipt.scroll, "scroll");
    return {
      ...base,
      window,
      tab,
      pane,
      scroll: {
        direction: asString(scroll.direction, "scroll.direction"),
        requestedPages: asInt(scroll.requestedPages, "scroll.requestedPages"),
        completedSteps: asInt(scroll.completedSteps, "scroll.completedSteps"),
        beforePosition: asNumber(
          scroll.beforePosition,
          "scroll.beforePosition",
          true
        ),
        afterPosition: asNumber(
          scroll.afterPosition,
          "scroll.afterPosition",
          true
        ),
        stopReason: asString(scroll.stopReason, "scroll.stopReason"),
      },
    };
  }

  if (operation === "new-window") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const pane = projectPane(receipt.pane, window.ref, tab.ref);
    const created = asObject(receipt.created, "created");
    const windowCountBefore = asInt(
      created.windowCountBefore,
      "created.windowCountBefore"
    );
    const windowCountAfter = asInt(
      created.windowCountAfter,
      "created.windowCountAfter"
    );
    // Another window may close meanwhile, so the count need not grow, but it cannot be zero.
    if (windowCountAfter < 1)
      throw new Error("new-window reported a window but counted none");
    return {
      ...base,
      window,
      tab,
      pane,
      created: { windowCountBefore, windowCountAfter },
    };
  }

  if (operation === "new-tab") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const created = asObject(receipt.created, "created");
    return {
      ...base,
      window,
      tab,
      created: {
        tabCountBefore: asInt(created.tabCountBefore, "created.tabCountBefore"),
        tabCountAfter: asInt(created.tabCountAfter, "created.tabCountAfter"),
        paneCountAfter: asInt(created.paneCountAfter, "created.paneCountAfter"),
      },
    };
  }

  if (operation === "split") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const pane = projectPane(receipt.pane, window.ref, tab.ref);
    const created = asObject(receipt.created, "created");
    return {
      ...base,
      window,
      tab,
      pane,
      created: {
        direction: asString(created.direction, "created.direction"),
        paneCountBefore: asInt(
          created.paneCountBefore,
          "created.paneCountBefore"
        ),
        paneCountAfter: asInt(created.paneCountAfter, "created.paneCountAfter"),
      },
    };
  }

  if (operation === "wait") {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const ref = asString(asObject(receipt.pane, "pane").ref, "pane.ref");
    // Positions and tab numbers can change during a wait, so only the id says which pane it was.
    requireField(isPaneId(ref), `wait: pane ${ref} was not named by id`);
    requireField(
      !isPaneId(asked) || asked === ref,
      `asked for pane ${asked}, observed ${ref}`
    );
    requireField(!receipt.focusReturn, "wait: focus was moved");
    const wait = projectWait(receipt.wait);
    return {
      ...base,
      window,
      tab,
      pane: {
        ref,
        navigation:
          wait.outcome === "closed"
            ? null
            : {
                read: {
                  command: "read",
                  args: paneScope(window.ref, tab.ref, ref),
                },
              },
      },
      wait,
    };
  }

  if (["send", "send-key", "prompt"].includes(operation)) {
    const window = projectWindow(receipt.window);
    const tab = projectTab(receipt.tab, window.ref);
    const delivery = asObject(receipt.delivery, "delivery");
    // Keystrokes go to the focused pane, so that pane has to be the target. AppleScript names
    // the pane it writes to instead.
    const scripted = delivery.method === "applescript";
    const pane = scripted
      ? projectPane(receipt.pane, window.ref, tab.ref)
      : projectFocusedPane(
          receipt.pane,
          window.ref,
          tab.ref,
          "delivery target"
        );
    checkRoute(scripted ? "applescript" : "accessibility", {
      window,
      tab,
      panes: [pane],
      receipt,
      asked,
    });
    return {
      ...base,
      window,
      tab,
      pane,
      ...(operation === "prompt"
        ? { prompt: projectPrompt(receipt.prompt, delivery, tab, unlabelled) }
        : {}),
      inputMayHaveBeenSent: asBool(
        receipt.inputMayHaveBeenSent,
        "inputMayHaveBeenSent"
      ),
      ...(receipt.clipboardRestoration
        ? {
            clipboardRestoration: asString(
              receipt.clipboardRestoration,
              "clipboardRestoration"
            ),
          }
        : {}),
      delivery: {
        method: asString(delivery.method, "delivery.method"),
        submit: asBool(delivery.submit, "delivery.submit"),
        characterCountBefore: asInt(
          delivery.characterCountBefore,
          "delivery.characterCountBefore"
        ),
        characterCountAfter: asInt(
          delivery.characterCountAfter,
          "delivery.characterCountAfter"
        ),
        cursorLineBefore: asInt(
          delivery.cursorLineBefore,
          "delivery.cursorLineBefore",
          true
        ),
        cursorLineAfter: asInt(
          delivery.cursorLineAfter,
          "delivery.cursorLineAfter",
          true
        ),
        bufferChanged: asBool(delivery.bufferChanged, "delivery.bufferChanged"),
      },
    };
  }

  throw new Error(`Unsupported receipt operation: ${operation}`);
}
