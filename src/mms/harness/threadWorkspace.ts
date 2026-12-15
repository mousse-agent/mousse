import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * The folder a runtime keeps under `base` for a thread with no project (`ProviderAdapter.standaloneWorkspace`):
 * `<base>/workspaces/<SHA-256 of the thread id>`. Making it and removing it name the same folder.
 */
export function threadWorkspaceFolder(base: string, threadId: string): string {
  return join(base, 'workspaces', createHash('sha256').update(threadId).digest('hex'))
}

/** Makes a thread's folder when first asked for, readable by the user only, and returns it. */
export function ensureThreadWorkspace(folder: string): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  return folder
}

/**
 * Removes a thread's folder with all it holds: the thread was deleted for good (`ProviderAdapter.releaseStandaloneWorkspace`).
 * Nothing happens when there is none. A file that cannot be removed (one another program holds open) throws, so the
 * delete tries again.
 */
export async function removeThreadWorkspace(folder: string): Promise<void> {
  await rm(folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}
