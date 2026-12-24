import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createProcessRunner } from './iterm-process.mjs';

const command = (source) => [process.execPath, '-e', source];

function fixture() {
  const controller = new AbortController();
  const run = createProcessRunner({
    signal: controller.signal,
    checkCancelled: () => {
      if (controller.signal.aborted) throw new Error('cancelled');
    },
  });
  return { controller, run };
}

test('captured native output retains its nonzero exit code and spawn notification', async () => {
  const { run } = fixture();
  let spawned = 0;
  expect(
    await run(command('console.log("partial receipt"); process.exit(3)'), 2000, true, () => {
      spawned++;
    })
  ).toEqual({ code: 3, text: 'partial receipt\n' });
  expect(spawned).toBe(1);
});

test('ordinary build failure retains the compiler exit code', async () => {
  const { run } = fixture();
  await expect(run(command('process.exit(7)'), 2000)).rejects.toMatchObject({
    message: 'Build step exited 7',
    exitCode: 7,
  });
});

test.each([
  ['hides routine output of a quiet step that succeeds', 0, ''],
  ['shows the output of a quiet step that fails', 5, 'signing detail\n'],
])('%s', async (_name, code, shown) => {
  const runner = path.join(import.meta.dir, 'iterm-process.mjs');
  const step = `console.error('signing detail'); process.exit(${code})`;
  const child = Bun.spawn(
    command(`
      import { createProcessRunner } from ${JSON.stringify(runner)};
      const run = createProcessRunner({ signal: new AbortController().signal, checkCancelled() {} });
      await run([process.execPath, '-e', ${JSON.stringify(step)}], 5000, false, undefined, true).catch(() => {});
    `),
    { stdout: 'pipe', stderr: 'pipe' }
  );
  const stderr = await new Response(child.stderr).text();
  expect(await child.exited).toBe(0);
  expect(stderr).toBe(shown);
});

test.each([
  ['an interrupt', 'setInterval(() => {}, 1000)'],
  [
    'successful exit after an interrupt',
    'process.on("SIGINT", () => process.exit(0)); setInterval(() => {}, 1000)',
  ],
  ['an ignored interrupt', 'process.on("SIGINT", () => {}); setInterval(() => {}, 1000)'],
])('a build deadline is a timeout after %s', async (_name, source) => {
  const { run } = fixture();
  await expect(run(command(source), 400)).rejects.toMatchObject({
    message: 'Build step timed out after 0.4 seconds',
    exitCode: 124,
    timeoutMs: 400,
  });
});

const driver = (pidFile) =>
  command(`
    const compiler = Bun.spawn(['/bin/sleep', '30'], { detached: true });
    process.on('SIGINT', () => { compiler.kill('SIGKILL'); process.exit(130); });
    await Bun.write(${JSON.stringify(pidFile)}, String(compiler.pid));
    setInterval(() => {}, 1000);
  `);

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (check) => {
  for (let attempt = 0; attempt < 100 && !(await check()); attempt++) await Bun.sleep(20);
  return check();
};

test.each(['timeout', 'cancellation'])('a build %s stops the compiler it started', async (stop) => {
  const directory = await mkdtemp(path.join(tmpdir(), 'iterm-process-'));
  const pidFile = path.join(directory, 'compiler.pid');
  const { controller, run } = fixture();
  let compiler;
  try {
    const build = run(driver(pidFile), stop === 'timeout' ? 1500 : 30000).catch((error) => error);
    expect(await until(() => Bun.file(pidFile).exists())).toBe(true);
    compiler = Number(await Bun.file(pidFile).text());
    expect(alive(compiler)).toBe(true);
    if (stop === 'cancellation') controller.abort();
    expect((await build).message).toBe(
      stop === 'timeout' ? 'Build step timed out after 1.5 seconds' : 'cancelled'
    );
    expect(await until(() => !alive(compiler))).toBe(true);
  } finally {
    if (compiler && alive(compiler)) process.kill(compiler, 'SIGKILL');
    await rm(directory, { recursive: true, force: true });
  }
});

test('a captured native timeout ends with SIGTERM and retains partial output', async () => {
  const { run } = fixture();
  const result = await run(
    command('console.log("partial"); setInterval(() => {}, 1000)'),
    400,
    true
  );
  expect(result.code).not.toBe(0);
  expect(result.text).toBe('partial\n');
});

test('pre-cancelled work never spawns a process', async () => {
  const { controller, run } = fixture();
  controller.abort();
  let spawned = false;
  await expect(
    run(command('process.exit(0)'), 2000, false, () => {
      spawned = true;
    })
  ).rejects.toThrow('cancelled');
  expect(spawned).toBe(false);
});
