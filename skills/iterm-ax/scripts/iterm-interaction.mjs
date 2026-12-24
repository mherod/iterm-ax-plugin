export const foregroundCommands = new Set([
  "switch-window",
  "switch-tab",
  "focus-pane",
  "panes",
  "read",
  "search",
  "scroll",
  "send",
  "send-key",
  "prompt",
  "new-window",
  "new-tab",
  "split",
]);

export function nativeInteractionArgs(args, mode = "background") {
  if (!["background", "foreground"].includes(mode))
    throw new Error("Interaction must be background or foreground");
  if (mode === "background") return [...args];
  if (!foregroundCommands.has(args[0]))
    throw new Error(
      "Foreground interaction requires a navigation, reading, scroll, layout or input command"
    );
  return ["--interaction=foreground", ...args];
}

/**
 * Pure wrapper-to-native argument builder so tests can verify every argument
 * list the wrapper produces against the Swift parser.
 */
export function nativeCommandArgs({
  args,
  interaction = "background",
  windowRef,
  tabRef,
  paneRef,
  match,
  ui,
  visible,
  tail,
  fromLine,
  toLine,
  allPanes,
  ignoreCase,
  contextLines,
  searchLimit,
  pages,
  text,
  from,
  unlabelled,
  timeout,
  submit,
  allowClipboard,
}) {
  const nativeArgs = [...args];
  if (windowRef !== undefined) nativeArgs.push(`--window=${windowRef}`);
  if (tabRef !== undefined) nativeArgs.push(`--tab=${tabRef}`);
  if (paneRef !== undefined) nativeArgs.push(`--pane=${paneRef}`);
  if (match !== undefined) nativeArgs.push(`--match=${match}`);
  if (ui) {
    nativeArgs.push(
      "--ui",
      `--filter=${ui.filter}`,
      `--limit=${ui.limit}`,
      `--depth=${ui.depth}`
    );
  }
  if (visible) nativeArgs.push("--visible");
  if (tail !== undefined) nativeArgs.push(`--tail=${tail}`);
  if (fromLine !== undefined) nativeArgs.push(`--from-line=${fromLine}`);
  if (toLine !== undefined) nativeArgs.push(`--to-line=${toLine}`);
  if (allPanes) nativeArgs.push("--all-panes");
  if (ignoreCase) nativeArgs.push("--ignore-case");
  if (contextLines !== undefined) nativeArgs.push(`--context=${contextLines}`);
  if (searchLimit !== undefined) nativeArgs.push(`--limit=${searchLimit}`);
  if (pages !== undefined) nativeArgs.push(`--pages=${pages}`);
  if (text !== undefined) nativeArgs.push(`--text=${text}`);
  if (from !== undefined) nativeArgs.push(`--from=${from}`);
  if (unlabelled) nativeArgs.push("--no-label");
  if (timeout !== undefined) nativeArgs.push(`--timeout=${timeout}`);
  if (submit) nativeArgs.push("--submit");
  if (allowClipboard) nativeArgs.push("--allow-clipboard");
  return nativeInteractionArgs(nativeArgs, interaction);
}

export function foregroundEvidence(receipt) {
  if (receipt?.interaction?.mode === "foreground") return receipt.interaction;
  return {
    mode: "foreground",
    state: "unknown",
    activationRequested: null,
    activated: null,
    focusRestoration: "none",
  };
}
