import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  COMMAND_ENTRY_POINT,
  ITERM_NATIVE_BUNDLE,
  captureNativeBundle,
  nativeGuardBundle,
  writeNativeSnapshot,
  nativeCompileCommand,
  buildNativeBundle,
} from './iterm-native-build.mjs';
import { createProcessRunner } from './iterm-process.mjs';

const directories = new Set();
afterEach(async () => {
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
  directories.clear();
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), 'iterm-native-build-'));
  directories.add(directory);
  const root = path.join(directory, 'source');
  const cache = path.join(directory, 'cache');
  await mkdir(path.join(root, 'native'), { recursive: true });
  const contents = {
    'iterm.swift': `import Foundation\nlet retained = "declaration"\n${COMMAND_ENTRY_POINT}\ndo {\n  print("CLI MUST NOT RUN")\n}\n`,
    'native/ITermAX.swift': 'func axUtility() -> String { "AX" }\n',
    'native/ITermUI.swift': 'func uiUtility() -> String { "UI" }\n',
    'native/ITermInteraction.swift': 'func interactionUtility() -> String { "interaction" }\n',
    'native/ITermSharing.swift': 'func sharingUtility() -> String { "sharing" }\n',
    'native/ITermPrompt.swift': 'func promptUtility() -> String { "prompt" }\n',
    'native/ITermScripting.swift': 'func scriptingUtility() -> String { "scripting" }\n',
    'native/ITermWait.swift': 'func waitUtility() -> String { "wait" }\n',
  };
  for (const [source, content] of Object.entries(contents))
    await writeFile(path.join(root, source), content);
  const calls = [];
  let cancelled = false;
  const checkCancelled = () => {
    if (cancelled) throw new Error('cancelled');
  };
  const capture = (bundle = ITERM_NATIVE_BUNDLE, options = {}) =>
    captureNativeBundle(bundle, {
      root,
      arch: 'test-arch',
      osRelease: 'test-release',
      checkCancelled,
      ...options,
    });
  const run = async (command, timeout) => {
    calls.push({ command, timeout });
    if (command[0] === '/usr/bin/xcrun')
      await writeFile(command.at(-1), 'compiled', { mode: 0o700 });
    else {
      expect(command.slice(0, -1)).toEqual(['/usr/bin/codesign', '--force', '--sign', '-']);
      expect(await readFile(command.at(-1), 'utf8')).toBe('compiled');
      await writeFile(command.at(-1), 'signed');
    }
  };
  return {
    directory,
    root,
    cache,
    contents,
    calls,
    capture,
    run,
    checkCancelled,
    cancel: () => {
      cancelled = true;
    },
  };
}

test('cold build and warm reuse for iterm native bundle', async () => {
  const f = await fixture();
  const bundle = await f.capture();
  const binary = await buildNativeBundle(bundle, f.cache, f);
  expect(await readFile(binary, 'utf8')).toBe('signed');
  expect(f.calls.map(({ timeout }) => timeout)).toEqual([180000, 10000]);
  const inputs = f.calls[0].command.filter((argument) => argument.endsWith('.swift'));
  expect(inputs.map((input) => path.basename(input))).toEqual(
    ITERM_NATIVE_BUNDLE.sources.map(({ snapshot }) => snapshot)
  );
  expect(await readdir(path.dirname(binary))).toEqual(['iterm']);
  expect((await stat(path.dirname(binary))).mode & 0o777).toBe(0o700);
  expect(await buildNativeBundle(await f.capture(), f.cache, f)).toBe(binary);
  expect(f.calls).toHaveLength(2);
});

test.each(ITERM_NATIVE_BUNDLE.sources.map(({ source }) => source))(
  'changing %s invalidates the bundle digest',
  async (source) => {
    const f = await fixture();
    const before = await f.capture();
    await writeFile(path.join(f.root, source), f.contents[source] + '// changed\n');
    const after = await f.capture();
    expect(after.hash).not.toBe(before.hash);
  }
);

test('explicit source inventory ignores unrelated and hidden Swift files', async () => {
  const f = await fixture();
  const before = await f.capture();
  for (const source of ['native/Unreviewed.swift', 'native/.hidden.swift', 'Other.swift'])
    await writeFile(path.join(f.root, source), 'fatalError("must never compile")');
  const after = await f.capture();
  expect(after.hash).toBe(before.hash);
});

test('captured bytes remain immutable after source edits', async () => {
  const f = await fixture();
  const bundle = await f.capture();
  const digest = bundle.hash;
  expect(() => {
    bundle.sources[0].base64 = '';
  }).toThrow();
  for (const { source } of bundle.sources)
    await writeFile(path.join(f.root, source), 'changed after capture');
  const binary = await buildNativeBundle(bundle, f.cache, f);
  expect(bundle.hash).toBe(digest);
  expect(binary).toContain(digest);
  expect((await f.capture()).hash).not.toBe(digest);
});

