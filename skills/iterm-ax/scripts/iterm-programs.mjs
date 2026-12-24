// What is running in each tab, including tabs that are not showing. Opt-in: tabs --processes.
//
// Accessibility exposes only the title of a hidden tab, so nothing there links a tab to a
// process. iTerm2's AppleScript interface gives the terminal device of every session, and
// macOS's process list says which program is in front on that device. The script reads devices
// and pane ids, never activates iTerm2, and does not open it when it is closed.
// native/ITermScripting.swift holds the other use of AppleScript: reaching a hidden pane.
//
// Windows are read by id. "repeat with w in windows" looks each one up by position again on
// every use, so a window the user brings forward would swap places with another mid-read.
//
// Command-line arguments are never read or reported: they can hold passwords and tokens.

export const SCRIPT = `
if application id "com.googlecode.iterm2" is not running then return "E -600"
try
  with timeout of 5 seconds
    tell application id "com.googlecode.iterm2"
      set output to ""
      set windowIds to id of every window
      repeat with n from 1 to count of windowIds
        set windowId to item n of windowIds
        try
          set found to "W " & windowId & " " & (tty of current session of current tab of window id windowId) & linefeed
          set tabDevices to tty of sessions of tabs of window id windowId
          set tabPanes to id of sessions of tabs of window id windowId
          if (tty of sessions of tabs of window id windowId) is not tabDevices then error number -1728
          repeat with t from 1 to count of tabDevices
            repeat with s from 1 to count of item t of tabDevices
              set found to found & "S " & t & " " & (item s of item t of tabPanes) & " " & (item s of item t of tabDevices) & linefeed
            end repeat
          end repeat
          set output to output & found
        on error number code
          if code is -1712 or code is -1743 then error number code
        end try
      end repeat
      return output
    end tell
  end timeout
on error number code
  return "E " & code
end try`;

const SCRIPT_TIMEOUT_MS = 10_000;
const LIST_TIMEOUT_MS = 5_000;
const STOPPED_AT_TIMEOUT = 128 + 15; // the runner ends an overdue process with SIGTERM
const shells = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'pwsh', 'xonsh', 'elvish']);

const permission = {
  reason: 'macOS did not allow this app to ask iTerm2 which terminal each tab uses',
  next: 'Allow the app running your assistant to control iTerm2 in System Settings → Privacy & Security → Automation, then rerun tabs --processes.',
};
const noAnswer = {
  reason: 'iTerm2 did not answer in time, which also happens while macOS is waiting for permission',
  next: 'Answer any macOS prompt about controlling iTerm2, then rerun tabs --processes.',
};
const rerun = 'Run tabs without --processes for titles only, or rerun tabs --processes.';

function scriptFailure(code) {
  if (code === -1743) return permission;
  if (code === -1712) return noAnswer;
  if (code === -600) return { reason: 'iTerm2 is not running', next: rerun };
  return { reason: `iTerm2 returned AppleScript error ${code}`, next: rerun };
}

const device = (value) => /^\/dev\/(ttys\d+)$/.exec(value)?.[1] ?? null;

/** Windows with their showing terminal and, per tab, the terminals of its sessions. */
export function parseTerminals(text) {
  const failure = /^E (-?\d+)\s*$/.exec(text);
  if (failure) return { failure: scriptFailure(Number(failure[1])) };
  const windows = [];
  for (const line of text.split(/\r?\n|\r/).filter((entry) => entry.trim() !== '')) {
    const window = /^W (\d+) (.+)$/.exec(line);
    const session = /^S (\d+) ([A-Za-z0-9-]+) (.+)$/.exec(line);
    const current = windows.at(-1);
    if (window) {
      windows.push({ windowId: Number(window[1]), showing: device(window[2]), tabs: [] });
    } else if (session && current) {
      // A session without its own terminal, such as tmux integration, is kept as null.
      (current.tabs[Number(session[1]) - 1] ??= []).push({ ref: `p:${session[2]}`, tty: device(session[3]) });
    } else {
      return { failure: { reason: 'iTerm2 returned terminals in an unexpected form', next: rerun } };
    }
  }
  return { windows };
}

/** ps elapsed time, [[days-]hours:]minutes:seconds. */
export function parseElapsed(value) {
  const parts = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(value);
  if (!parts) return null;
  const [days, hours, minutes, seconds] = parts.slice(1).map((part) => Number(part ?? 0));
  return ((days * 24 + hours) * 60 + minutes) * 60 + seconds;
}

// Some programs, such as npm, write their arguments into the name. Keep only the name.
export function programName(command) {
  const name = command.startsWith('/')
    ? command.slice(command.lastIndexOf('/') + 1)
    : command.replace(/^-/, '').split(/\s/)[0].split('/').at(-1);
  return name.replace(/:$/, '') || null;
}

export function parseProcesses(text) {
  const processes = [];
  for (const line of text.split('\n')) {
    const parts = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!parts || parts[7] === '<defunct>') continue;
    const [pid, parent, group, front] = parts.slice(1, 5).map(Number);
    processes.push({
      pid,
      parent,
      group,
      front,
      tty: parts[5],
      runningSeconds: parseElapsed(parts[6]),
      program: programName(parts[7]),
    });
  }
  return processes;
}

