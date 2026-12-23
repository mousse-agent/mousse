/**
 * Local IPC endpoint resolution for MMS protocol.
 * Windows named pipe from SHA-256 of canonical home; Unix socket under home.
 */

import { createHash } from 'crypto'
import { existsSync, unlinkSync } from 'fs'
import { join } from 'path'
import { canonicalizeHome } from '../ownership/MmsOwnerLease'

export function hashHomeForEndpoint(homeDir: string): string {
  return createHash('sha256').update(canonicalizeHome(homeDir), 'utf-8').digest('hex').slice(0, 32)
}

/** Windows named pipe path for this home (not a filesystem path). */
export function windowsNamedPipePath(homeDir: string): string {
  const h = hashHomeForEndpoint(homeDir)
  return `\\\\.\\pipe\\mousse-mms-${h}`
}

/** Unix domain socket path under MOUSSE_HOME. */
export function unixSocketPath(homeDir: string): string {
  return join(canonicalizeHome(homeDir), 'mms.sock')
}

export function resolveLocalEndpoint(homeDir: string): {
  path: string
  platform: 'win32' | 'unix'
} {
  if (process.platform === 'win32') {
    return { path: windowsNamedPipePath(homeDir), platform: 'win32' }
  }
  return { path: unixSocketPath(homeDir), platform: 'unix' }
}

/** Only for the service that holds the home: a socket there is its own, or left by one that is gone. */
export function unlinkUnixSocketIfExists(homeDir: string): void {
  if (process.platform === 'win32') return
  const sock = unixSocketPath(homeDir)
  try {
    if (existsSync(sock)) unlinkSync(sock)
  } catch {
    /* ignore */
  }
}