test.each([
  ['compile failure', 'compile', false],
  ['sign failure', 'sign', false],
  ['cancel after compile', 'compile', true],
  ['cancel after sign', 'sign', true],
])('%s never publishes and removes temporary build artifacts', async (_name, stopAt, cancel) => {
  const f = await fixture();
  const bundle = await f.capture();
  await expect(
    buildNativeBundle(bundle, f.cache, {
      checkCancelled: f.checkCancelled,
      run: async (command, timeout) => {
        await f.run(command, timeout);
        if ((command[0] === '/usr/bin/xcrun' ? 'compile' : 'sign') === stopAt) {
          if (cancel) f.cancel();
          else throw new Error('simulated build failure');
        }
      },
    })
  ).rejects.toThrow(cancel ? 'cancelled' : 'simulated build failure');
  expect(await readdir(path.join(f.cache, bundle.hash))).toEqual([]);
});

test('compile timeout cleans up without publishing', async () => {
  const f = await fixture();
  const bundle = await f.capture();
  const run = createProcessRunner({
    signal: new AbortController().signal,
    checkCancelled: f.checkCancelled,
  });
  await expect(
    buildNativeBundle(bundle, f.cache, {
      checkCancelled: f.checkCancelled,
      run: async (command) => {
        if (command[0] === '/usr/bin/xcrun')
          await run([process.execPath, '-e', 'setInterval(() => {}, 1000)'], 50);
      },
    })
  ).rejects.toMatchObject({ exitCode: 124, timeoutMs: 50 });
  expect(await readdir(path.join(f.cache, bundle.hash))).toEqual([]);
});

test.each([
  ['source traversal', (b) => { b.sources[1].source = '../outside.swift'; }],
  ['absolute source', (b) => { b.sources[1].source = '/outside.swift'; }],
  ['duplicated snapshot', (b) => { b.sources[1].snapshot = 'main.swift'; }],
  ['missing main', (b) => { b.sources[0].snapshot = 'iterm.swift'; }],
  ['cache traversal', (b) => { b.cachePrefix = '../'; }],
])('rejects malformed manifest: %s', async (_name, mutate) => {
  const f = await fixture();
  const descriptor = structuredClone(ITERM_NATIVE_BUNDLE);
  mutate(descriptor);
  await expect(f.capture(descriptor)).rejects.toThrow('Invalid native source bundle manifest');
});

test('missing source cannot reuse cache; symlink hashes linked bytes', async () => {
  const f = await fixture();
  const bundle = await f.capture();
  await buildNativeBundle(bundle, f.cache, f);
  const target = path.join(f.root, 'native/ITermUI.swift');
  await rm(target);
  await expect(f.capture()).rejects.toThrow();
  await symlink(path.join(f.root, 'native/ITermAX.swift'), target);
  const linked = await f.capture();
  expect(linked.hash).not.toBe(bundle.hash);
});

test('guard bundle replaces only the marked entry point', async () => {
  const f = await fixture();
  const bundle = await f.capture();
  const moduleCache = path.join(f.directory, 'modules');
  const guards = nativeGuardBundle(bundle, 'print("guard assertions")\n', moduleCache);
  const snapshots = path.join(f.directory, 'snapshot');
  await mkdir(snapshots);
  const inputs = await writeNativeSnapshot(guards, snapshots);
  expect(await readFile(inputs[0], 'utf8')).toBe(
    'import Foundation\nlet retained = "declaration"\nprint("guard assertions")\n'
  );
  expect(nativeCompileCommand(guards, inputs, path.join(f.directory, 'checks'))).toContain(
    '-module-cache-path'
  );
});

test.each([
  ['absent marker', 'let retained = 1\ndo { print("CLI") }\n'],
  ['duplicate marker', `let a = 1\n${COMMAND_ENTRY_POINT}\ndo {}\n${COMMAND_ENTRY_POINT}\ndo {}\n`],
  ['wrong boundary', `let a = 1\n${COMMAND_ENTRY_POINT}\nfunc wrong() {}\n`],
])('guard bundle refuses %s', async (_name, source) => {
  const f = await fixture();
  await writeFile(path.join(f.root, 'iterm.swift'), source);
  const bundle = await f.capture();
  expect(() => nativeGuardBundle(bundle, 'print("ok")', path.join(f.directory, 'm'))).toThrow(
    'one explicit command entry point'
  );
});
