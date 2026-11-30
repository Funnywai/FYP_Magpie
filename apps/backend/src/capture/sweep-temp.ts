import { lstat, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { uuidSchema } from '@magpie/shared';

/** The single service-owned temp root; every attempt lives directly under it. */
export function defaultTempRoot(): string {
  return path.join(os.tmpdir(), 'magpie');
}

function isMissing(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Remove job directories left behind by a previous crashed run.
 *
 * Safety rules:
 * - The root must be an absolute path to a real directory, never a symlink.
 * - Only direct children whose names are exact Postgres GUIDs are removed.
 * - Symlink entries are skipped, so a hostile link cannot redirect the delete.
 * - A missing root is a no-op; every other I/O failure propagates to the caller
 *   (index.ts runs this once at startup and should refuse to boot on failure).
 */
export async function sweepTempRoot(root: string = defaultTempRoot()): Promise<void> {
  if (!path.isAbsolute(root)) {
    throw new Error('Temp sweep root must be an absolute path');
  }

  let rootStat;
  try {
    rootStat = await lstat(root);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error('Temp sweep root must be a real directory');
  }

  const entries = await readdir(root, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (!uuidSchema.safeParse(entry.name).success) continue;

    const target = path.join(root, entry.name);
    // Re-check with lstat: a directory could be swapped for a symlink between
    // readdir and rm, and rm would follow it.
    const targetStat = await lstat(target);
    if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) continue;

    await rm(target, { recursive: true, force: true });
  }
}
