import { describe, expect, test } from "bun:test";
import {
  DEFAULT_WAIT_SECONDS,
  NAMED_KEYS,
  formatOutput,
  parseCLI,
  stripTerminalControls,
} from "./iterm-format.mjs";
import { compactOutput } from "./iterm-output.mjs";

describe("parseCLI", () => {
  test("parses all supported commands and flags", () => {
    expect(parseCLI(["permissions"])).toMatchObject({
      args: ["permissions"],
      format: "text",
      interaction: "background",
    });
    expect(
      parseCLI(["permissions", "--request", "--format=json"])
    ).toMatchObject({
      args: ["permissions", "--request"],
      format: "json",
    });
    expect(
      parseCLI([
        "inspect",
        "--ui",
        "--filter=AXTabGroup",
        "--limit=40",
        "--depth=12",
      ])
    ).toMatchObject({
      args: ["inspect"],
      ui: { filter: "AXTabGroup", limit: 40, depth: 12 },
    });
    expect(
      parseCLI([
        "read",
        "--window=w:1001",
        "--tab=t2",
        "--pane=p2",
        "--visible",
      ])
    ).toMatchObject({
      args: ["read"],
      windowRef: "w:1001",
      tabRef: "t2",
      paneRef: "p2",
      visible: true,
    });
    expect(parseCLI(["read", "--from-line=10", "--to-line=50"])).toMatchObject({
      args: ["read"],
      fromLine: 10,
      toLine: 50,
    });
    expect(
      parseCLI([
        "search",
        "TypeError",
        "--all-panes",
        "--ignore-case",
        "--context=3",
        "--limit=25",
      ])
    ).toMatchObject({
      args: ["search", "TypeError"],
      allPanes: true,
      ignoreCase: true,
      contextLines: 3,
      searchLimit: 25,
    });
    expect(parseCLI(["search", "--", "--format=json"])).toMatchObject({
      args: ["search", "--format=json"],
      format: "text",
    });
    expect(parseCLI(["scroll", "up", "--pages=4", "--pane=p1"])).toMatchObject({
      args: ["scroll", "up"],
      pages: 4,
      paneRef: "p1",
    });
    expect(
      parseCLI([
        "send",
        "--text=git status",
        "--submit",
        "--interaction=foreground",
      ])
    ).toMatchObject({
      args: ["send"],
      text: "git status",
      submit: true,
      interaction: "foreground",
    });
    expect(parseCLI(["send-key", "ctrl-c", "--pane=p1"])).toMatchObject({
      args: ["send-key", "ctrl-c"],
      paneRef: "p1",
    });
    expect(
      parseCLI([
        "prompt",
        "--text=run the tests",
        "--from=build agent",
        "--pane=p1",
      ])
    ).toMatchObject({
      args: ["prompt"],
      text: "run the tests",
      from: "build agent",
      paneRef: "p1",
    });
    expect(parseCLI(["split", "vertical", "--window=w1"])).toMatchObject({
      args: ["split", "vertical"],
      windowRef: "w1",
    });
  });

  test("prompt sends the same plain text with or without the legacy flag", () => {
    const args = ["prompt", "--text=  Run **all** the tests\r\nthen stop  "];
    const plain = parseCLI(args);
    expect(plain.text).toBe("Run **all** the tests\nthen stop");
    expect(plain.from).toBeUndefined();
    expect(parseCLI([...args, "--no-label"])).toEqual(plain);
    expect(parseCLI([...args, "--from=build agent"])).toEqual({
      ...plain,
      from: "build agent",
    });
    expect(parseCLI(["send", "--text=  /clear  "]).text).toBe("  /clear  ");
  });

  test.each([
    " /clear",
    "!ls",
    "# note",
    "&task",
    "?",
    "@file",
    ":q",
    "\\x",
    "Exit",
    " QUIT ",
  ])("prompt refuses agent command %j with every sender option", (text) => {
    for (const flags of [[], ["--from=build agent"], ["--no-label"]]) {
      expect(() => parseCLI(["prompt", `--text=${text}`, ...flags])).toThrow(
        "run it as a command"
      );
    }
  });

  test.each([
    [["--interaction=foreground", "permissions"], "foreground"],
    [["--interaction=foreground", "inspect"], "foreground"],
    [["--interaction=foreground", "windows"], "foreground"],
    [["read", "--visible", "--tail=20"], "--visible cannot be combined"],
    [["read", "--tail=20", "--from-line=1"], "--tail cannot be combined"],
    [["read", "--from-line=50", "--to-line=10"], "--to-line must be greater"],
    [
      ["search", "err", "--all-panes", "--pane=p1"],
      "--all-panes cannot be combined",
    ],
    [
      ["scroll", "top", "--pages=2"],
      "--pages requires scroll up or scroll down",
    ],
    [["scroll", "sideways"], "scroll requires up, down, top or bottom"],
    [["split", "diagonal"], "split requires horizontal or vertical"],
    [["send"], "send requires --text=TEXT"],
    [["send", "--text=bad\u0007bell"], "control characters"],
    [["read", "--text=hi"], "--text requires send or prompt"],
    [["prompt"], "prompt requires --text=TEXT"],
    [["prompt", "--text= \n "], "text other than whitespace"],
    [["prompt", "--text=a\tb"], "cannot contain tabs"],
    [["prompt", "--text=hi", "--submit"], "prompt always types and submits"],
    [
      ["prompt", "--text=hi", "--allow-clipboard"],
      "prompt always types and submits",
    ],
    [["prompt", "--text=hi", "--from="], "--from"],
    [
      ["prompt", "--text=hi", "--from=a] b"],
      "--from accepts at most 60 characters without brackets",
    ],
    [["send", "--text=hi", "--from=build agent"], "--from requires prompt"],
    [["send", "--text=hi", "--no-label"], "--no-label requires prompt"],
    [
      ["prompt", "--text=hi", "--no-label", "--from=build agent"],
      "cannot be combined with --from",
    ],
    [
      ["prompt", "--text=hi", "--no-label", "--no-label"],
      "--no-label only once",
    ],
    [["send-key", "cmd-q"], "Unsupported key"],
    [["focus-pane", "pane1"], "Pane reference"],
    [["focus-pane", "p:PANE-0001"], "needs a pane on screen"],
    [["scroll", "up", "--pane=p:PANE-0001"], "needs a pane on screen"],
    [["split", "vertical", "--pane=p:PANE-0001"], "needs a pane on screen"],
    [["read", "--pane=p:"], "Pane reference"],
    [["read", "--pane=p:PANE 0001"], "Pane reference"],
    [["read", '--pane=p:PANE"0001'], "Pane reference"],
    [["read", "--pane=p:PANE-0001", "--visible"], "without showing it"],
    [
      ["read", "--pane=p:PANE-0001", "--interaction=foreground"],
      "without showing it",
    ],
    [
      ["send", "--text=hi", "--pane=p:PANE-0001", "--allow-clipboard"],
      "without showing it",
    ],
    [
      ["search", "err", "--all-panes", "--pane=p:PANE-0001"],
      "--all-panes cannot be combined",
    ],
    [["wait"], "wait requires --pane, --tab or --window"],
    [["wait", "--timeout=5"], "wait requires --pane, --tab or --window"],
    [
      ["wait", "--tab=t2", "--timeout=0"],
      "--timeout must be an integer from 1 to 3600",
    ],
    [
      ["wait", "--tab=t2", "--timeout=3601"],
      "--timeout must be an integer from 1 to 3600",
    ],
    [
      ["wait", "--tab=t2", "--timeout=5", "--timeout=6"],
      "Specify --timeout only once",
    ],
    [["wait", "t2"], "wait does not accept positional arguments"],
    [["wait", "--tab=t2", "--interaction=foreground"], "foreground"],
    [["read", "--timeout=5"], "--timeout requires wait"],
    [["tabs", "--tab=t1"], "tabs does not accept --tab"],
    [["tabs", "--match="], "--match requires 1 to 200 characters"],
    [["read", "--match=dev"], "--match requires tabs"],
    [["read", "--processes"], "--processes requires tabs"],
    [["tabs", "--processes", "--processes"], "Specify --processes only once"],
    [["tabs", "--processes=yes"], "Unknown option"],
    [["windows", "--window=w1"], "windows does not accept --window"],
    [["new-window", "--window=w1"], "new-window does not accept --window"],
    [["new-window", "--tab=t1"], "new-window does not accept --tab"],
    [["new-window", "--pane=p1"], "new-window does not accept --pane"],
    [["inspect", "--filter=AXButton"], "require inspect --ui"],
    [["read", "--limit=10"], "--limit requires inspect --ui or search"],
    [["read", "--format=xml"], "Unknown output format"],
  ])("rejects invalid invocation %j", (argv, expected) => {
    expect(() => parseCLI(argv)).toThrow(expected);
  });

  test("wait has a time limit unless one is given", () => {
    expect(parseCLI(["wait", "--pane=p:PANE-0001"])).toMatchObject({
      args: ["wait"],
      paneRef: "p:PANE-0001",
      timeout: DEFAULT_WAIT_SECONDS,
    });
    expect(parseCLI(["wait", "--window=w:1001", "--timeout=600"]).timeout).toBe(
      600
    );
    expect(parseCLI(["read"]).timeout).toBeUndefined();
  });

  test("named key allowlist excludes destructive command shortcuts", () => {
    expect(NAMED_KEYS.has("ctrl-c")).toBe(true);
    expect(NAMED_KEYS.has("enter")).toBe(true);
    expect(NAMED_KEYS.has("cmd-w")).toBe(false);
    expect(NAMED_KEYS.has("cmd-q")).toBe(false);
  });
});

