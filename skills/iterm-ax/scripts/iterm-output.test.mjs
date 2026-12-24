import { describe, expect, test } from "bun:test";
import { formatOutput } from "./iterm-format.mjs";
import { compactOutput, waitExitCode } from "./iterm-output.mjs";

const sampleWindow = {
  index: 1,
  ref: "w:1001",
  windowId: 1001,
  title: "zsh (example)",
  subrole: "AXStandardWindow",
  main: true,
  focused: false,
  minimized: false,
  fullscreen: false,
  modal: false,
  tabCount: 2,
  paneCount: 2,
  bounds: { x: 10, y: 20, width: 900, height: 600 },
};

const sampleTab = {
  index: 1,
  ref: "t1",
  title: "zsh (example)",
  active: true,
  implicit: false,
  hasCloseButton: true,
  canPress: true,
};

const samplePane = {
  index: 1,
  ref: "p1",
  description: "shell",
  cwd: "/Users/example/project",
  focused: true,
  bounds: { x: 10, y: 50, width: 450, height: 570 },
  characterCount: 400,
  lineCount: 20,
  cursorLine: 19,
  selectedTextLength: 0,
  scrollPosition: 0.5,
  scrollBarHidden: false,
  scrollBarSettable: true,
  scrollable: true,
  scrollActions: ["AXScrollUpByPage", "AXScrollDownByPage"],
  visibleCharacterRange: { location: 0, length: 400 },
  selectedTextRange: { location: 400, length: 0 },
};