/** The program a terminal is giving its keyboard to, or null when nothing there says. */
export function frontProgram(processes, tty) {
  const here = processes.filter((entry) => entry.tty === tty);
  const group = here.filter((entry) => entry.group === entry.front);
  // The process that started a pipeline can finish first, so fall back to the oldest left.
  const lead =
    group.find((entry) => entry.pid === entry.group) ??
    group.toSorted((a, b) => a.pid - b.pid)[0];
  if (!lead?.program) return null;
  const parent = here.find((entry) => entry.pid === lead.parent);
  return {
    pid: lead.pid,
    program: lead.program,
    // A shell started by the terminal itself, not by another shell or a script.
    shellOnly: shells.has(lead.program) && (!parent || parent.program === 'login'),
    runningSeconds: lead.runningSeconds,
  };
}

/** The name of one process, or null when it has ended. */
export async function nameProgram(run, pid) {
  if (pid === null) return null;
  const found = await run(
    ['/bin/ps', '-o', 'comm=', '-p', String(pid)],
    LIST_TIMEOUT_MS,
    true,
    undefined,
    true
  );
  return found.code === 0 ? programName(found.text.trim()) : null;
}

/** lsof -Fpn output: a p line per process, then its folder on an n line. */
export function parseFolders(text) {
  const folders = new Map();
  let pid = null;
  for (const line of text.split('\n')) {
    if (/^p\d+$/.test(line)) pid = Number(line.slice(1));
    else if (line.startsWith('n/') && pid !== null) folders.set(pid, line.slice(1));
  }
  return folders;
}

/** Never throws for missing data: the tab list is still useful without it. */
export async function readPrograms(run) {
  const script = await run(['/usr/bin/osascript', '-e', SCRIPT], SCRIPT_TIMEOUT_MS, true, undefined, true);
  if (script.code === STOPPED_AT_TIMEOUT) return { status: 'unavailable', ...noAnswer };
  if (script.code !== 0)
    return { status: 'unavailable', reason: `osascript exited ${script.code}`, next: rerun };
  const { failure, windows } = parseTerminals(script.text);
  if (failure) return { status: 'unavailable', ...failure };

  const list = await run(
    ['/bin/ps', '-axo', 'pid=,ppid=,pgid=,tpgid=,tty=,etime=,comm='],
    LIST_TIMEOUT_MS,
    true,
    undefined,
    true
  );
  if (list.code !== 0)
    return { status: 'unavailable', reason: 'macOS did not return its process list', next: rerun };
  const processes = parseProcesses(list.text);
  const terminals = new Map();
  for (const { tty } of windows.flatMap((window) => window.tabs.flat())) {
    if (tty) terminals.set(tty, frontProgram(processes, tty));
  }

  const pids = [...terminals.values()].filter(Boolean).map((entry) => entry.pid);
  // lsof exits 1 when any one process has gone or belongs to someone else; keep the rest.
  const folders = pids.length
    ? parseFolders(
        (
          await run(
            ['/usr/bin/env', 'LC_ALL=en_US.UTF-8', '/usr/sbin/lsof', '-w', '-n', '-P', '-a', '-d', 'cwd', '-Fpn', '-p', pids.join(',')],
            LIST_TIMEOUT_MS,
            true,
            undefined,
            true
          )
        ).text
      )
    : new Map();
  return {
    status: 'ok',
    windows: windows.map((window) => ({
      ...window,
      tabs: Array.from(window.tabs, (panes) =>
        (panes ?? []).map(({ ref, tty }) => {
          const entry = tty ? terminals.get(tty) : null;
          return {
            ref,
            tty,
            program: entry?.program ?? null,
            shellOnly: entry?.shellOnly ?? null,
            runningSeconds: entry?.runningSeconds ?? null,
            cwd: entry ? (folders.get(entry.pid) ?? null) : null,
          };
        })
      ),
    })),
  };
}

// Two separate reads of iTerm2 are being joined. Accept a window only when both saw the same
// number of tabs and the same one showing; otherwise a program could be put on the wrong tab.
function sameTabs(entry, found) {
  if (!found || found.tabs.length !== entry.window.tabCount || found.showing === null) return false;
  const showing = found.tabs.findIndex((tab) => tab.some((s) => s.tty === found.showing)) + 1;
  return entry.tabs.every((tab) => tab.active === (tab.index === showing));
}

/** Adds sessions to every tab of a compact tabs result, or null where the reads disagree. */
export function attachPrograms(compact, probe) {
  if (!Array.isArray(compact.windows)) return compact;
  const unmatched = [];
  const windows = compact.windows.map((entry) => {
    const found = probe.windows?.find((window) => window.windowId === entry.window.windowId);
    const matched = sameTabs(entry, found);
    if (!matched) unmatched.push(entry.window.ref);
    return {
      ...entry,
      tabs: entry.tabs.map((tab) => ({
        ...tab,
        sessions: matched ? found.tabs[tab.index - 1] : null,
      })),
    };
  });
  let processes = { status: 'ok' };
  if (probe.status !== 'ok') {
    processes = { status: 'unavailable', reason: probe.reason, next: probe.next };
  } else if (unmatched.length) {
    processes = {
      status: 'partial',
      reason: `The tabs of ${unmatched.join(', ')} could not be matched to their terminals, so nothing is reported for them`,
      next: 'Rerun tabs --processes; tabs that open, close or move during the read cause this.',
    };
  }
  return { ...compact, windows, processes };
}

function duration(seconds) {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** One short line per session. */
export function describeSession(session) {
  if (!session.program) return 'running: unknown';
  const place = session.cwd ? ` in ${session.cwd}` : '';
  if (session.shellOnly) return `at the ${session.program} prompt, nothing running${place}`;
  const time = session.runningSeconds === null ? '' : ` for ${duration(session.runningSeconds)}`;
  return `running ${session.program}${time}${place}`;
}