describe("formatting and ANSI stripping", () => {
  test("strips ANSI CSI, OSC and bidi controls from terminal text", () => {
    const dirty = "\x1b[31merror\x1b[0m \x1b]0;title\x07\u202esafe\r\nnext";
    expect(stripTerminalControls(dirty)).toBe("error safe\nnext");
  });

  test("renders concise read text with line numbers and navigation hints", () => {
    const compact = compactOutput(
      {
        operation: "read",
        status: "ok",
        observedAt: "2026-01-31T10:00:00Z",
        window: {
          index: 1,
          ref: "w:1001",
          windowId: 1001,
          title: "zsh (example)",
          subrole: "AXStandardWindow",
          main: true,
          focused: true,
          minimized: false,
          fullscreen: false,
          modal: false,
          tabCount: 2,
          paneCount: 1,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
        },
        tab: {
          index: 1,
          ref: "t1",
          title: "zsh (example)",
          active: true,
          implicit: false,
          hasCloseButton: true,
          canPress: true,
        },
        pane: {
          index: 1,
          ref: "p1",
          description: "shell",
          cwd: "/Users/example/project",
          focused: true,
          bounds: { x: 0, y: 30, width: 800, height: 570 },
          characterCount: 120,
          lineCount: 100,
          cursorLine: 99,
          selectedTextLength: 0,
          scrollPosition: 1,
          scrollBarHidden: false,
          scrollBarSettable: true,
          scrollable: true,
          scrollActions: ["AXScrollUpByPage", "AXScrollDownByPage"],
          visibleCharacterRange: { location: 0, length: 120 },
          selectedTextRange: { location: 120, length: 0 },
        },
        read: {
          source: "accessibility",
          mode: "tail",
          totalLines: 100,
          startLine: 99,
          endLine: 100,
          lines: ["\x1b[32mPASS\x1b[0m tests", "$ "],
          hasOlderInBuffer: true,
          hasNewerInBuffer: false,
          selectedText: null,
        },
      },
      "read"
    );
    const rendered = formatOutput(compact, "text");
    expect(rendered).toContain("Terminal w:1001/t1/p1");
    expect(rendered).toContain("cwd=/Users/example/project");
    expect(rendered).toContain("99 | PASS tests");
    expect(rendered).toContain(
      "Older: read --window=w:1001 --tab=t1 --pane=p1 --from-line=79 --to-line=98"
    );
    expect(rendered).not.toContain("Focus:");
    expect(rendered).not.toContain("hidden tab");
    for (const [focusReturn, line] of [
      [
        {
          state: "returned",
          returned: ["window", "app"],
          userIntervened: false,
        },
        "Focus: handed back window, the previous app.",
      ],
      [
        {
          state: "incomplete",
          returned: [],
          missed: ["tab"],
          userIntervened: true,
        },
        "Focus: could not hand back tab; the user may need to switch back.",
      ],
      [
        { state: "left-to-user", returned: [], userIntervened: true },
        "Focus: left alone because the user clicked in iTerm2 meanwhile.",
      ],
    ])
      expect(formatOutput({ ...compact, focusReturn }, "text")).toContain(line);
  });

  test("renders tabs across windows with the command that reaches each one", () => {
    const window = (index, main) => ({
      index,
      ref: `w:100${index}`,
      windowId: 1000 + index,
      title: "zsh (example)",
      subrole: "AXStandardWindow",
      main,
      focused: main,
      minimized: false,
      fullscreen: false,
      modal: false,
      tabCount: 2,
      paneCount: 1,
      bounds: null,
    });
    const tab = (index, title, active) => ({
      index,
      ref: `t${index}`,
      title,
      active,
      implicit: false,
      hasCloseButton: true,
      canPress: true,
    });
    const receipt = {
      operation: "tabs",
      status: "ok",
      observedAt: "2026-01-31T10:00:00Z",
      match: null,
      windowCount: 2,
      totalTabs: 3,
      windows: [
        {
          window: window(1, true),
          tabs: [tab(1, "editor", true), tab(2, "dev server", false)],
        },
        { window: window(2, false), tabs: [tab(1, "logs", true)] },
      ],
    };
    const rendered = formatOutput(compactOutput(receipt, "tabs"), "text");
    expect(rendered).toContain("iTerm2 tabs: 3 tabs in 2 windows.");
    expect(rendered).toContain("w:1001  zsh (example)  [main]:");
    expect(rendered).toContain("- *t1  editor · read --window=w:1001 --tab=t1");
    expect(rendered).toContain(
      "-  t2  dev server · switch-tab t2 --window=w:1001"
    );
    expect(rendered).toContain("- *t1  logs · read --window=w:1002 --tab=t1");

    const matched = {
      ...receipt,
      match: "dev",
      windows: [
        { window: window(1, true), tabs: [tab(2, "dev server", false)] },
      ],
    };
    expect(formatOutput(compactOutput(matched, "tabs"), "text")).toContain(
      '1 tab title matching "dev" (searched 3 tabs in 2 windows).'
    );

    const session = {
      tty: "ttys001",
      program: "node",
      shellOnly: false,
      runningSeconds: 307,
      cwd: null,
    };
    const observed = compactOutput(receipt, "tabs");
    observed.windows[0].tabs[0].sessions = [{ ...session, ref: "p:PANE-0001" }];
    observed.windows[0].tabs[1].sessions = [
      { ...session, ref: "p:PANE-0002" },
      { ...session, ref: "p:PANE-0003", program: "less" },
    ];
    const running = formatOutput(
      { ...observed, processes: { status: "ok" } },
      "text"
    );
    expect(running).toContain(
      "--window=w:1001\n       running node for 5m\n         p:PANE-0002\n       running less for 5m\n         p:PANE-0003\n"
    );
    expect(running).not.toContain("PANE-0001");
    expect(running).not.toContain("Running programs");
    expect(rendered).not.toContain("running");

    const partial = {
      status: "partial",
      reason: "The tabs of w:1002 changed",
      next: "Rerun it.",
    };
    expect(formatOutput({ ...observed, processes: partial }, "text")).toContain(
      "Running programs incomplete: The tabs of w:1002 changed.\nNext: Rerun it."
    );
    expect(
      formatOutput(
        { ...observed, processes: { ...partial, status: "unavailable" } },
        "text"
      )
    ).toContain("Running programs unavailable:");
  });

  test("renders send failure with inputMayHaveBeenSent warning", () => {
    const compact = compactOutput(
      {
        operation: "send",
        status: "stopped",
        error: "Window changed mid-send",
        inputMayHaveBeenSent: true,
        typed: { characters: 12, of: 40 },
        next: "Read the pane before retrying.",
      },
      "send"
    );
    const rendered = formatOutput(compact, "text");
    expect(rendered).toContain("Stopped (send): Window changed mid-send");
    expect(rendered).toContain("input may already have reached the terminal");
    expect(rendered).toContain("Typed 12 of 40 characters.");
  });
});
