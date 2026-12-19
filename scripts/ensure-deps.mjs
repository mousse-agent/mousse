/**
 * Dependency-free bootstrap for checkout-owned node_modules.
 *
 * - Rejects a linked/junctioned (even dangling) or non-directory node_modules before touching contents.
 * - Tracks an atomic receipt in .mousse-dev/deps/receipt.json keyed on package-lock.json,
 *   dependency-relevant package.json fields, platform, arch, and Node ABI.
 * - Lazily runs `npm ci --prefer-offline` under a checkout-local lock (.mousse-dev/deps/setup.lock).
 * - Repairs missing Electron binaries and Unix node-pty spawn-helper mode bits in place when the
 *   npm receipt itself is already valid.
 * - Keeps Windows node-pty ABI target rebuilds in a separate file (.mousse-dev/deps/node-pty-target.json)
 *   so switching between packaging and dev never invalidates or wipes node_modules.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureElectron, installedElectronBinary } from './ensure-electron.mjs'
import { ensureNodePtyHelperExecutable, unixNodePtyHelpersMissingExec } from './ensure-native-executables.mjs'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const DEPS_RECEIPT_VERSION = 1
export const DEPS_LOCK_ENV = 'MOUSSE_ENSURE_DEPS_ACTIVE'

const MANIFEST_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
  'peerDependenciesMeta',
  'overrides',
  'bundledDependencies',
  'bundleDependencies',
  'engines',
  'allowScripts'
]
const INSTALL_SCRIPT_FIELDS = ['preinstall', 'install', 'postinstall']

const DEFAULT_LOCK_TIMEOUT_MS = 15 * 60_000
const DEFAULT_LOCK_POLL_MS = 200
const DEFAULT_STALE_LOCK_GRACE_MS = 5_000

export function depsStateDir(projectRoot = defaultRoot) {
  return join(projectRoot, '.mousse-dev', 'deps')
}

export function depsReceiptPath(projectRoot = defaultRoot) {
  return join(depsStateDir(projectRoot), 'receipt.json')
}

export function depsLockPath(projectRoot = defaultRoot) {
  return join(depsStateDir(projectRoot), 'setup.lock')
}

export function nodePtyTargetPath(projectRoot = defaultRoot) {
  return join(depsStateDir(projectRoot), 'node-pty-target.json')
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stableValue(value[key])
    }
    return out
  }
  return value
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function writeFileAtomic(targetPath, contents) {
  ensureSafeDirectory(dirname(targetPath))
  const tempPath = `${targetPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  try {
    writeFileSync(tempPath, contents, 'utf8')
    renameSync(tempPath, targetPath)
  } catch (error) {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      /* best effort */
    }
    throw error
  }
}

function assertNotSymlinkPath(targetPath, label) {
  let stat
  try {
    stat = lstatSync(targetPath)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`${targetPath} is a symbolic link or junction (${label}); refusing to traverse or modify it.`)
  }
  return stat
}

function ensureSafeDirectory(dirPath) {
  const parts = []
  let current = resolve(dirPath)
  while (true) {
    const stat = assertNotSymlinkPath(current, 'state directory')
    if (stat) {
      if (!stat.isDirectory()) throw new Error(`${current} exists and is not a directory.`)
      break
    }
    parts.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    try {
      mkdirSync(parts[i])
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      const stat = assertNotSymlinkPath(parts[i], 'state directory')
      if (!stat || !stat.isDirectory()) throw new Error(`${parts[i]} exists and is not a directory.`)
    }
  }
}

export function assertNodeModulesNotLink(projectRoot = defaultRoot) {
  const nodeModulesPath = join(projectRoot, 'node_modules')
  const stat = assertNotSymlinkPath(nodeModulesPath, 'node_modules')
  if (!stat) return { exists: false, path: nodeModulesPath }
  if (!stat.isDirectory()) {
    throw new Error(
      `${nodeModulesPath} exists and is not a directory. Remove it and run npm ci in this checkout.`
    )
  }
  return { exists: true, path: nodeModulesPath }
}

