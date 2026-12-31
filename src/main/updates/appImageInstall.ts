import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, renameSync, unlinkSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { dropForeignAppImageMounts } from '../../cli/appImageMounts'
import { retargetLaunchers } from '../../mms/netEngine/ssh/launcherShims'
import { startLinuxSystemdServiceDetached, systemdUnitRunsHome } from '../../mms/startup/linuxSystemd'

/**
 * Run by this copy's Electron as Node: `pid program ...args`. Waits up to 60 s for the old Mousse to exit, then starts
 * the new AppImage with the same arguments.
 *
 * The new copy must not get any file this one has open. An AppImage runtime unmounts and exits only once no process
 * holds its keep-alive pipe, which every copy holds and passes on to what it starts; a new copy that inherits the old
 * one's pipe, or any file inside the old mount, keeps the old runtime and its mount alive for as long as it runs. Node
 * keeps to itself only the files it inherited at the lowest numbers, and Electron leaves some of its own (from the old
 * mount) open to children too. So every file this helper would pass on gets `/dev/null` in its place: this helper
 * keeps holding the originals until it exits, which it must, as it runs from the old mount.
 */
const RESTART_HELPER = String.raw`
const { readdirSync, readFileSync } = require('node:fs')
const { spawn } = require('node:child_process')
const [pidText, program, ...args] = process.argv.slice(1)
const pid = Number(pidText)
delete process.env.ELECTRON_RUN_AS_NODE
const passedOn = () => {
  const fds = new Set()
  for (const name of readdirSync('/proc/self/fd')) {
    const fd = Number(name)
    if (!(fd > 2)) continue
    try {
      const flags = parseInt(/^flags:\s*([0-7]+)/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))[1], 8)
      if (!(flags & 0o2000000)) fds.add(fd)
    } catch {}
  }
  return fds
}
const launch = (stdio, fallback) => {
  let child
  try { child = spawn(program, args, { detached: true, stdio }) } catch { return fallback ? fallback() : process.exit(1) }
  child.once('spawn', () => process.exit(0))
  child.once('error', () => fallback ? fallback() : process.exit(1))
}
const start = () => {
  let fds = new Set()
  try { fds = passedOn() } catch {}
  if (fds.size === 0) return launch('ignore')
  // fd 0 is /dev/null. Should the mapping fail (too many files for the limit), a plain start beats none.
  const stdio = Array.from({ length: Math.max(...fds) + 1 }, (_, fd) => (fds.has(fd) ? 0 : 'ignore'))
  launch(stdio, () => launch('ignore'))
}
const deadline = performance.now() + 60000
const wait = () => {
  let alive = true
  try { process.kill(pid, 0) } catch (error) { alive = error.code !== 'ESRCH' }
  if (!alive || performance.now() >= deadline) start()
  else setTimeout(wait, 100)
}
wait()
`

export interface AppImageInstallOptions {
  /** The running AppImage (`$APPIMAGE`). */
  current: string
  /** The downloaded release, named as published. */
  downloaded: string
  /** Called once the new file is in place, before the old one is removed. */
  onReplaced?: (destination: string, previous: string) => void
  /** `MOUSSE_HOME`: its `bin/mousse-cli` and `bin/mousse-helper` name the AppImage file, and follow it to a new name. */
  launcherHome?: string
}

/**
 * Where the new release goes: over the running file when its name carries no version (the user
 * chose that name), otherwise beside it under the release's own versioned name.
 */
export function appImageDestination(current: string, downloaded: string): string {
  const name = basename(current)
  return basename(downloaded) === name || !/\d+\.\d+\.\d+/.test(name) ? current : join(dirname(current), basename(downloaded))
}

function moveInto(source: string, destination: string): void {
  try {
    renameSync(source, destination)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    // The download cache is on another file system.
    const part = `${destination}.part`
    copyFileSync(source, part)
    renameSync(part, destination)
    unlinkSync(source)
  }
}

/**
 * Puts a downloaded AppImage in place of the running one. Unlike electron-updater, the old file is
 * removed only after the new one is in place, so a failed move leaves Mousse installed.
 */
export function installAppImage(options: AppImageInstallOptions): string {
  const { current, downloaded } = options
  if (!isAbsolute(current) || current.includes('\0')) throw new Error(`The running AppImage path is not usable: ${current}`)
  const destination = appImageDestination(current, downloaded)
  moveInto(downloaded, destination)
  chmodSync(destination, 0o755)
  options.onReplaced?.(destination, current)
  if (options.launcherHome) retargetLaunchers(options.launcherHome, current, destination)
  if (destination !== current) {
    try {
      unlinkSync(current)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`The previous AppImage was not removed: ${(error as Error).message}`)
    }
  }
  return destination
}

/**
 * Starts `appImage` once process `pid` has exited. Starting it earlier loses to the old process's
 * single-instance lock, and the new copy quits at once.
 *
 * With `serviceHome`, whose service has stopped, its systemd unit starts the new version's service now: it is already
 * starting while the old copy quits and the new one opens. Without such a unit the new copy starts it.
 */
export function startAfterExit(pid: number, appImage: string, args: string[], env: NodeJS.ProcessEnv, serviceHome?: string): void {
  // The AppImage runtime sets these for the copy it starts. The old copy's mount goes away once it exits, so the new
  // copy must not inherit it in PATH and the other search paths (without APPDIR, every mount is dropped).
  const { APPIMAGE: _appImage, APPDIR: _appDir, ARGV0: _argv0, OWD: _owd, ...rest } = env
  dropForeignAppImageMounts(rest, 'linux')
  if (serviceHome && systemdUnitRunsHome(serviceHome)) startLinuxSystemdServiceDetached(rest)
  const child = spawn(process.execPath, ['-e', RESTART_HELPER, '--', String(pid), appImage, ...args], {
    // eslint-disable-next-line mousse/no-console-window -- Linux only.
    detached: true,
    stdio: 'ignore',
    env: { ...rest, ELECTRON_RUN_AS_NODE: '1' }
  })
  child.on('error', (error) => console.warn(`The new Mousse could not be started: ${error.message}`))
  child.unref()
}
