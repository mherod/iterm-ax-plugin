import { describe, expect, test } from 'bun:test';
import { parseCLI } from './iterm-format.mjs';
import { nativeCommandArgs } from './iterm-interaction.mjs';
import {
  SCRIPT,
  attachPrograms,
  describeSession,
  frontProgram,
  nameProgram,
  parseElapsed,
  parseFolders,
  parseProcesses,
  parseTerminals,
  programName,
  readPrograms,
} from './iterm-programs.mjs';

const terminals = [
  'W 1001 /dev/ttys002',
  'S 1 PANE-0001 /dev/ttys001',
  'S 2 PANE-0002 /dev/ttys002',
  'S 2 PANE-0003 /dev/ttys003',
  'W 1002 /dev/ttys004',
  'S 1 PANE-0004 /dev/ttys004',
  '',
].join('\n');

const processes = [
  '  100     1   100   120 ttys001     02:00:00 /usr/bin/login',
  '  110   100   110   120 ttys001     01:59:59 -zsh',
  '  120   110   120   120 ttys001        05:07 node',
  '  130   120   120   120 ttys001        05:06 /opt/example/bin/worker',
  '  200     1   200   210 ttys002     02:00:00 /usr/bin/login',
  '  210   200   210   210 ttys002     01:59:59 -zsh',
  '  300     1   300   321 ttys003  1-02:03:04 -zsh',
  '  322   300   321   321 ttys003        00:09 less',
  '  400     1   400   400 ttys004        00:03 <defunct>',
  '  500     1   500     0 ??          10:00:00 /usr/sbin/exampled',
].join('\n');

const folders = 'p120\nfcwd\nn/Users/example/project\np210\nfcwd\nn/Users/example\n';

const runner = (replies) => {
  const calls = [];
  return Object.assign(
    async (command) => {
      calls.push(command);
      const tool = ['osascript', 'ps', 'lsof'].find((name) =>
        command.some((part) => part.endsWith(`/${name}`))
      );
      return { code: 0, text: '', ...replies[tool] };
    },
    { calls }
  );
};
const working = { osascript: { text: terminals }, ps: { text: processes }, lsof: { text: folders } };

const tab = (index, active) => ({ index, ref: `t${index}`, title: 'zsh (example)', active });
const listed = (overrides = {}) => ({
  operation: 'tabs',
  windows: [
    {
      window: { ref: 'w:1001', windowId: 1001, tabCount: 2, ...overrides },
      tabs: [tab(1, false), tab(2, true)],
    },
    { window: { ref: 'w:1002', windowId: 1002, tabCount: 1 }, tabs: [tab(1, true)] },
  ],
});

test('is opt-in and stays out of the native helper', () => {
  expect(parseCLI(['tabs'])).not.toHaveProperty('processes');
  const parsed = parseCLI(['tabs', '--window=w:1001', '--processes']);
  expect(parsed.processes).toBe(true);
  expect(nativeCommandArgs(parsed)).toEqual(['tabs', '--window=w:1001']);
});

describe('AppleScript query', () => {
  test('never brings iTerm2 forward, opens it or changes a session', () => {
    expect(SCRIPT).not.toMatch(/\b(activate|launch|reopen|select|write|create|close|split)\b/i);
    expect(SCRIPT).not.toMatch(/\bset (?:frontmost|current|index|bounds|miniaturized)\b/i);
    expect(SCRIPT.trim().split('\n')[0]).toContain('is not running then return');
  });

  test('reads windows by id, so a window coming forward cannot swap places mid-read', () => {
    expect(SCRIPT).toContain('window id windowId');
    expect(SCRIPT).not.toMatch(/repeat with \w+ in (?:windows|tabs|sessions)/);
  });
});