export function computeDepsKey(
  projectRoot = defaultRoot,
  { platform = process.platform, arch = process.arch, nodeAbi = process.versions.modules } = {}
) {
  const packageJsonPath = join(projectRoot, 'package.json')
  const lockfilePath = join(projectRoot, 'package-lock.json')
  if (!existsSync(packageJsonPath)) {
    throw new Error(`package.json not found in ${projectRoot}`)
  }
  if (!existsSync(lockfilePath)) {
    throw new Error(`package-lock.json not found in ${projectRoot}; cannot verify or run npm ci.`)
  }
  const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  const lockfileBytes = readFileSync(lockfilePath)
  const lockfileSha256 = sha256(lockfileBytes)

  const manifestSubset = {}
  for (const field of MANIFEST_FIELDS) {
    if (pkg[field] !== undefined) manifestSubset[field] = pkg[field]
  }
  const installScripts = {}
  for (const name of INSTALL_SCRIPT_FIELDS) {
    if (pkg.scripts && pkg.scripts[name] !== undefined) installScripts[name] = pkg.scripts[name]
  }
  if (Object.keys(installScripts).length > 0) manifestSubset.scripts = installScripts
  const manifestSha256 = sha256(JSON.stringify(stableValue(manifestSubset)))

  const key = sha256(
    JSON.stringify({
      version: DEPS_RECEIPT_VERSION,
      lockfileSha256,
      manifestSha256,
      platform,
      arch,
      nodeAbi: String(nodeAbi)
    })
  )
  return { key, lockfileSha256, manifestSha256, platform, arch, nodeAbi: String(nodeAbi) }
}

