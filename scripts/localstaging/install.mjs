// Mousse localstaging's install on this computer: one unpacked app per update under `versions/`, `current` pointing
// at the one in use, and the localstaging profile (its home) kept apart and never touched by an update.
//
//   <install>/versions/<id>/mousse-localstaging   Electron's binary, renamed (an installed app: its package decides)
//   <install>/versions/<id>/resources/app/        package.json with "mousseFlavour": "localstaging", out/, localstaging.json
//   <install>/current -> versions/<id>
//   <install>/electron/<version>/                 Electron, copied once; versions hard-link to it
//   <install>/deps/<hash>/node_modules            dependencies, copied once per lockfile
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'

export const BINARY = process.platform === 'win32' ? 'mousse-localstaging.exe' : 'mousse-localstaging'
export const DESKTOP_FILE = 'mousse-localstaging.desktop'
/** Variables a parent Mousse or shell may pass down that must not reach the app: they would point it at another home. */
const INHERITED = ['MOUSSE_HOME', 'MOUSSE_ELECTRON_USER_DATA', 'MOUSSE_FLAVOUR', 'MOUSSE_CLI', 'MOUSSE_VERSION', 'MOUSSE_PROFILE',
  'ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'MOUSSE_REPO_ROOT', 'MOUSSE_WORKTREE_ROOT']

export function defaultPaths(env = process.env) {
  const home = env.HOME || homedir()
  return {
    install: join(home, '.local', 'share', 'mousse-localstaging'),
    home: join(home, '.mousse-localstaging'),
    applications: join(home, '.local', 'share', 'applications')
  }
}

/** Refuses Mousse's own home (`~/.mousse`, through $HOME or the user database): localstaging never opens it. */
export function assertLocalstagingHome(home) {
  const homes = [homedir(), (() => { try { return userInfo().homedir } catch { return undefined } })(), process.env.HOME].filter(Boolean)
  if (homes.some((h) => resolve(join(h, '.mousse')) === resolve(home))) {
    throw new Error(`Refusing ${home}: that is Mousse's own home. Mousse localstaging keeps its own (default ~/.mousse-localstaging).`)
  }
}

export function versionId(date, commit) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-${commit.slice(0, 7)}`
}

/** The app version a localstaging build reports: the base version, marked so no updater or person mistakes it. */
export function localstagingVersion(baseVersion, id) {
  return `${baseVersion.replace(/-.*$/, '')}-localstaging.${id.replace(/[^0-9a-z]+/gi, '.')}`
}

export function currentVersion(install) {
  try {
    return basename(readlinkSync(join(install, 'current')))
  } catch {
    return undefined
  }
}

export function listVersions(install) {
  const dir = join(install, 'versions')
  return existsSync(dir) ? readdirSync(dir).filter((name) => existsSync(join(dir, name, 'resources', 'app', 'package.json'))).sort() : []
}

/**
 * Stages one version from a build: Electron (copied once per version into the install, then hard-linked), the
 * renamed binary, the app (package.json with the flavour, out/, the manifest), dependencies (copied once per
 * lockfile), the icon and the helpers.
 */
export function stageVersion({ install, id, build, appVersion, manifest, icon, helpers = {}, depsHash }) {
  const electronVersion = JSON.parse(readFileSync(join(build.nodeModules, 'electron', 'package.json'), 'utf8')).version
  const electronDir = join(install, 'electron', electronVersion)
  if (!existsSync(join(electronDir, '.complete'))) {
    rmSync(electronDir, { recursive: true, force: true })
    cpSync(join(build.nodeModules, 'electron', 'dist'), electronDir, { recursive: true, verbatimSymlinks: true })
    writeFileSync(join(electronDir, '.complete'), electronVersion)
  }
  const depsDir = join(install, 'deps', depsHash)
  if (!existsSync(join(depsDir, '.complete'))) {
    rmSync(depsDir, { recursive: true, force: true })
    mkdirSync(depsDir, { recursive: true })
    cpSync(build.nodeModules, join(depsDir, 'node_modules'), { recursive: true, verbatimSymlinks: true })
    writeFileSync(join(depsDir, '.complete'), depsHash)
  }

  const target = join(install, 'versions', id)
  const staging = `${target}.staging`
  rmSync(staging, { recursive: true, force: true })
  mkdirSync(dirname(staging), { recursive: true })
  const linked = spawnSync('cp', ['-al', `${electronDir}/.`, staging], { stdio: 'ignore' })
  if (linked.status !== 0) cpSync(electronDir, staging, { recursive: true, verbatimSymlinks: true })
  rmSync(join(staging, '.complete'), { force: true })
  const electronBinary = process.platform === 'win32' ? 'electron.exe' : 'electron'
  renameSync(join(staging, electronBinary), join(staging, BINARY))

  const app = join(staging, 'resources', 'app')
  mkdirSync(app, { recursive: true })
  const pkg = JSON.parse(readFileSync(join(build.src, 'package.json'), 'utf8'))
  const appPackage = { name: pkg.name, productName: 'Mousse localstaging', version: appVersion, description: pkg.description, author: pkg.author, license: pkg.license, main: pkg.main, type: pkg.type, mousseFlavour: 'localstaging' }
  writeFileSync(join(app, 'package.json'), `${JSON.stringify(appPackage, null, 2)}\n`)
  cpSync(join(build.src, 'out'), join(app, 'out'), { recursive: true, verbatimSymlinks: true })
  symlinkSync(relative(app, join(depsDir, 'node_modules')), join(app, 'node_modules'))
  writeFileSync(join(app, 'localstaging.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  if (icon) {
    cpSync(icon, join(staging, 'resources', 'icon.png'))
    cpSync(icon, join(install, 'icon.png'))
  }
  for (const [name, dir] of Object.entries(helpers)) cpSync(dir, join(staging, 'resources', name), { recursive: true, filter: (path) => basename(path) !== '.complete' })
  rmSync(target, { recursive: true, force: true })
  renameSync(staging, target)
  return target
}

/** Points `current` at a version, atomically. */
export function switchCurrent(install, id) {
  const link = join(install, 'current')
  const temp = `${link}.next`
  rmSync(temp, { force: true })
  symlinkSync(join('versions', id), temp)
  renameSync(temp, link)
}

/** The launcher entry (Linux), pointing at `current`, so it survives every update. Pure. */
export function desktopEntry(install, extraArgs = []) {
  const exec = [join(install, 'current', BINARY), ...extraArgs].map((part) => (/[\s"]/.test(part) ? `"${part.replace(/"/g, '\\"')}"` : part)).join(' ')
  return ['[Desktop Entry]', 'Type=Application', 'Name=Mousse localstaging', 'Comment=Mousse with your ready pull requests',
    `Exec=${exec}`, `Icon=${join(install, 'icon.png')}`, 'Terminal=false', 'Categories=Development;', 'StartupWMClass=mousse-localstaging', ''].join('\n')
}

