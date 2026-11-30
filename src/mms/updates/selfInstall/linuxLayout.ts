import { closeSync, constants, fsyncSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isReleaseVersion } from '../../../shared/remoteUpdates'
import { parseExecStart, systemdWord } from '../../startup/linuxSystemd'
import type { Flavor, LinuxArch } from './releaseAssets'

/**
 * A Linux install Mousse can update in place: every version unpacked in its own folder under one root, and a launcher
 * script that `exec`s one of them. The launcher is the stable pointer the service unit and the shell start; switching
 * versions rewrites it in one rename, so a start always finds a whole version. This is the layout Add over SSH
 * installs (`~/.local/share/mousse/cli/<version>/squashfs-root`, `~/.local/bin/mousse-cli`), and the one
 * docs/releases.md has a person set up by hand.
 *
 *   <root>/<version>/squashfs-root/mousse-cli   (or `mousse`, the full package, run with --cli)
 *   <root>/.mousse-update.json                  the journal: previous version, a switch under way, the last result
 *   launcher: #!/bin/sh … `# mousse-managed <id>` … exec "<root>/<version>/squashfs-root/<exe>" …
 */
export interface LinuxInstall {
  root: string
  version: string
  flavor: Flavor
  arch: LinuxArch
  exe: 'mousse-cli' | 'mousse'
  /** The launcher script: the pointer that is switched. */
  launcher: string
  /** The systemd user unit, when there is one. */
  unit?: string
}

export type LinuxDetection = { ok: true; install: LinuxInstall } | { ok: false; reason: string }

export const MARKER = '# mousse-managed'
export const JOURNAL_FILE = '.mousse-update.json'
export const STAGING_PREFIX = '.staging-'
const EXEC_LINE = /^exec "(\/(?:[^"\\$`]|\\["\\$`])+)\/squashfs-root\/(mousse-cli|mousse)"(.*)$/mu
const LAUNCHER_MAX = 8192

/** Where a person learns how to set the layout up once. */
export const LAYOUT_HELP = 'See "Updating Mousse without its desktop app" in docs/releases.md to set it up once.'

