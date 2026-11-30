import type { Flavor, LinuxArch } from './releaseAssets'

/**
 * An install this service can update in place, as the handoff receives it (JSON on its command line). `root` holds
 * the versions kept, the staging folders, the journal and the lock key; each platform switches versions its own way.
 *
 * - `linux`: versioned folders under `root` and a launcher script, switched in one rename (`linuxLayout.ts`).
 * - `darwin`: the signed bundle at `app` (the path the login agent starts), swapped for a verified clone of a kept
 *   version in `root` (`macInstaller.ts`).
 * - `win32` `portable`: the portable CLI at `exe`, replaced by a kept copy once the service let go of it.
 * - `win32` `installed`: the app installed by its setup program in `installDir`; a kept setup program of the version
 *   switched to runs silently (`winInstaller.ts`).
 */
export type InstallTarget =
  | { platform: 'linux'; root: string; launcher: string; exe: 'mousse-cli' | 'mousse'; flavor: Flavor; arch: LinuxArch; unit?: string }
  | { platform: 'darwin'; root: string; app: string; arch: LinuxArch }
  | { platform: 'win32'; shape: 'portable'; root: string; exe: string; arch: LinuxArch }
  | { platform: 'win32'; shape: 'installed'; root: string; installDir: string; arch: LinuxArch }

/**
 * Who starts the service again after the clean stop: its systemd user unit, its login agent, its Windows scheduled
 * task, nobody (a `service run` or `service start` process, started again with the same arguments), or no service
 * runs at all.
 */
export type Supervisor =
  | { kind: 'systemd'; unit: string }
  | { kind: 'launchd'; label: string }
  | { kind: 'task'; name: string }
  | { kind: 'process'; args: string[] }
  | { kind: 'none' }

export function describeSupervisor(supervisor: Supervisor): string {
  switch (supervisor.kind) {
    case 'systemd':
      return `systemd user unit ${supervisor.unit}`
    case 'launchd':
      return `login agent ${supervisor.label}`
    case 'task':
      return `scheduled task ${supervisor.name}`
    case 'process':
      return 'a service started from the command line'
    case 'none':
      return 'no running service'
  }
}

const ARCHES = new Set(['x64', 'arm64'])
const PATH_TEXT = /^[^\0\r\n]{1,1000}$/u

/** Reads a target from the handoff's command line; anything off throws. */
export function parseTarget(text: string): InstallTarget {
  const value = JSON.parse(text) as Record<string, unknown>
  const path = (key: string): string => {
    const raw = value[key]
    if (typeof raw !== 'string' || !PATH_TEXT.test(raw)) throw new Error(`The install target's ${key} is not a path.`)
    return raw
  }
  if (!ARCHES.has(value.arch as string)) throw new Error('The install target has no known architecture.')
  const arch = value.arch as LinuxArch
  if (value.platform === 'linux') {
    if (value.exe !== 'mousse-cli' && value.exe !== 'mousse') throw new Error('The install target names an unknown program.')
    return {
      platform: 'linux',
      root: path('root'),
      launcher: path('launcher'),
      exe: value.exe,
      flavor: value.exe === 'mousse' ? 'full' : 'cli',
      arch,
      ...(typeof value.unit === 'string' ? { unit: path('unit') } : {})
    }
  }
  if (value.platform === 'darwin') return { platform: 'darwin', root: path('root'), app: path('app'), arch }
  if (value.platform === 'win32' && value.shape === 'portable') return { platform: 'win32', shape: 'portable', root: path('root'), exe: path('exe'), arch }
  if (value.platform === 'win32' && value.shape === 'installed')
    return { platform: 'win32', shape: 'installed', root: path('root'), installDir: path('installDir'), arch }
  throw new Error('The install target is of no known kind.')
}

const UNIT = /^[A-Za-z0-9@._:-]{1,200}\.service$/u
const TASK = /^[A-Za-z0-9 ._\\-]{1,200}$/u
const LABEL = /^[A-Za-z0-9._-]{1,200}$/u

/** Reads a supervisor from the handoff's command line; anything off throws. */
export function parseSupervisor(text: string): Supervisor {
  const value = JSON.parse(text) as Record<string, unknown>
  switch (value.kind) {
    case 'systemd':
      if (typeof value.unit !== 'string' || !UNIT.test(value.unit)) throw new Error('Unknown unit name.')
      return { kind: 'systemd', unit: value.unit }
    case 'launchd':
      if (typeof value.label !== 'string' || !LABEL.test(value.label)) throw new Error('Unknown agent label.')
      return { kind: 'launchd', label: value.label }
    case 'task':
      if (typeof value.name !== 'string' || !TASK.test(value.name)) throw new Error('Unknown task name.')
      return { kind: 'task', name: value.name }
    case 'process':
      if (!Array.isArray(value.args) || !value.args.every((arg) => typeof arg === 'string' && !arg.includes('\0')) || value.args.length > 32)
        throw new Error('Unknown service arguments.')
      return { kind: 'process', args: value.args as string[] }
    case 'none':
      return { kind: 'none' }
    default:
      throw new Error('Unknown supervisor.')
  }
}
