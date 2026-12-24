#!/usr/bin/env bun
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseCLI, formatOutput, NAMED_KEYS } from "./iterm-format.mjs";
import { compactOutput, waitExitCode } from "./iterm-output.mjs";
import { compactUIOutput, formatUIOutput } from "./iterm-ui.mjs";
import { acquireLock, DEFAULT_LOCK_TIMEOUT } from "./iterm-lock.mjs";
import { foregroundEvidence, nativeCommandArgs } from "./iterm-interaction.mjs";
import { createProcessRunner } from "./iterm-process.mjs";
import {
  attachPrograms,
  nameProgram,
  readPrograms,
} from "./iterm-programs.mjs";
import {
  ITERM_NATIVE_BUNDLE,
  captureNativeBundle,
  buildNativeBundle,
} from "./iterm-native-build.mjs";

const usage =
  "Usage: bun iterm.mjs [--format=text|json|full-json] [--interaction=background|foreground] [--lock-timeout=SECONDS] permissions [--request] | inspect [--ui [--filter=TEXT] [--limit=N] [--depth=N]] [--window=REF] | windows | tabs [--window=REF] [--match=TEXT] [--processes] | panes [--window=REF] [--tab=REF] | switch-window REF | switch-tab REF [--window=REF] | focus-pane pN [--window=REF] [--tab=REF] | read [--window=REF] [--tab=REF] [--pane=pN|p:ID] [--visible|--tail=N|--from-line=N --to-line=N] | search QUERY [--window=REF] [--tab=REF] [--pane=pN|p:ID|--all-panes] [--context=N] [--ignore-case] [--limit=N] | scroll up|down|top|bottom [--pages=N] [--window=REF] [--tab=REF] [--pane=pN] | send --text=TEXT [--submit] [--allow-clipboard] [--window=REF] [--tab=REF] [--pane=pN|p:ID] | send-key KEY [--window=REF] [--tab=REF] [--pane=pN|p:ID] | prompt --text=TEXT [--from=NAME|--no-label] [--window=REF] [--tab=REF] [--pane=pN|p:ID] | wait [--timeout=SECONDS] [--window=REF] [--tab=REF] [--pane=pN|p:ID] | new-window | new-tab [--window=REF] | split horizontal|vertical [--window=REF] [--tab=REF] [--pane=pN]";

let format = "text";
let requestedOperation;
let reported = false;
const cancellation = new AbortController();
const cancel = () => cancellation.abort();
process.once("SIGINT", cancel);
process.once("SIGTERM", cancel);

function checkCancelled() {
  if (cancellation.signal.aborted)
    throw new Error("iTerm2 helper cancelled; no further work started");
}

const run = createProcessRunner({
  signal: cancellation.signal,
  checkCancelled,
});