export function readDepsReceipt(projectRoot = defaultRoot) {
  const path = depsReceiptPath(projectRoot)
  const stat = assertNotSymlinkPath(path, 'deps receipt')
  if (!stat || !stat.isFile()) return null
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== DEPS_RECEIPT_VERSION ||
      typeof parsed.key !== 'string'
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function writeDepsReceipt(projectRoot, keyInfo) {
  const receipt = {
    version: DEPS_RECEIPT_VERSION,
    key: keyInfo.key,
    lockfileSha256: keyInfo.lockfileSha256,
    manifestSha256: keyInfo.manifestSha256,
    platform: keyInfo.platform,
    arch: keyInfo.arch,
    nodeAbi: keyInfo.nodeAbi,
    nodeVersion: process.version,
    installedAt: new Date().toISOString()
  }
  writeFileAtomic(depsReceiptPath(projectRoot), `${JSON.stringify(receipt, null, 2)}\n`)
  return receipt
}

export function readNodePtyTarget(projectRoot = defaultRoot) {
  const path = nodePtyTargetPath(projectRoot)
  const stat = assertNotSymlinkPath(path, 'node-pty target receipt')
  if (!stat || !stat.isFile()) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

export function recordNodePtyTarget(projectRoot, info) {
  const record = {
    ...info,
    updatedAt: new Date().toISOString()
  }
  writeFileAtomic(nodePtyTargetPath(projectRoot), `${JSON.stringify(record, null, 2)}\n`)
  return record
}

/**
 * Read-only dependency check used by verify.mjs and pre-flight guards.
 * Never mutates node_modules or installs anything.
 */
export function checkDeps(projectRoot = defaultRoot, options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const nodeAbi = options.nodeAbi ?? process.versions.modules
  const electronReady = options.electronReady ?? (() => Boolean(installedElectronBinary(projectRoot)))
  const helpersReady =
    options.helpersReady ?? (() => platform === 'win32' || unixNodePtyHelpersMissingExec(projectRoot).length === 0)

  let nodeModules
  try {
    nodeModules = assertNodeModulesNotLink(projectRoot)
  } catch (error) {
    return { ok: false, code: 'invalid_node_modules', reason: error instanceof Error ? error.message : String(error) }
  }

  let keyInfo
  try {
    keyInfo = computeDepsKey(projectRoot, { platform, arch, nodeAbi })
  } catch (error) {
    return { ok: false, code: 'invalid_manifest', reason: error instanceof Error ? error.message : String(error) }
  }

  if (!nodeModules.exists) {
    return { ok: false, code: 'missing_node_modules', reason: 'node_modules is missing in this checkout.', keyInfo }
  }

  const npmLockPath = join(nodeModules.path, '.package-lock.json')
  let npmLockStat
  try {
    npmLockStat = assertNotSymlinkPath(npmLockPath, 'npm hidden lockfile')
  } catch (error) {
    return { ok: false, code: 'invalid_node_modules', reason: error instanceof Error ? error.message : String(error), keyInfo }
  }
  if (!npmLockStat || !npmLockStat.isFile()) {
    return {
      ok: false,
      code: 'incomplete_install',
      reason: 'node_modules/.package-lock.json is missing; the install is incomplete or unmanaged.',
      keyInfo
    }
  }

  let receipt
  try {
    receipt = readDepsReceipt(projectRoot)
  } catch (error) {
    return { ok: false, code: 'invalid_receipt', reason: error instanceof Error ? error.message : String(error), keyInfo }
  }
  if (!receipt) {
    return {
      ok: false,
      code: 'missing_receipt',
      reason: 'Dependency receipt (.mousse-dev/deps/receipt.json) is missing or invalid.',
      keyInfo
    }
  }
  if (receipt.key !== keyInfo.key) {
    return {
      ok: false,
      code: 'stale_receipt',
      reason: 'Dependency receipt does not match the current lockfile, manifest, platform, arch, or Node ABI.',
      keyInfo,
      receipt
    }
  }
  if (!electronReady()) {
    return {
      ok: false,
      code: 'missing_electron',
      reason: 'Electron binary is missing under node_modules/electron/dist.',
      keyInfo,
      receipt
    }
  }
  if (!helpersReady()) {
    return {
      ok: false,
      code: 'missing_helper_exec',
      reason: 'Unix node-pty spawn-helper is missing executable permissions.',
      keyInfo,
      receipt
    }
  }
  return { ok: true, code: 'ok', keyInfo, receipt }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms))
}

function acquireLock(projectRoot, options = {}) {
  const lockPath = depsLockPath(projectRoot)
  const timeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
  const pollMs = options.lockPollMs ?? DEFAULT_LOCK_POLL_MS
  const staleGraceMs = options.staleLockGraceMs ?? DEFAULT_STALE_LOCK_GRACE_MS
  const onLog = options.onLog ?? console.log
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`
  const deadline = Date.now() + timeoutMs
  let loggedWait = false

  ensureSafeDirectory(dirname(lockPath))

  while (true) {
    assertNotSymlinkPath(lockPath, 'deps lock')
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeFileSync(fd, `${JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() })}\n`, 'utf8')
      } finally {
        closeSync(fd)
      }
      return {
        lockPath,
        token,
        release() {
          try {
            const current = JSON.parse(readFileSync(lockPath, 'utf8'))
            if (current && current.token === token) unlinkSync(lockPath)
          } catch {
            /* already removed or replaced */
          }
        }
      }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
    }

    let owner = null
    let lockAgeMs = 0
    try {
      const st = statSync(lockPath)
      lockAgeMs = Date.now() - st.mtimeMs
      owner = JSON.parse(readFileSync(lockPath, 'utf8'))
    } catch (error) {
      if (error && error.code === 'ENOENT') continue
      // Corrupt or mid-creation lock: wait for grace period before treating it as stale.
    }

    const deadOwner = owner && Number.isInteger(owner.pid) && !isPidAlive(owner.pid)
    const stalePartial = !owner && lockAgeMs > staleGraceMs
    if (deadOwner || stalePartial) {
      try {
        // Re-check before removing so we do not unlink a brand-new lock another process just took.
        if (deadOwner && owner.token) {
          const latest = JSON.parse(readFileSync(lockPath, 'utf8'))
          if (latest?.token !== owner.token) continue
        }
        unlinkSync(lockPath)
      } catch (error) {
        if (!error || error.code !== 'ENOENT') continue
      }
      continue
    }

    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for dependency setup lock at ${lockPath}` +
          (owner?.pid ? ` (held by pid ${owner.pid}).` : '.')
      )
    }
    if (!loggedWait) {
      onLog(`[deps] waiting for dependency setup in this checkout${owner?.pid ? ` (pid ${owner.pid})` : ''}…`)
      loggedWait = true
    }
    sleepSync(pollMs)
  }
}

