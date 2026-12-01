import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { defaultTempRoot, sweepTempRoot } from '../src/capture/sweep-temp.js';

let root: string;

beforeEach(async () => {
  // mkdtemp gives an isolated, absolute root so tests never touch the real root.
  root = await mkdtemp(path.join(os.tmpdir(), 'magpie-sweep-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function exists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

describe('defaultTempRoot', () => {
  it('is exactly os.tmpdir()/magpie', () => {
    expect(defaultTempRoot()).toBe(path.join(os.tmpdir(), 'magpie'));
  });
});

describe('sweepTempRoot', () => {
  it('is a no-op when the root does not exist', async () => {
    await expect(sweepTempRoot(path.join(root, 'absent'))).resolves.toBeUndefined();
  });

  it('removes direct UUID-named job directories and keeps the root itself', async () => {
    const first = randomUUID();
    const second = randomUUID();
    await mkdir(path.join(root, first, 'nested'), { recursive: true });
    await writeFile(path.join(root, first, 'nested', 'job.bin'), 'data');
    await mkdir(path.join(root, second), { recursive: true });

    await sweepTempRoot(root);

    await expect(exists(path.join(root, first))).resolves.toBe(false);
    await expect(exists(path.join(root, second))).resolves.toBe(false);
    await expect(exists(root)).resolves.toBe(true);
  });

  it('preserves unrelated names, non-UUID directories, and UUID-named files', async () => {
    const keepDir = path.join(root, 'scratch');
    const uuidFile = path.join(root, randomUUID());
    await mkdir(keepDir, { recursive: true });
    await writeFile(uuidFile, 'not a directory');

    await sweepTempRoot(root);

    await expect(exists(keepDir)).resolves.toBe(true);
    await expect(exists(uuidFile)).resolves.toBe(true);
  });

  it('skips symlink entries instead of following or removing them', async () => {
    const outside = await mkdtemp(path.join(os.tmpdir(), 'magpie-sweep-outside-'));
    try {
      const uuidDir = randomUUID();
      const linkName = randomUUID();
      await mkdir(path.join(root, uuidDir), { recursive: true });
      await writeFile(path.join(outside, 'keep.txt'), 'keep');
      await symlink(outside, path.join(root, linkName));

      await sweepTempRoot(root);

      // The real UUID directory goes, the sibling symlink and its target stay.
      await expect(exists(path.join(root, uuidDir))).resolves.toBe(false);
      await expect(lstat(path.join(root, linkName))).resolves.toBeDefined();
      await expect(exists(path.join(outside, 'keep.txt'))).resolves.toBe(true);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('rejects a symlinked root without touching its target', async () => {
    const realRoot = await mkdtemp(path.join(os.tmpdir(), 'magpie-sweep-real-'));
    const linkRoot = path.join(root, 'link-root');
    try {
      const uuidDir = randomUUID();
      await mkdir(path.join(realRoot, uuidDir), { recursive: true });
      await symlink(realRoot, linkRoot);

      await expect(sweepTempRoot(linkRoot)).rejects.toThrow();

      await expect(exists(path.join(realRoot, uuidDir))).resolves.toBe(true);
    } finally {
      await rm(realRoot, { recursive: true, force: true });
    }
  });

  it('rejects a root that is a real file rather than a directory', async () => {
    const fileRoot = path.join(root, 'not-a-dir');
    await writeFile(fileRoot, 'file');

    await expect(sweepTempRoot(fileRoot)).rejects.toThrow();
  });

  it('rejects a relative root path', async () => {
    await expect(sweepTempRoot('relative/magpie')).rejects.toThrow();
  });

  it('surfaces I/O failures other than a missing root', async () => {
    const fileRoot = path.join(root, 'a-file');
    await writeFile(fileRoot, 'file');

    // lstat on a path whose parent is a file fails with ENOTDIR, not ENOENT.
    await expect(sweepTempRoot(path.join(fileRoot, 'child'))).rejects.toThrow();
  });
});

describe('sweepTempRoot after a real sweep', () => {
  it('leaves the directory empty when every entry is a UUID directory', async () => {
    await mkdir(path.join(root, randomUUID()), { recursive: true });
    await mkdir(path.join(root, randomUUID()), { recursive: true });

    await sweepTempRoot(root);

    await expect(readdir(root)).resolves.toEqual([]);
  });
});