describe('parsing', () => {
  test('groups terminals by window and tab', () => {
    const pane = (n) => ({ ref: `p:PANE-000${n}`, tty: `ttys00${n}` });
    expect(parseTerminals(terminals)).toEqual({
      windows: [
        { windowId: 1001, showing: 'ttys002', tabs: [[pane(1)], [pane(2), pane(3)]] },
        { windowId: 1002, showing: 'ttys004', tabs: [[pane(4)]] },
      ],
    });
    expect(parseTerminals('W 1001 missing value\nS 1 PANE-0001 missing value\n').windows).toEqual([
      { windowId: 1001, showing: null, tabs: [[{ ref: 'p:PANE-0001', tty: null }]] },
    ]);
    expect(parseTerminals('W 1001 /dev/ttys001\nS 1 /dev/ttys001\n').failure.reason).toContain(
      'unexpected form'
    );
  });

  test('explains each way iTerm2 can decline', () => {
    expect(parseTerminals('E -1743\n').failure.next).toContain('Automation');
    expect(parseTerminals('E -1712\n').failure.reason).toContain('did not answer in time');
    expect(parseTerminals('E -600\n').failure.reason).toBe('iTerm2 is not running');
    expect(parseTerminals('E -1728\n').failure.reason).toContain('-1728');
    expect(parseTerminals('unexpected').failure.reason).toContain('unexpected form');
  });

  test('reads elapsed times', () => {
    expect(['00:09', '05:07', '02:00:00', '1-02:03:04', 'bad'].map(parseElapsed)).toEqual([
      9, 307, 7200, 93784, null,
    ]);
  });

  test('keeps the program name and drops arguments that programs put beside it', () => {
    expect(programName('-zsh')).toBe('zsh');
    expect(programName('/Applications/Example App.app/Contents/MacOS/Example App')).toBe('Example App');
    expect(programName('npm exec example --token=secret')).toBe('npm');
    expect(programName('postgres: writer')).toBe('postgres');
  });

  test('maps folders to processes', () => {
    expect([...parseFolders(folders)]).toEqual([
      [120, '/Users/example/project'],
      [210, '/Users/example'],
    ]);
  });
});

describe('frontProgram', () => {
  const list = parseProcesses(processes);

  test('names the program holding the keyboard, not its children or the shell behind it', () => {
    expect(frontProgram(list, 'ttys001')).toEqual({
      pid: 120,
      program: 'node',
      shellOnly: false,
      runningSeconds: 307,
    });
  });

  test('recognises an idle shell, and not a shell started by another program', () => {
    expect(frontProgram(list, 'ttys002')).toMatchObject({ program: 'zsh', shellOnly: true });
    const script = parseProcesses(
      '1 0 1 2 ttys009 00:09 -zsh\n2 1 2 2 ttys009 00:05 /bin/bash\n3 2 2 2 ttys009 00:05 sleep'
    );
    expect(frontProgram(script, 'ttys009')).toMatchObject({ program: 'bash', shellOnly: false });
  });

  test('uses what is left of a pipeline whose first program finished', () => {
    expect(frontProgram(list, 'ttys003')).toMatchObject({ pid: 322, program: 'less' });
  });

  test('returns null when nothing on the terminal is in front', () => {
    expect(frontProgram(list, 'ttys004')).toBeNull();
    expect(frontProgram(list, 'ttys099')).toBeNull();
  });
});

describe('readPrograms', () => {
  test('joins terminals, programs and folders, and asks for no command-line arguments', async () => {
    const run = runner(working);
    const probe = await readPrograms(run);
    expect(probe.status).toBe('ok');
    expect(probe.windows[0].tabs[0]).toEqual([
      {
        ref: 'p:PANE-0001',
        tty: 'ttys001',
        program: 'node',
        shellOnly: false,
        runningSeconds: 307,
        cwd: '/Users/example/project',
      },
    ]);
    expect(probe.windows[0].tabs[1].map((s) => s.program)).toEqual(['zsh', 'less']);
    expect(probe.windows[1].tabs[0][0]).toMatchObject({ tty: 'ttys004', program: null, cwd: null });
    const columns = run.calls[1].at(-1);
    expect(columns).toContain('comm=');
    expect(columns).not.toMatch(/args|command/);
    expect(run.calls[2].at(-1)).toBe('120,210,322');
  });

  test('keeps the folders it got when lsof reports a process that has gone', async () => {
    const probe = await readPrograms(runner({ ...working, lsof: { code: 1, text: folders } }));
    expect(probe.windows[0].tabs[0][0].cwd).toBe('/Users/example/project');
    expect(probe.windows[0].tabs[1][1].cwd).toBeNull();
  });

  test('reports why nothing is available and stops there', async () => {
    const refused = runner({ osascript: { text: 'E -1743\n' } });
    expect(await readPrograms(refused)).toMatchObject({ status: 'unavailable' });
    expect(refused.calls).toHaveLength(1);
    const overdue = await readPrograms(runner({ osascript: { code: 143 } }));
    expect(overdue.reason).toContain('did not answer in time');
    const broken = await readPrograms(runner({ osascript: { code: 1 } }));
    expect(broken.reason).toBe('osascript exited 1');
    const noList = await readPrograms(runner({ ...working, ps: { code: 1 } }));
    expect(noList.reason).toContain('process list');
  });
});