export function writeDesktopEntry(applications, install, extraArgs) {
  mkdirSync(applications, { recursive: true })
  writeFileSync(join(applications, DESKTOP_FILE), desktopEntry(install, extraArgs))
}

/** Deletes versions other than the newest `keep` (always keeping `current`), and Electron and dependency copies none uses. */
export function pruneVersions(install, keep = 2) {
  const current = currentVersion(install)
  const versions = listVersions(install)
  const kept = new Set([...versions.slice(-keep), current].filter(Boolean))
  for (const id of versions) if (!kept.has(id)) rmSync(join(install, 'versions', id), { recursive: true, force: true })
  const usedDeps = new Set()
  const usedElectron = new Set()
  for (const id of kept) {
    const app = join(install, 'versions', id, 'resources', 'app')
    try { usedDeps.add(basename(dirname(resolve(app, readlinkSync(join(app, 'node_modules')))))) } catch { /* none */ }
    try { usedElectron.add(JSON.parse(readFileSync(join(app, 'localstaging.json'), 'utf8')).electron) } catch { /* none */ }
  }
  for (const [dir, used] of [['deps', usedDeps], ['electron', usedElectron]]) {
    const root = join(install, dir)
    if (!existsSync(root)) continue
    for (const name of readdirSync(root)) if (!used.has(name)) rmSync(join(root, name), { recursive: true, force: true })
  }
  return [...kept]
}

