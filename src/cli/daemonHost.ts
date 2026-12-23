/**
 * Credential-capable host for the packaged MMS daemon.
 * Headless Electron dual-mode preserves safeStorage and the node-pty ABI.
 */

import { createRequire } from 'module'
import {
  isElectronMainProcess,
  resolveCliInvocation,
  resolvePackagedCliLauncher
} from './cliLaunch'

export type DaemonHostMode = 'electron-dual-mode' | 'system-node'

export interface DaemonHostResolution {
  mode: DaemonHostMode
  command: string
  argsPrefix: string[]
  env: NodeJS.ProcessEnv
  /** Human-readable reason for the chosen host. */
  reason: string
  /** Whether node-pty probe passed for this host (when probed). */
  nodePtyOk?: boolean
}

/**
 * Probe whether node-pty can load in the *current* process (smoke / test helper).
 * Does not spawn children.
 */
export function probeNodePtyInCurrentProcess(): { ok: boolean; error?: string } {
  try {
    // The CLI bundle is ESM; createRequire keeps the native addon probe synchronous.
    const requireFromHere = createRequire(import.meta.url)
    const pty = requireFromHere('node-pty') as { spawn?: unknown }
    if (!pty || typeof pty.spawn !== 'function') {
      return { ok: false, error: 'node-pty loaded but spawn is missing' }
    }
    return { ok: true }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

/**
 * Resolve how to spawn the packaged/local MMS daemon host.
 * Prefer dual-mode Electron when already in Electron or packaged launcher requires it.
 * A successful node-pty probe alone cannot make Node safeStorage-capable.
 */
export function resolveDaemonHostInvocation(
  scriptPath?: string
): DaemonHostResolution {
  const base = resolveCliInvocation(scriptPath)
  const packaged = resolvePackagedCliLauncher()
  const inElectron = isElectronMainProcess()
  if (!inElectron && !packaged) {
    const nodePtyOk = probeNodePtyInCurrentProcess().ok
    return {
      mode: 'system-node',
      command: base.command,
      argsPrefix: base.argsPrefix,
      env: base.env,
      reason: nodePtyOk
        ? 'System Node with loadable node-pty'
        : 'System Node selected but node-pty failed to load — PTY features may be unavailable',
      nodePtyOk
    }
  }

  return {
    mode: 'electron-dual-mode',
    command: base.command,
    argsPrefix: base.argsPrefix,
    env: { ...base.env, MOUSSE_CLI: '1' },
    reason:
      'Headless Electron dual-mode (--cli) for Electron-ABI native modules (node-pty). ' +
      'Electron safeStorage is required even when node-pty can load under Node.'
  }
}