describe("compactOutput validation and projection", () => {
  test("projects permissions receipts cleanly", () => {
    const out = compactOutput(
      {
        operation: "permissions",
        status: "ready",
        permissionScope: "current-execution-context",
        accessibilityTrusted: true,
        postEventAccess: true,
        accessibilityProbe: {
          status: "accessible",
          checkedAttributes: ["AXRole", "AXChildren", "AXWindows"],
          childCount: 3,
          windowCount: 1,
        },
        promptRequested: false,
        settingsOpenRequested: false,
        executable: "/tmp/iterm",
        next: "Run the requested command.",
        note: "Context scoped.",
      },
      "permissions"
    );
    expect(out.schemaVersion).toBe(1);
    expect(out.status).toBe("ready");
    expect(out.accessibilityProbe.windowCount).toBe(1);
  });

  test("projects windows, tabs, panes and navigation hints", () => {
    const windows = compactOutput(
      {
        operation: "windows",
        status: "ok",
        observedAt: "2026-01-31T10:00:00Z",
        windows: [sampleWindow],
      },
      "windows"
    );
    expect(windows.coverage).toEqual({
      scope: "exposed-iterm2-windows",
      complete: false,
      observedCount: 1,
    });
    expect(windows.windows[0].navigation.tabs).toEqual({
      command: "tabs",
      args: ["--window=w:1001"],
    });

    const panes = compactOutput(
      {
        operation: "panes",
        status: "ok",
        observedAt: "2026-01-31T10:00:00Z",
        window: sampleWindow,
        tab: sampleTab,
        tabSwitched: false,
        source: "accessibility",
        panes: [samplePane],
      },
      "panes"
    );
    expect(panes.panes[0].cwd).toBe("/Users/example/project");
    expect(panes.panes[0].navigation.read).toEqual({
      command: "read",
      args: ["--window=w:1001", "--tab=t1", "--pane=p1"],
    });
  });

  test("reports the window that was opened and says when it lost the keyboard", () => {
    const receipt = {
      operation: "new-window",
      status: "ok",
      observedAt: "2026-01-31T10:00:00Z",
      window: { ...sampleWindow, ref: "w:1002", windowId: 1002, focused: true },
      tab: sampleTab,
      pane: samplePane,
      created: { windowCountBefore: 1, windowCountAfter: 2 },
    };
    const text = formatOutput(compactOutput(receipt, "new-window"), "text");
    expect(text).toContain("Opened window w:1002 (1 → 2 windows).");
    expect(text).toContain("Read: read --window=w:1002 --tab=t1 --pane=p1");
    expect(text).not.toContain("does not have the keyboard");

    const behind = {
      ...receipt,
      window: { ...receipt.window, focused: false },
    };
    expect(formatOutput(compactOutput(behind, "new-window"), "text")).toContain(
      "does not have the keyboard"
    );
    const none = {
      ...receipt,
      created: { windowCountBefore: 1, windowCountAfter: 0 },
    };
    expect(() => compactOutput(none, "new-window")).toThrow("counted none");
  });

  test("projects search matches with read-range navigation hints", () => {
    const out = compactOutput(
      {
        operation: "search",
        status: "ok",
        requested: "Error",
        observedAt: "2026-01-31T10:00:00Z",
        window: sampleWindow,
        tab: sampleTab,
        search: {
          source: "accessibility",
          query: "Error",
          ignoreCase: false,
          allPanes: false,
          context: 1,
          limit: 50,
          totalMatches: 1,
          truncated: false,
          panes: [
            {
              pane: samplePane,
              totalMatches: 1,
              matches: [
                {
                  line: 12,
                  text: "TypeError: boom",
                  before: [{ line: 11, text: "running test" }],
                  after: [{ line: 13, text: "  at index.js:1" }],
                },
              ],
            },
          ],
        },
      },
      "search",
      "Error"
    );
    expect(out.search.panes[0].matches[0].navigation).toEqual({
      command: "read",
      args: [
        "--window=w:1001",
        "--tab=t1",
        "--pane=p1",
        "--from-line=1",
        "--to-line=27",
      ],
    });
  });

  const ok = (operation, fields, asked, options) =>
    compactOutput(
      {
        operation,
        status: "ok",
        observedAt: "2026-01-31T10:00:00Z",
        window: sampleWindow,
        tab: sampleTab,
        ...fields,
      },
      operation,
      null,
      asked,
      options
    );
  const secondPane = { ...samplePane, index: 2, ref: "p2", focused: false };
  const panesReceipt = (...panes) =>
    ok("panes", { tabSwitched: false, source: "accessibility", panes });
  const singlePaneWindow = { ...sampleWindow, paneCount: 1 };
  const hiddenTab = { ...sampleTab, index: 2, ref: "t2", active: false };
  const hiddenPane = {
    ...samplePane,
    columns: 80,
    rows: 24,
    focused: null,
    bounds: null,
    cursorLine: null,
    scrollPosition: null,
    scrollBarHidden: null,
    scrollBarSettable: false,
    scrollable: false,
    scrollActions: [],
    visibleCharacterRange: null,
    selectedTextRange: null,
  };
  const byId = (n) => ({ ...hiddenPane, index: null, ref: `p:PANE-000${n}` });

  test("accepts one focused pane or unknown focus, never several focused panes", () => {
    expect(
      panesReceipt(samplePane, secondPane).panes.map((p) => p.focused)
    ).toEqual([true, false]);
    const unknown = panesReceipt(
      { ...samplePane, focused: null },
      { ...secondPane, focused: null }
    );
    expect(unknown.panes.map((p) => p.focused)).toEqual([null, null]);
    expect(() =>
      panesReceipt(samplePane, { ...secondPane, focused: true })
    ).toThrow("more than one pane reported as focused");
  });

  const delivery = {
    method: "cg-unicode-events",
    submit: false,
    characterCountBefore: 1,
    characterCountAfter: 5,
    cursorLineBefore: 1,
    cursorLineAfter: 1,
    bufferChanged: true,
  };

  test.each(["send", "send-key"])(
    "%s must have reached a pane verified as focused",
    (operation) => {
      const receipt = (pane) =>
        ok(operation, { inputMayHaveBeenSent: true, delivery, pane });
      expect(receipt(samplePane).pane.ref).toBe("p1");
      for (const focused of [false, null])
        expect(() => receipt({ ...samplePane, focused })).toThrow(
          "was not verified as focused"
        );
    }
  );

  const scripted = {
    ...delivery,
    method: "applescript",
    cursorLineBefore: null,
    cursorLineAfter: null,
  };

  test.each(["send", "send-key"])(
    "%s reaches a hidden pane by name and never moves focus",
    (operation) => {
      const receipt = (fields = {}, asked) =>
        ok(
          operation,
          {
            inputMayHaveBeenSent: true,
            delivery: scripted,
            tab: hiddenTab,
            pane: byId(1),
            ...fields,
          },
          asked
        );
      const out = receipt({}, "p:PANE-0001");
      expect(out.pane).toMatchObject({
        ref: "p:PANE-0001",
        index: null,
        focused: null,
      });
      const text = formatOutput(out, "text");
      expect(text).toContain("w:1001/t2/p:PANE-0001 via applescript.");
      expect(text).toContain("Buffer: 1 → 5 chars (changed=true).");
      expect(text).toContain("The tab is hidden and was not switched to.");
      expect(text).toContain("Read: read --pane=p:PANE-0001");
      expect(formatOutput(receipt({ tab: sampleTab }), "text")).not.toContain(
        "hidden"
      );
      expect(
        receipt({ window: singlePaneWindow, pane: hiddenPane }).pane.ref
      ).toBe("p1");

      expect(() => receipt({}, "p:PANE-0002")).toThrow(
        "asked for pane p:PANE-0002, observed p:PANE-0001"
      );
      expect(() => receipt({ pane: hiddenPane })).toThrow(
        "named by its position"
      );
      expect(() =>
        receipt({ window: singlePaneWindow, pane: hiddenPane, tab: sampleTab })
      ).toThrow("named by its position");
      expect(() => receipt({ pane: { ...byId(1), focused: true } })).toThrow(
        "not known"
      );
      expect(() =>
        receipt({
          focusReturn: {
            state: "returned",
            returned: ["tab"],
            userIntervened: false,
          },
        })
      ).toThrow("focus was moved");
      expect(() =>
        receipt({ delivery, pane: { ...samplePane, ref: "p:PANE-0001" } })
      ).toThrow("is not showing");
      expect(() =>
        receipt({
          delivery,
          tab: sampleTab,
          pane: { ...samplePane, ref: "p:PANE-0001" },
        })
      ).toThrow("named by id");
    }
  );

  describe("wait", () => {
    const waited = {
      outcome: "finished",
      waitedSeconds: 12,
      timeoutSeconds: 60,
      frontPid: 4001,
      shellInFront: true,
      program: "zsh",
    };
    const receipt = (wait = {}, fields = {}, asked) =>
      ok(
        "wait",
        {
          tab: hiddenTab,
          pane: { ref: "p:PANE-0001" },
          wait: { ...waited, ...wait },
          ...fields,
        },
        asked
      );
    const agent = { shellInFront: false, program: "claude" };

    test.each([
      [{}, "Finished after 12s: w:1001/t2/p:PANE-0001 is at the zsh prompt", 0],
      [
        { ...agent, outcome: "idle" },
        "Ready after 12s: the agent in w:1001/t2/p:PANE-0001",
        0,
      ],
      [{ ...agent, outcome: "question" }, "leave the answer to the user", 4],
      [
        {
          outcome: "timed-out",
          waitedSeconds: 60,
          shellInFront: false,
          program: "make",
        },
        "is still running make",
        4,
      ],
      [
        { outcome: "closed", frontPid: null, program: null },
        "is no longer open",
        4,
      ],
    ])("reports %j", (wait, expected, exitCode) => {
      const out = receipt(wait, {}, "p:PANE-0001");
      expect(out.wait.ready).toBe(exitCode === 0);
      expect(waitExitCode(out.wait.outcome)).toBe(exitCode);
      const text = formatOutput(out, "text");
      expect(text).toContain(expected);
      expect(text.includes("Read: read --pane=p:PANE-0001")).toBe(
        out.wait.outcome !== "closed"
      );
    });

    test("keeps a program name from an ended process out of the way", () => {
      expect(formatOutput(receipt({ program: null }), "text")).toContain(
        "is at the shell prompt"
      );
    });

    test("rejects an outcome its own evidence contradicts", () => {
      expect(() => receipt({ outcome: "done" })).toThrow("wait.outcome done");
      expect(() => receipt({ shellInFront: false })).toThrow(
        "finished without a shell in front"
      );
      expect(() => receipt({ frontPid: null })).toThrow(
        "finished without a shell in front"
      );
      expect(() => receipt({ outcome: "idle" })).toThrow(
        "idle without an agent in front"
      );
      expect(() => receipt({ outcome: "question" })).toThrow(
        "question without an agent in front"
      );
      expect(() => receipt({ ...agent, outcome: "timed-out" })).toThrow(
        "timed-out after 12 of 60"
      );
      expect(() => receipt({}, {}, "p:PANE-0002")).toThrow(
        "asked for pane p:PANE-0002"
      );
      expect(() => receipt({}, { pane: { ref: "p1" } })).toThrow(
        "was not named by id"
      );
      expect(() =>
        receipt(
          {},
          {
            focusReturn: {
              state: "returned",
              returned: ["tab"],
              userIntervened: false,
            },
          }
        )
      ).toThrow("focus was moved");
    });
  });

  describe("prompt", () => {
    const prompt = {
      from: "build agent",
      message:
        "[Automated message from build agent via iterm-ax, not typed by the user] run the tests",
      outcome: "started",
      boxBefore: "empty",
      boxAfter: "",
    };
    const receipt = (fields = {}, sent = { submit: true }, pane = samplePane) =>
      ok("prompt", {
        inputMayHaveBeenSent: true,
        delivery: { ...delivery, ...sent },
        pane,
        prompt: { ...prompt, ...fields },
      });

    test.each([
      ["started", "The agent has started on it."],
      ["queued", "the message is queued"],
      ["unconfirmed", "do not resend"],
    ])("reports %s with what it means", (outcome, meaning) => {
      const out = receipt({ outcome });
      expect(out.prompt.outcome).toBe(outcome);
      const text = formatOutput(out, "text");
      expect(text).toContain(
        `Prompted the agent in w:1001/t1/p1 as build agent: ${outcome}.`
      );
      expect(text).toContain(meaning);
    });

    test("types over a suggestion by pane id only while its tab is hidden", () => {
      const scriptedPrompt = (boxBefore, tab = hiddenTab) =>
        ok("prompt", {
          tab,
          pane: byId(1),
          inputMayHaveBeenSent: true,
          delivery: { ...scripted, submit: true },
          prompt: { ...prompt, boxBefore },
        });
      for (const box of ["empty", "hint"])
        expect(formatOutput(scriptedPrompt(box), "text")).toContain(
          "The tab is hidden and was not switched to."
        );
      expect(scriptedPrompt("empty", sampleTab).prompt.boxBefore).toBe("empty");
      expect(() => scriptedPrompt("hint", sampleTab)).toThrow(
        "typed over existing text"
      );
      expect(() => scriptedPrompt("draft")).toThrow("typed over existing text");
      expect(receipt({ boxBefore: "hint" }).prompt.boxBefore).toBe("hint");
    });

    test("leaves the label out only when that was asked for", () => {
      const plain = (fields, unlabelled = true) =>
        ok(
          "prompt",
          {
            inputMayHaveBeenSent: true,
            delivery: { ...delivery, submit: true },
            pane: samplePane,
            prompt: {
              ...prompt,
              from: null,
              message: "run the tests",
              ...fields,
            },
          },
          undefined,
          { unlabelled }
        );
      expect(formatOutput(plain(), "text")).toContain(
        "Prompted the agent in w:1001/t1/p1 without a label: started."
      );
      expect(() => plain({}, false)).toThrow("missing its sender label");
      expect(() => plain({ from: "build agent" })).toThrow("was not asked for");
    });

    test("rejects a receipt that contradicts itself", () => {
      expect(() =>
        receipt({ boxAfter: prompt.message.replace(/ /g, "\n") })
      ).toThrow("still in the prompt box");
      expect(() => receipt({ boxAfter: null })).toThrow(
        "still in the prompt box"
      );
      expect(
        receipt({ boxAfter: null, outcome: "unconfirmed" }).prompt.boxAfter
      ).toBeNull();
      expect(() => receipt({ boxBefore: "draft" })).toThrow(
        "typed over existing text"
      );
      expect(() => receipt({ outcome: "delivered" })).toThrow("prompt.outcome");
      expect(() => receipt({ message: "run the tests" })).toThrow(
        "missing its sender label"
      );
      expect(() => receipt({ from: "someone else" })).toThrow(
        "missing its sender label"
      );
      expect(() => receipt({}, { submit: false })).toThrow("was not submitted");
      expect(() =>
        receipt({}, undefined, { ...samplePane, focused: false })
      ).toThrow("was not verified as focused");
    });
  });

  test("focus-pane must report the requested pane", () => {
    const focus = {
      requested: "p1",
      attempted: true,
      changed: true,
      steps: 1,
      from: "p2",
      to: "p1",
    };
    expect(ok("focus-pane", { pane: samplePane, focus }).focus.to).toBe("p1");
    expect(() =>
      ok("focus-pane", {
        pane: samplePane,
        focus: { ...focus, requested: "p2" },
      })
    ).toThrow("requested p2, observed p1");
  });

  const secondWindow = {
    ...sampleWindow,
    index: 2,
    ref: "w:1002",
    windowId: 1002,
    main: false,
  };
  const inactiveTab = {
    ...sampleTab,
    index: 2,
    ref: "t2",
    title: "server (example)",
    active: false,
  };
  const tabsReceipt = (fields) =>
    ok("tabs", {
      match: null,
      windowCount: 2,
      totalTabs: 3,
      windows: [
        { window: sampleWindow, tabs: [sampleTab, inactiveTab] },
        { window: secondWindow, tabs: [sampleTab] },
      ],
      ...fields,
    });

  test("groups tabs by window and scopes every hint to its window", () => {
    const out = tabsReceipt();
    expect(out.coverage).toEqual({
      scope: "exposed-tab-titles",
      complete: false,
      observedCount: 3,
    });
    expect(out.windows[0].tabs[1].navigation.switch.args).toEqual([
      "t2",
      "--window=w:1001",
    ]);
    expect(out.windows[1].tabs[0].navigation.read.args).toEqual([
      "--window=w:1002",
      "--tab=t1",
    ]);
    expect(
      tabsReceipt({
        match: "server",
        windows: [{ window: sampleWindow, tabs: [inactiveTab] }],
      }).coverage.observedCount
    ).toBe(1);
  });

  test("rejects tab lists that contradict themselves", () => {
    expect(() => tabsReceipt({ totalTabs: 4 })).toThrow("3 listed of 4");
    expect(() =>
      tabsReceipt({
        windows: [
          {
            window: sampleWindow,
            tabs: [sampleTab, { ...inactiveTab, active: true }, inactiveTab],
          },
        ],
      })
    ).toThrow("more than one active tab");
  });

  test("switch-tab must end on the requested tab in the main window", () => {
    const sw = {
      requested: "server",
      attempted: true,
      changed: true,
      tabChanged: true,
      windowChanged: true,
      from: "t2",
      to: "t1",
      fromWindow: "w:1002",
      toWindow: "w:1001",
    };
    expect(ok("switch-tab", { switch: sw }).switch).toEqual(sw);
    expect(() => ok("switch-tab", { switch: sw, tab: inactiveTab })).toThrow(
      "verified as active"
    );
    expect(() =>
      ok("switch-tab", { switch: sw, window: secondWindow })
    ).toThrow("verified as main");
  });

  test("a hidden tab is read without being shown, and a contradictory report is rejected", () => {
    const text = {
      source: "applescript",
      mode: "tail",
      totalLines: 40,
      startLine: 40,
      endLine: 40,
      lines: ["$ "],
      hasOlderInBuffer: true,
      hasNewerInBuffer: false,
      selectedText: null,
    };
    const receipt = (fields = {}, read = {}, asked) =>
      ok(
        "read",
        {
          window: singlePaneWindow,
          tab: hiddenTab,
          pane: hiddenPane,
          ...fields,
          read: { ...text, ...read },
        },
        asked
      );

    const out = receipt();
    expect(out.read.source).toBe("applescript");
    expect(out.coverage.scope).toBe("hidden-tab-buffer");
    expect(out.navigation.older.args).toContain("--tab=t2");
    expect(out.navigation.scrollUp).toBeNull();
    expect(formatOutput(out, "text")).toContain("hidden tab, not switched to");

    // A pane id outlives tab moves, so the hints name nothing else.
    const split = receipt(
      { window: sampleWindow, pane: byId(2) },
      {},
      "p:PANE-0002"
    );
    expect(split.navigation.older.args[0]).toBe("--pane=p:PANE-0002");
    expect(split.navigation.older.args.join(" ")).not.toMatch(/--window|--tab/);
    expect(split.pane.navigation).toEqual({
      read: { command: "read", args: ["--pane=p:PANE-0002"] },
      focus: null,
    });
    const showing = receipt({
      window: sampleWindow,
      tab: sampleTab,
      pane: byId(2),
    });
    expect(showing.coverage.scope).toBe("exposed-terminal-buffer");
    expect(formatOutput(showing, "text")).not.toContain("hidden");
    expect(() =>
      receipt({ window: sampleWindow, pane: byId(2) }, {}, "p:PANE-0001")
    ).toThrow("asked for pane p:PANE-0001");
    expect(() => receipt({ window: sampleWindow })).toThrow(
      "named by its position"
    );

    const listed = ok("panes", {
      tab: hiddenTab,
      tabSwitched: false,
      source: "applescript",
      panes: [byId(1), byId(2)],
    });
    expect(listed.coverage).toMatchObject({
      scope: "hidden-tab-panes",
      observedCount: 2,
    });
    const list = formatOutput(listed, "text");
    expect(list).toContain(", a hidden tab, not switched to:");
    expect(list).toContain(
      "- p:PANE-0002  [80x24, cwd=/Users/example/project, 20 lines] · read --pane=p:PANE-0002"
    );

    const search = ok("search", {
      window: singlePaneWindow,
      tab: hiddenTab,
      search: {
        source: "applescript",
        query: "x",
        ignoreCase: false,
        allPanes: true,
        context: 1,
        limit: 50,
        totalMatches: 0,
        truncated: false,
        panes: [{ pane: hiddenPane, totalMatches: 0, matches: [] }],
      },
    });
    expect(search.coverage.scope).toBe("hidden-tab-buffer");
    expect(formatOutput(search, "text")).toContain(
      "hidden tab, not switched to"
    );

    const focusReturn = {
      state: "returned",
      returned: ["tab"],
      userIntervened: false,
    };
    expect(() => receipt({ focusReturn })).toThrow("focus was moved");
    expect(() => receipt({ tab: sampleTab })).toThrow("named by its position");
    expect(() => receipt({}, { source: "accessibility" })).toThrow(
      "tab t2 is not showing"
    );
    expect(() => receipt({}, { source: "guess" })).toThrow("source guess");
    expect(() => receipt({}, { source: undefined })).toThrow(
      "source undefined"
    );
    expect(() => receipt({}, { mode: "visible" })).toThrow("no visible lines");
    expect(() =>
      receipt({ window: { ...singlePaneWindow, windowId: null } })
    ).toThrow("no window id");
    expect(() => receipt({ pane: { ...hiddenPane, ref: "p:../x" } })).toThrow(
      "pane.ref"
    );
  });

  test("projects handed-back focus and rejects contradictory reports", () => {
    const read = {
      source: "accessibility",
      mode: "tail",
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      lines: ["$ "],
      hasOlderInBuffer: false,
      hasNewerInBuffer: false,
      selectedText: null,
    };
    const receipt = (focusReturn) =>
      ok("read", { pane: samplePane, read, focusReturn });
    const returned = {
      state: "returned",
      returned: ["tab", "window"],
      userIntervened: false,
    };
    expect(receipt(returned).focusReturn).toEqual(returned);
    expect(
      receipt({ ...returned, state: "incomplete", missed: ["app"] }).focusReturn
        .missed
    ).toEqual(["app"]);
    expect(() => receipt({ ...returned, missed: ["app"] })).toThrow(
      "not handed back"
    );
    expect(() => receipt({ ...returned, state: "incomplete" })).toThrow(
      "not handed back"
    );
    expect(() => receipt({ ...returned, returned: [] })).toThrow(
      "nothing was handed back"
    );
    expect(() => receipt({ ...returned, returned: ["desktop"] })).toThrow(
      "focusReturn.returned"
    );
    expect(() => receipt({ ...returned, state: "fine" })).toThrow(
      "focusReturn.state"
    );
  });

  test("hides the scroll hint when there is no scrollback", () => {
    const read = {
      source: "accessibility",
      mode: "tail",
      totalLines: 1,
      startLine: 1,
      endLine: 1,
      lines: ["$ "],
      hasOlderInBuffer: false,
      hasNewerInBuffer: false,
      selectedText: null,
    };
    const hint = (scrollable) =>
      ok("read", { pane: { ...samplePane, scrollable }, read }).navigation
        .scrollUp;
    expect(hint(false)).toBeNull();
    expect(hint(true).args).toEqual([
      "up",
      "--window=w:1001",
      "--tab=t1",
      "--pane=p1",
    ]);
  });

  test("a stopped send reports how much was typed", () => {
    const stopped = (typed) =>
      compactOutput(
        {
          operation: "send",
          status: "stopped",
          error: "stopped",
          inputMayHaveBeenSent: true,
          typed,
        },
        "send"
      );
    expect(stopped({ characters: 12, of: 40 }).typed).toEqual({
      characters: 12,
      of: 40,
    });
    expect(() => stopped({ characters: 41, of: 40 })).toThrow(
      "typed.characters range"
    );
  });

  test("rejects malformed native receipts", () => {
    expect(() => compactOutput(null, "windows")).toThrow(
      "Invalid iTerm2 receipt"
    );
    expect(() =>
      compactOutput(
        {
          operation: "windows",
          status: "ok",
          observedAt: "2026-01-31T10:00:00Z",
          windows: "bad",
        },
        "windows"
      )
    ).toThrow("windows array");
    expect(() =>
      compactOutput(
        {
          operation: "unknown-op",
          status: "ok",
          observedAt: "2026-01-31T10:00:00Z",
        },
        "unknown-op"
      )
    ).toThrow("Unsupported receipt operation");
  });
});