/** The environment the app starts with: the caller's, minus anything that would point it at another home. */
export function appEnvironment(env, { home, defaultHome, extra = {} }) {
  const clean = { ...env }
  for (const name of INHERITED) delete clean[name]
  if (home && resolve(home) !== resolve(defaultHome)) clean.MOUSSE_HOME = home
  return { ...clean, ...extra }
}

function readRuntime(home) {
  try {
    return JSON.parse(readFileSync(join(home, 'mms.runtime.json'), 'utf8'))
  } catch {
    return undefined
  }
}

function pidsUnder(install) {
  // Started through `current` or straight from a version folder; nothing outside this install matches.
  const escaped = resolve(install).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const out = spawnSync('pgrep', ['-f', `^${escaped}/(versions|current)/`], { encoding: 'utf8' })
  return (out.stdout ?? '').split('\n').map((line) => Number(line.trim())).filter((pid) => pid > 0 && pid !== process.pid)
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

/** Stops whatever runs from this install: the service through its own CLI, then the windows. Never anything else. */
export async function stopLocalstaging({ install, env, timeoutMs = 20000 }) {
  const binary = join(install, 'current', BINARY)
  if (existsSync(binary)) spawnSync(binary, ['--cli', 'service', 'stop'], { env, stdio: 'ignore', timeout: 30000 })
  for (const pid of pidsUnder(install)) { try { process.kill(pid, 'SIGTERM') } catch { /* gone */ } }
  const until = Date.now() + timeoutMs
  while (pidsUnder(install).length && Date.now() < until) await sleep(250)
  for (const pid of pidsUnder(install)) { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } }
}

export function isRunning(install) {
  return pidsUnder(install).length > 0
}

/** Starts `current`, detached, and waits until its service reports the expected version. */
export async function startLocalstaging({ install, home, env, args = [], expectVersion, timeoutMs = 90000, log }) {
  const out = log ? (mkdirSync(dirname(log), { recursive: true }), (await import('node:fs')).openSync(log, 'a')) : 'ignore'
  const child = spawn(join(install, 'current', BINARY), args, { env, detached: true, stdio: ['ignore', out, out] })
  child.unref()
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const runtime = readRuntime(home)
    if (runtime && (!expectVersion || runtime.version === expectVersion) && isPidAlive(runtime.pid)) return { ok: true, runtime }
    if (child.exitCode !== null && child.exitCode !== 0) return { ok: false, reason: `the app exited with code ${child.exitCode}` }
    await sleep(500)
  }
  return { ok: false, reason: `its service did not report ${expectVersion ?? 'ready'} within ${Math.round(timeoutMs / 1000)} s` }
}

/**
 * Stops the version running from this install, points `current` at `id` and starts it. When it does not report
 * ready, goes back to `previous` and starts that again. Returns whether `id` is now running, and why not.
 */
export async function switchAndRestart({ install, id, previous, home, env, args = [], expectVersion, previousVersion, log, timeoutMs }) {
  await stopLocalstaging({ install, env })
  switchCurrent(install, id)
  const started = await startLocalstaging({ install, home, env, args, expectVersion, log, timeoutMs })
  if (started.ok) return { ok: true, runtime: started.runtime }
  await stopLocalstaging({ install, env })
  if (!previous) return { ok: false, reason: started.reason }
  switchCurrent(install, previous)
  const back = await startLocalstaging({ install, home, env, args, expectVersion: previousVersion, log, timeoutMs })
  return { ok: false, reason: started.reason, rolledBack: previous, previousRunning: back.ok }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid)) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

/** How long ago a path changed, for status. */
export function ageOf(path) {
  try { return Date.now() - statSync(path).mtimeMs } catch { return undefined }
}