test('names one process without its arguments', async () => {
  const commands = [];
  const answer = (code, text) => async (command) => {
    commands.push(command.join(' '));
    return { code, text };
  };
  expect(await nameProgram(answer(0, '/Users/example/bin/claude\n'), 4001)).toBe('claude');
  expect(await nameProgram(answer(0, '-zsh\n'), 4001)).toBe('zsh');
  expect(await nameProgram(answer(1, ''), 4001)).toBeNull();
  expect(commands[0]).toBe('/bin/ps -o comm= -p 4001');
  commands.length = 0;
  expect(await nameProgram(answer(0, 'unused'), null)).toBeNull();
  expect(commands).toEqual([]);
});

describe('attachPrograms', () => {
  test('puts each program on its own tab, including when the list is filtered', async () => {
    const probe = await readPrograms(runner(working));
    const full = attachPrograms(listed(), probe);
    expect(full.processes).toEqual({ status: 'ok' });
    expect(full.windows[0].tabs[0].sessions[0].program).toBe('node');
    expect(full.windows[0].tabs[1].sessions).toHaveLength(2);

    const filtered = listed();
    filtered.windows = [{ ...filtered.windows[0], tabs: [tab(2, true)] }];
    expect(attachPrograms(filtered, probe).windows[0].tabs[0].sessions[0].tty).toBe('ttys002');
  });

  test('reports nothing for a window whose tabs changed between the two reads', async () => {
    const probe = await readPrograms(runner(working));
    const grew = attachPrograms(listed({ tabCount: 3 }), probe);
    expect(grew.processes).toMatchObject({ status: 'partial' });
    expect(grew.processes.reason).toContain('w:1001');
    expect(grew.windows[0].tabs.map((t) => t.sessions)).toEqual([null, null]);
    expect(grew.windows[1].tabs[0].sessions).toHaveLength(1);

    const switched = listed();
    switched.windows[0].tabs = [tab(1, true), tab(2, false)];
    expect(attachPrograms(switched, probe).windows[0].tabs[0].sessions).toBeNull();
    expect(attachPrograms(listed({ windowId: 1009 }), probe).processes.status).toBe('partial');
  });

  test('keeps the tab list when programs are unavailable', () => {
    const out = attachPrograms(listed(), { status: 'unavailable', reason: 'why', next: 'what' });
    expect(out.processes).toEqual({ status: 'unavailable', reason: 'why', next: 'what' });
    expect(out.windows[0].tabs[0]).toMatchObject({ ref: 't1', sessions: null });
  });
});

test('describes a session in one line', () => {
  const session = { program: 'node', shellOnly: false, runningSeconds: 307, cwd: '/Users/example/project' };
  expect(describeSession(session)).toBe('running node for 5m in /Users/example/project');
  expect(describeSession({ ...session, runningSeconds: 93784, cwd: null })).toBe('running node for 1d 2h');
  expect(describeSession({ ...session, runningSeconds: null, cwd: null })).toBe('running node');
  expect(describeSession({ ...session, program: 'zsh', shellOnly: true })).toBe(
    'at the zsh prompt, nothing running in /Users/example/project'
  );
  expect(describeSession({ program: null })).toBe('running: unknown');
});