function defaultRunNpmCi(projectRoot) {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const result = spawnSync(npm, ['ci', '--prefer-offline'], {
    cwd: projectRoot,
    stdio: 'inherit',
    // Windows cannot launch a .cmd file directly through CreateProcess.
    shell: process.platform === 'win32',
    env: { ...process.env, [DEPS_LOCK_ENV]: '1' }
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`npm ci --prefer-offline failed (exit ${result.status ?? 'unknown'}).`)
  }
}

function isOmittedInstall(env = process.env) {
  if (env.npm_config_dry_run === 'true') return true
  if (env.npm_config_production === 'true') return true
  if (env.npm_config_only === 'prod' || env.npm_config_only === 'production') return true
  const omit = String(env.npm_config_omit ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean)
  return omit.includes('dev') || omit.includes('optional')
}

export function ensureDeps(projectRoot = defaultRoot, options = {}) {
  const root = resolve(projectRoot)
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const nodeAbi = options.nodeAbi ?? process.versions.modules
  const runNpmCi = options.runNpmCi ?? defaultRunNpmCi
  const repairElectron = options.repairElectron ?? ensureElectron
  const repairNativeHelpers = options.repairNativeHelpers ?? ensureNodePtyHelperExecutable
  const electronReady = options.electronReady ?? (() => Boolean(installedElectronBinary(root)))
  const helpersReady =
    options.helpersReady ?? (() => platform === 'win32' || unixNodePtyHelpersMissingExec(root).length === 0)
  const onLog = options.onLog ?? console.log

  // Always reject linked/junctioned node_modules (even dangling) before doing anything else.
  assertNodeModulesNotLink(root)

  const initial = checkDeps(root, { platform, arch, nodeAbi, electronReady, helpersReady })
  if (initial.ok) return { installed: false, repaired: false, waited: false, key: initial.keyInfo.key }
  if (initial.code === 'invalid_node_modules' || initial.code === 'invalid_manifest') {
    throw new Error(initial.reason)
  }

  let waited = false
  const lock = acquireLock(root, { ...options, onLog: (msg) => { waited = true; onLog(msg) } })
  try {
    assertNodeModulesNotLink(root)
    const afterLock = checkDeps(root, { platform, arch, nodeAbi, electronReady, helpersReady })
    if (afterLock.ok) {
      return { installed: false, repaired: false, waited, key: afterLock.keyInfo.key }
    }
    if (afterLock.code === 'invalid_node_modules' || afterLock.code === 'invalid_manifest') {
      throw new Error(afterLock.reason)
    }

    // If the npm receipt itself is valid and only Electron or Unix helper bits are missing,
    // repair in place without wiping node_modules.
    if (afterLock.code === 'missing_electron' || afterLock.code === 'missing_helper_exec') {
      if (!electronReady()) repairElectron(root)
      if (platform !== 'win32' && !helpersReady()) repairNativeHelpers(root)
      const verified = checkDeps(root, { platform, arch, nodeAbi, electronReady, helpersReady })
      if (!verified.ok) throw new Error(verified.reason)
      return { installed: false, repaired: true, waited, key: verified.keyInfo.key }
    }

    const keyBefore = computeDepsKey(root, { platform, arch, nodeAbi })
    onLog(`[deps] installing checkout-owned dependencies (${afterLock.code})…`)

    // Remove any previous receipt before mutating node_modules so an interrupted install
    // never leaves behind a valid-looking receipt.
    const receiptFile = depsReceiptPath(root)
    assertNotSymlinkPath(receiptFile, 'deps receipt')
    rmSync(receiptFile, { force: true })

    runNpmCi(root)

    // Re-verify ownership and key stability before stamping the receipt.
    const nodeModulesAfter = assertNodeModulesNotLink(root)
    if (!nodeModulesAfter.exists) {
      throw new Error('npm ci finished, but node_modules is missing.')
    }
    const npmLockPath = join(nodeModulesAfter.path, '.package-lock.json')
    const npmLockStat = assertNotSymlinkPath(npmLockPath, 'npm hidden lockfile')
    if (!npmLockStat || !npmLockStat.isFile()) {
      throw new Error('npm ci finished, but node_modules/.package-lock.json is missing.')
    }
    const keyAfter = computeDepsKey(root, { platform, arch, nodeAbi })
    if (keyAfter.key !== keyBefore.key) {
      throw new Error(
        'package.json or package-lock.json changed during dependency setup; no receipt was written. Re-run the command.'
      )
    }

    // Cover environments where npm config sets ignore-scripts=true.
    if (!electronReady()) repairElectron(root)
    if (platform !== 'win32' && !helpersReady()) repairNativeHelpers(root)

    writeDepsReceipt(root, keyAfter)
    return { installed: true, repaired: false, waited, key: keyAfter.key }
  } finally {
    lock.release()
  }
}

