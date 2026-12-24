import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { acquireLock, DEFAULT_LOCK_TIMEOUT } from './iterm-lock.mjs';

const roots = [];
const children = new Set();
afterEach(async () => {
  for (const child of children) {
    child.kill('SIGTERM');
    await child.exited;
  }
  children.clear();
  for (const directory of roots.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'iterm-lock-test-'));
  roots.push(root);
  return { root, lock: path.join(root, 'active.lock') };
}

describe('activity lock ownership', () => {
  test.each(['windows', 'tabs', 'panes', 'read', 'search', 'send', 'send-key', 'prompt', 'new-window', 'new-tab', 'split'])(
    'retains %s as a known lock owner under contention',
    async (operation) => {
      const f = await fixture();
      const lease = await acquireLock(f.lock, { operation });
      await expect(
        acquireLock(f.lock, { operation: 'inspect', timeoutSeconds: 0 })
      ).rejects.toMatchObject({
        lock: { ownerStatus: 'known', operation, ownerPid: process.pid, reason: 'timeout' },
      });
      await lease.release();
      expect(await readdir(f.root)).toEqual([]);
    }
  );

  test('publishes bounded owner metadata, releases once, defaults to 30 seconds', async () => {
    const f = await fixture();
    const lease = await acquireLock(f.lock, { operation: 'inspect' });
    expect(DEFAULT_LOCK_TIMEOUT).toBe(30);
    expect(lease.timeoutSeconds).toBe(30);
    const owner = JSON.parse(await readFile(path.join(f.lock, 'owner.json'), 'utf8'));
    expect(Object.keys(owner).sort()).toEqual([
      'acquiredAt',
      'operation',
      'pid',
      'token',
      'version',
    ]);
    expect(owner.pid).toBe(process.pid);
    await lease.release();
    await lease.release();
    expect(await readdir(f.root)).toEqual([]);
  });

  test('never steals empty legacy locks or malformed owner files', async () => {
    const f = await fixture();
    await mkdir(f.lock);
    for (const [content, status] of [
      [null, 'legacy-or-initializing'],
      ['{broken', 'invalid'],
    ]) {
      if (content) await writeFile(path.join(f.lock, 'owner.json'), content);
      let caught;
      try {
        await acquireLock(f.lock, { operation: 'inspect', timeoutSeconds: 0 });
      } catch (error) {
        caught = error;
      }
      expect(caught.lock).toMatchObject({
        ownerStatus: status,
        processState: 'unknown',
        reason: 'timeout',
      });
    }
  });

  test('refuses release when ownership changes externally', async () => {
    const f = await fixture();
    const lease = await acquireLock(f.lock, { operation: 'read' });
    await writeFile(
      path.join(f.lock, 'owner.json'),
      JSON.stringify({
        version: 1,
        token: '00000000-0000-4000-8000-000000000000',
        pid: process.pid,
        operation: 'send',
        acquiredAt: new Date().toISOString(),
      })
    );
    await expect(lease.release()).rejects.toMatchObject({
      lock: { reason: 'ownership-changed' },
    });
    expect(await readdir(f.lock)).toEqual(['owner.json']);
  });

  test('cancels cleanly while waiting for a held lock', async () => {
    const f = await fixture();
    const lease = await acquireLock(f.lock, { operation: 'read' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(
      acquireLock(f.lock, { operation: 'inspect', timeoutSeconds: 5, signal: controller.signal })
    ).rejects.toMatchObject({
      lock: { reason: 'cancelled', ownerStatus: 'known', operation: 'read' },
    });
    await lease.release();
  });
});
