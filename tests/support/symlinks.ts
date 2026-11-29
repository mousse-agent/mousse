import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * True when this process can create symlinks. Windows needs Developer Mode or admin rights; a test whose input is a
 * symlink skips without them and says so in its name, while everything that needs no link still runs.
 */
export function canCreateSymlinks(): boolean {
  const directory = mkdtempSync(join(tmpdir(), 'mousse-symlink-probe-'))
  try { symlinkSync('target', join(directory, 'probe')); return true } catch { return false } finally { rmSync(directory, { recursive: true, force: true }) }
}