function readSmall(path: string): string | undefined {
  try {
    if (statSync(path).size > LAUNCHER_MAX) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function real(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/** The program a systemd unit starts: the first word of `ExecStart=`, read as systemd reads it (quotes, escapes). */
export function unitExecutable(unit: string): string | undefined {
  const line = unit.split('\n').find((row) => row.startsWith('ExecStart='))
  const program = line ? parseExecStart(line.slice('ExecStart='.length).trim())?.program : undefined
  return program?.startsWith('/') ? program : undefined
}

/** `text` inside a shell's double quotes: `"`, `\`, `$` and `` ` `` escaped. */
function shellDoubleQuoted(text: string): string {
  return text.replace(/["\\$`]/gu, '\\$&')
}

/** The version folder a launcher's `exec` line names, and the program in it; undefined when it is not ours. */
export function launcherTarget(text: string): { directory: string; exe: 'mousse-cli' | 'mousse' } | undefined {
  if (!text.startsWith('#!') || !text.split('\n').some((line) => line.startsWith(`${MARKER} `))) return undefined
  const match = EXEC_LINE.exec(text)
  return match ? { directory: match[1]!.replace(/\\(["\\$`])/gu, '$1'), exe: match[2] as 'mousse-cli' | 'mousse' } : undefined
}

/** The same launcher, pointing at `directory`; every other byte is kept, so a launcher Add over SSH wrote stays its own. */
export function retargetLauncher(text: string, directory: string): string {
  if (!directory.startsWith('/') || /[\u0000-\u001f\u007f]/u.test(directory)) throw new Error(`Refused an unusual install path: ${JSON.stringify(directory)}`)
  if (!launcherTarget(text)) throw new Error('The launcher is not one Mousse manages.')
  return text.replace(EXEC_LINE, (_line, _dir: string, exe: string, rest: string) => `exec "${shellDoubleQuoted(directory)}/squashfs-root/${exe}"${rest}`)
}

/**
 * The install this process runs from, when it is the layout above: `execPath` is
 * `<root>/<version>/squashfs-root/<exe>` for the running version, and a launcher (the user unit's program, or
 * `~/.local/bin/mousse-cli`) points at it. Anything else says why it is not updated in place.
 */
export function detectLinuxInstall(input: {
  execPath: string
  version: string
  arch: string
  userHome: string
}): LinuxDetection {
  const arch: LinuxArch | undefined = input.arch === 'x64' ? 'x64' : input.arch === 'arm64' ? 'arm64' : undefined
  if (!arch) return { ok: false, reason: `Mousse is released for x64 and arm64 Linux; this computer is ${input.arch}.` }
  const exePath = real(input.execPath)
  const exe = basename(exePath)
  const unpacked = dirname(exePath)
  const versionDir = dirname(unpacked)
  if ((exe !== 'mousse-cli' && exe !== 'mousse') || basename(unpacked) !== 'squashfs-root' || basename(versionDir) !== input.version || !isReleaseVersion(input.version))
    return { ok: false, reason: `Mousse runs here from ${unpacked}, which is not a versioned install it can update in place. ${LAYOUT_HELP}` }
  const candidates: string[] = []
  const unitPath = join(input.userHome, '.config', 'systemd', 'user', 'mousse-mms.service')
  const unit = readSmall(unitPath)
  const fromUnit = unit ? unitExecutable(unit) : undefined
  if (fromUnit) candidates.push(fromUnit)
  candidates.push(join(input.userHome, '.local', 'bin', 'mousse-cli'))
  for (const launcher of candidates) {
    const text = readSmall(launcher)
    const target = text ? launcherTarget(text) : undefined
    if (target && target.exe === exe && real(target.directory) === versionDir)
      return {
        ok: true,
        install: { root: dirname(versionDir), version: input.version, flavor: exe === 'mousse' ? 'full' : 'cli', arch, exe, launcher, ...(unit ? { unit: unitPath } : {}) }
      }
  }
  return { ok: false, reason: `No Mousse launcher points at ${versionDir} (looked at ${candidates.join(', ')}). ${LAYOUT_HELP}` }
}

/** The program of `version` under `root`. */
export function versionExecutable(install: Pick<LinuxInstall, 'root' | 'exe'>, version: string): string {
  return join(install.root, version, 'squashfs-root', install.exe)
}

/** The versions unpacked under the root, each with its program in place. */
export function installedVersions(install: Pick<LinuxInstall, 'root' | 'exe'>): string[] {
  let names: string[]
  try {
    names = readdirSync(install.root)
  } catch {
    return []
  }
  return names.filter((name) => {
    if (!isReleaseVersion(name)) return false
    try {
      return statSync(versionExecutable(install, name)).isFile()
    } catch {
      return false
    }
  })
}

/** Writes `text` to `path` in one rename: a reader sees the old file or the new one, never part of either. */
export function replaceFile(path: string, text: string, mode: number): void {
  const temporary = `${path}.part.${process.pid}`
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, mode)
  try {
    writeSync(fd, text)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  try {
    const dir = openSync(dirname(path), 'r')
    try {
      fsyncSync(dir)
    } finally {
      closeSync(dir)
    }
  } catch {
    // Some file systems cannot sync a folder; the rename is still atomic.
  }
}

/** Points the launcher at `version`. Returns the version it pointed at before. */
export function switchLauncher(install: Pick<LinuxInstall, 'root' | 'launcher'>, version: string): string | undefined {
  const text = readSmall(install.launcher)
  const target = text ? launcherTarget(text) : undefined
  if (!text || !target) throw new Error(`The launcher ${install.launcher} changed and is no longer one Mousse manages.`)
  replaceFile(install.launcher, retargetLauncher(text, join(install.root, version)), 0o755)
  return basename(target.directory)
}

/**
 * A unit written before the launcher was the stable path (`service install` run through a launcher wrote the
 * versioned program, as Add over SSH's installs have) starts one version whatever the launcher says. Its `ExecStart=`
 * is pointed at the launcher instead; every other byte stays. Returns whether it changed (systemd then reloads).
 */
export function pointUnitAtLauncher(install: Pick<LinuxInstall, 'root' | 'launcher' | 'unit'>): boolean {
  if (!install.unit) return false
  const text = readSmall(install.unit)
  const program = text ? unitExecutable(text) : undefined
  if (!text || !program || program === install.launcher) return false
  const prefix = `${install.root}/`
  if (!program.startsWith(prefix) || !/^[^/]+\/squashfs-root\/(?:mousse-cli|mousse)$/u.test(program.slice(prefix.length))) return false
  const next = text.replace(/^ExecStart=(.*)$/mu, (line: string, value: string) => {
    const parsed = parseExecStart(value.trim())
    if (!parsed) return line
    // The launcher adds `--cli` for the full package itself.
    return `ExecStart=${parsed.prefix}${systemdWord(install.launcher)}${parsed.rest.replace(/^ --cli(?=\s|$)/u, '')}`
  })
  if (next === text) return false
  replaceFile(install.unit, next, 0o644)
  return true
}

/** The launcher of the install `execPath` runs from, for `service install` to write instead of the program itself. */
export function managedLauncherFor(execPath: string, version: string, userHome: string, arch = process.arch): string | undefined {
  const detected = detectLinuxInstall({ execPath, version, arch, userHome })
  return detected.ok ? detected.install.launcher : undefined
}

/** The version the launcher starts now. */
export function launcherVersion(install: LinuxInstall): string | undefined {
  const text = readSmall(install.launcher)
  const target = text ? launcherTarget(text) : undefined
  return target ? basename(target.directory) : undefined
}

// ---------------------------------------------------------------------------- journal

export type SwitchKind = 'update' | 'rollback'

/** The update request a switch carries out (`update.status` of it is answered after the restart too). */
export interface SwitchRequest {
  id: string
  node: string
}

export interface UpdateJournal {
  /** The version kept for Roll back. */
  previous?: string
  /**
   * A switch not yet confirmed either way: `handoff` is the pid of the process restarting it; `failure` is why it
   * failed while what starts could not yet be confirmed back on `from` (both versions stay until it is).
   */
  pending?: { kind: SwitchKind; from: string; to: string; at: number; handoff?: number; request?: SwitchRequest; failure?: string }
  /** How the last switch ended. */
  last?: { kind: SwitchKind; from: string; to: string; result: 'updated' | 'rolled_back' | 'failed'; reason?: string; at: number; request?: SwitchRequest }
}

const REQUEST_ID = /^[0-9A-Za-z-]{1,64}$/u

function parseRequest(value: unknown): SwitchRequest | undefined {
  const r = value as Partial<SwitchRequest> | undefined
  return r && typeof r.id === 'string' && REQUEST_ID.test(r.id) && typeof r.node === 'string' && r.node.length > 0 && r.node.length <= 200
    ? { id: r.id, node: r.node }
    : undefined
}

export function journalPath(root: string): string {
  return join(root, JOURNAL_FILE)
}

export function readJournal(root: string): UpdateJournal {
  try {
    const value = JSON.parse(readFileSync(journalPath(root), 'utf8')) as UpdateJournal
    if (!value || typeof value !== 'object') return {}
    const out: UpdateJournal = {}
    if (isReleaseVersion(value.previous)) out.previous = value.previous
    const p = value.pending
    if (p && isReleaseVersion(p.from) && isReleaseVersion(p.to) && (p.kind === 'update' || p.kind === 'rollback'))
      out.pending = {
        kind: p.kind,
        from: p.from,
        to: p.to,
        at: Number(p.at) || 0,
        ...(Number.isSafeInteger(p.handoff) && (p.handoff as number) > 0 ? { handoff: p.handoff } : {}),
        ...(parseRequest(p.request) ? { request: parseRequest(p.request) } : {}),
        ...(typeof p.failure === 'string' && p.failure ? { failure: p.failure.slice(0, 500) } : {})
      }
    const l = value.last
    if (l && isReleaseVersion(l.from) && isReleaseVersion(l.to) && ['updated', 'rolled_back', 'failed'].includes(l.result))
      out.last = {
        kind: l.kind === 'rollback' ? 'rollback' : 'update',
        from: l.from,
        to: l.to,
        result: l.result,
        ...(typeof l.reason === 'string' ? { reason: l.reason.slice(0, 500) } : {}),
        at: Number(l.at) || 0,
        ...(parseRequest(l.request) ? { request: parseRequest(l.request) } : {})
      }
    return out
  } catch {
    return {}
  }
}

export function writeJournal(root: string, journal: UpdateJournal): void {
  replaceFile(journalPath(root), `${JSON.stringify(journal, null, 2)}\n`, 0o600)
}

/**
 * Removes version folders other than `keep` (the running one and the one kept for Roll back), and staging folders
 * left by an update that stopped. Only folders named like a version or a staging folder are touched.
 */
export function prune(install: Pick<LinuxInstall, 'root'>, keep: ReadonlyArray<string | undefined>): string[] {
  const kept = new Set(keep.filter(Boolean))
  const removed: string[] = []
  let names: string[]
  try {
    names = readdirSync(install.root)
  } catch {
    return removed
  }
  for (const name of names) {
    const ours = isReleaseVersion(name) || (name as string).startsWith(STAGING_PREFIX)
    if (!ours || kept.has(name)) continue
    try {
      rmSync(join(install.root, name), { recursive: true, force: true })
      removed.push(name)
    } catch {
      // Left for the next update.
    }
  }
  return removed
}