try {
  let parsed;
  try {
    parsed = parseCLI(process.argv.slice(2));
    format = parsed.format;
    requestedOperation = parsed.args[0];
  } catch (error) {
    format = error.format ?? format;
    throw Object.assign(error, { exitCode: 2 });
  }

  const { args, interaction, lockTimeout, processes, ui } = parsed;

  if (args[0] === "--help") {
    const help = [
      usage,
      "",
      "Default: concise plain text. --format=json: full captured text and structured fields.",
      "--format=full-json: complete native accessibility receipt and diagnostics.",
      "Flags may appear before or after the command; use -- before a literal flag-like query.",
      "",
      "Window references: w:<windowId>, w<index> (1-based) or exact unique window title.",
      "Tab references: t<index> (1-based) or exact unique tab title.",
      "tabs lists every window. switch-tab also accepts part of a title and looks in every window.",
      "tabs --processes adds the program, running time and folder of every tab, including hidden ones,",
      "without switching tabs or taking focus. It asks iTerm2 through AppleScript, which macOS makes",
      "you allow once.",
      "Pane references: p<index> (1-based spatial order: top-to-bottom, then left-to-right), or",
      "p:<id>, the permanent id that panes lists for a hidden tab and tabs --processes for split panes.",
      "",
      "panes, read, search, send, send-key and prompt use a hidden tab without switching to it once",
      "macOS allows AppleScript for iTerm2. A p:<id> pane is never switched to, and read, search,",
      "send, send-key and prompt accept it in any window.",
      "",
      "Background commands never take the keyboard from the window, tab or pane the user is in.",
      "--interaction=foreground waits for a pause in typing, borrows focus and hands it back.",
      "new-window, new-tab, split, --allow-clipboard and moving between split panes need iTerm2 in front.",
      "",
      "prompt gives a message to a coding agent such as Claude Code. It stops if the prompt box holds",
      "a draft or the agent is asking a question, labels the message as automated (--from names the",
      "sender), submits it and reports started, queued or unconfirmed. --no-label leaves the label out,",
      "and refuses text that the agent would run as a command.",
      "",
      "wait returns once a pane needs someone: finished (a shell prompt with nothing running), idle (the",
      "agent stopped), question (the agent asks something), closed or timed-out. It needs a pane, tab or",
      "window, never shows or changes it, and lets other commands run meanwhile. --timeout is 1 to 3600",
      "seconds, 60 by default. Name one of several split panes by p:<id>.",
      "",
      `Named keys for send-key: ${Array.from(NAMED_KEYS).sort().join(", ")}.`,
      "",
      "permissions checks trust, post-event access and live iTerm2 AX reads in this execution context.",
      "Exit codes: 0 ready/inspection-only, 1 unavailable/stopped, 2 usage error, 3 permission required,",
      "4 wait ended without the pane being ready for input.",
      "inspect --ui reports bounded controls while omitting raw terminal buffer text.",
      "Concurrent helpers wait up to 30 seconds (--lock-timeout=0..120) for the shared activity lock.",
    ].join("\n");
    console.log(
      format === "text" ? help : JSON.stringify({ usage, help }, null, 2)
    );
    process.exit(0);
  }

  if (process.platform !== "darwin")
    throw Object.assign(new Error("iTerm AX helper requires macOS"), {
      exitCode: 2,
    });

  const cache = path.join(homedir(), ".cache", "iterm-ax");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const lease = await acquireLock(path.join(cache, "active.lock"), {
    operation: args[0],
    timeoutSeconds: lockTimeout ?? DEFAULT_LOCK_TIMEOUT,
    signal: cancellation.signal,
  });

  try {
    checkCancelled();
    const nativeBundle = await captureNativeBundle(ITERM_NATIVE_BUNDLE, {
      checkCancelled,
    });
    const binary = await buildNativeBundle(nativeBundle, cache, {
      run,
      checkCancelled,
    });
    const commandArgs = nativeCommandArgs(parsed);
    const slow = [
      "scroll",
      "focus-pane",
      "send",
      "prompt",
      "new-window",
      "new-tab",
      "split",
    ];
    const waiting = args[0] === "wait";
    const timeoutMs = waiting
      ? (parsed.timeout + 30) * 1000
      : slow.includes(args[0])
        ? 60000
        : 30000;
    // The lock has done its part once the helper is built: waiting changes nothing, and the
    // pane may well be waiting for another command.
    if (waiting) await lease.release();
    const { code, text } = await run([binary, ...commandArgs], timeoutMs, true);

    let receipt;
    try {
      receipt = JSON.parse(text);
    } catch {
      throw new Error(
        `Helper returned no valid receipt (exit ${code}); inspect live state before retrying`
      );
    }
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt))
      throw new Error("Helper returned an invalid receipt object");

    if (
      interaction === "foreground" ||
      receipt.interaction?.mode === "foreground"
    ) {
      receipt.interaction = foregroundEvidence(receipt);
    }
    receipt.coordination = {
      waitedMs: lease.waitedMs,
      timeoutSeconds: lease.timeoutSeconds,
    };
    const programs = processes && code === 0 ? await readPrograms(run) : null;
    if (programs) receipt.processes = programs;
    const waited = waiting && code === 0;
    if (waited)
      receipt.wait.program = await nameProgram(run, receipt.wait.frontPid);

    if (format === "full-json") {
      console.log(formatOutput(null, "full-json", receipt));
      reported = true;
      process.exitCode = waited ? waitExitCode(receipt.wait.outcome) : code;
    } else if (ui && code === 0) {
      const compact = compactUIOutput(receipt, ui);
      console.log(formatUIOutput(compact, format, receipt));
      reported = true;
      process.exitCode = 0;
    } else {
      const observed = compactOutput(
        receipt,
        args[0],
        args[1] ?? null,
        parsed.paneRef,
        {
          unlabelled: parsed.unlabelled,
        }
      );
      const compact = programs ? attachPrograms(observed, programs) : observed;
      const rendered = formatOutput(compact, format, receipt);
      const exitCode = code || (compact.status === "stopped" ? 1 : 0);
      if (exitCode && format === "text") console.error(rendered);
      else console.log(rendered);
      reported = true;
      process.exitCode = waited ? waitExitCode(compact.wait.outcome) : exitCode;
    }
  } finally {
    await lease.release();
  }
} catch (error) {
  if (!reported) {
    const compact = {
      schemaVersion: 1,
      operation: requestedOperation ?? "unknown",
      status: "stopped",
      error: error?.message ?? String(error),
      ...(error?.lock ? { lock: error.lock } : {}),
      next:
        error?.next ??
        "Check arguments or run permissions and inspect before retrying; no input is replayed.",
    };
    const out =
      format === "text"
        ? formatOutput(compact, "text")
        : JSON.stringify(compact, null, 2);
    if (format === "text") console.error(out);
    else console.log(out);
  }
  process.exitCode = error?.exitCode ?? 1;
}