export function runPostinstall(projectRoot = defaultRoot, options = {}) {
  const root = resolve(projectRoot)
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const nodeAbi = options.nodeAbi ?? process.versions.modules
  const repairElectron = options.repairElectron ?? ensureElectron
  const repairNativeHelpers = options.repairNativeHelpers ?? ensureNodePtyHelperExecutable

  assertNodeModulesNotLink(root)
  repairElectron(root)
  if (platform !== 'win32') repairNativeHelpers(root)

  // Nested npm ci invoked by ensureDeps(): the parent holds the lock and writes the receipt
  // after verifying the key did not change during installation.
  if (env[DEPS_LOCK_ENV] === '1') return { wroteReceipt: false, reason: 'managed_by_ensure_deps' }

  if (env.npm_lifecycle_event !== 'postinstall') {
    return { wroteReceipt: false, reason: 'not_postinstall_lifecycle' }
  }
  if (isOmittedInstall(env)) {
    return { wroteReceipt: false, reason: 'omitted_install' }
  }
  if (env.npm_command && !['ci', 'install'].includes(env.npm_command)) {
    return { wroteReceipt: false, reason: 'unsupported_npm_command' }
  }
  if (env.npm_command === 'install' && env.npm_config_save === 'false') {
    return { wroteReceipt: false, reason: 'no_save_install' }
  }

  const npmLockPath = join(root, 'node_modules', '.package-lock.json')
  const npmLockStat = assertNotSymlinkPath(npmLockPath, 'npm hidden lockfile')
  if (!npmLockStat || !npmLockStat.isFile()) {
    return { wroteReceipt: false, reason: 'missing_npm_lockfile' }
  }

  const keyInfo = computeDepsKey(root, { platform, arch, nodeAbi })
  writeDepsReceipt(root, keyInfo)
  return { wroteReceipt: true, key: keyInfo.key }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const args = process.argv.slice(2)
  try {
    if (args.includes('--postinstall')) {
      runPostinstall(defaultRoot)
    } else if (args.includes('--check')) {
      const status = checkDeps(defaultRoot)
      if (!status.ok) {
        console.error(`[deps] ${status.reason}`)
        console.error('Run `npm ci` in this checkout (or run a supported dev/build command).')
        process.exit(1)
      }
    } else {
      ensureDeps(defaultRoot)
    }
  } catch (error) {
    console.error(`[deps] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
