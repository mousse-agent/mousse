/**
 * Dependency-free bootstrap for checkout-owned node_modules.
 * Receipt lives inside node_modules so `npm ci` (including --ignore-scripts) clears it.
 * Only the SQLite lock database (.mousse-dev/deps.lock.sqlite) lives outside node_modules.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { ensureElectron, installedElectronBinary } from './ensure-electron.mjs'
import { ensureNodePtyHelperExecutable } from './ensure-native-executables.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RECEIPT_VERSION = 1
const ACTIVE_ENV = 'MOUSSE_ENSURE_DEPS_ACTIVE'
const LOCK_TIMEOUT_MS = 15 * 60_000
const MANIFEST_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'overrides', 'bundledDependencies', 'bundleDependencies', 'engines', 'allowScripts']
const receiptPath = (dir) => join(dir, 'node_modules', '.mousse-deps-receipt.json')
const markerPath = (dir) => join(dir, 'node_modules', '.mousse-deps-postinstall')
const lockDbPath = (dir) => join(dir, '.mousse-dev', 'deps.lock.sqlite')
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const lstatOrNull = (p) => { try { return lstatSync(p) } catch (e) { if (e?.code === 'ENOENT') return null; throw e } }
const stable = (v) => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, stable(v[k])])) : v

function assertOwnedNodeModules(dir) {
  const nm = join(dir, 'node_modules')
  const st = lstatOrNull(nm)
  if (!st) return false
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${nm} is not a real directory (symlink, junction, or file); remove it and run npm ci in this checkout.`)
  return true
}

function isRegularFile(p) {
  const st = lstatOrNull(p)
  if (st?.isSymbolicLink()) throw new Error(`${p} is a symbolic link; refusing to use it.`)
  return Boolean(st?.isFile())
}

function isPartialEnv(env = process.env) {
  if (env.npm_config_ignore_scripts === 'true' || env.npm_config_dry_run === 'true' || env.npm_config_production === 'true') return true
  if (env.npm_config_optional === 'false' || env.npm_config_only === 'prod' || env.npm_config_only === 'production') return true
  // npm 11 joins repeated --omit flags with double newlines.
  const omit = String(env.npm_config_omit ?? '').split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
  return omit.includes('dev') || omit.includes('optional')
}

function matchesPlatform(list, value) {
  if (!Array.isArray(list) || !list.length) return true
  const allow = list.filter((s) => !s.startsWith('!'))
  const deny = list.filter((s) => s.startsWith('!')).map((s) => s.slice(1))
  return !deny.includes(value) && (!allow.length || allow.includes(value))
}

function readInputs(dir) {
  const pkgFile = join(dir, 'package.json')
  const lockFile = join(dir, 'package-lock.json')
  if (!existsSync(pkgFile) || !existsSync(lockFile)) throw new Error(`package.json and package-lock.json are required in ${dir}.`)
  return { pkg: JSON.parse(readFileSync(pkgFile, 'utf8')), lock: JSON.parse(readFileSync(lockFile, 'utf8')) }
}

/** The lockfile without the app's own version, which changes nothing that is installed. */
function lockHash(lock) {
  const root = lock.packages?.['']
  return sha256(JSON.stringify({ ...lock, version: undefined, ...(root && { packages: { ...lock.packages, '': { ...root, version: undefined } } }) }))
}

function depsKey({ pkg, lock }) {
  const manifest = {}
  for (const k of MANIFEST_FIELDS) if (pkg[k] !== undefined) manifest[k] = pkg[k]
  const scripts = {}
  for (const k of ['preinstall', 'install', 'postinstall', 'prepare']) if (pkg.scripts?.[k] !== undefined) scripts[k] = pkg.scripts[k]
  if (Object.keys(scripts).length) manifest.scripts = scripts
  return sha256(JSON.stringify({ v: RECEIPT_VERSION, lock: lockHash(lock), manifest: sha256(JSON.stringify(stable(manifest))), platform: process.platform, arch: process.arch, nodeAbi: String(process.versions.modules) }))
}

function missingOptionalWitness(dir, { pkg, lock }) {
  const packages = lock.packages ?? {}
  const required = new Set(Object.keys(pkg.optionalDependencies ?? {}).map((name) => `node_modules/${name}`))
  for (const [k, v] of Object.entries(packages)) {
    if (v?.optional && /^node_modules\/@esbuild\/[^/]+$/.test(k) && Array.isArray(v.os) && Array.isArray(v.cpu)) required.add(k)
  }
  for (const k of required) {
    const raw = packages[k]
    if (!raw) continue
    const v = raw.link && raw.resolved ? packages[raw.resolved] ?? raw : raw
    if (!matchesPlatform(v.os, process.platform) || !matchesPlatform(v.cpu, process.arch)) continue
    if (!existsSync(join(dir, k, 'package.json'))) return k
  }
  return null
}

function writeReceipt(dir, key) {
  const target = receiptPath(dir)
  if (lstatOrNull(target)?.isSymbolicLink()) throw new Error(`${target} is a symbolic link; refusing to write it.`)
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, `${JSON.stringify({ version: RECEIPT_VERSION, key, nodeVersion: process.version })}\n`)
    renameSync(tmp, target)
  } catch (err) { rmSync(tmp, { force: true }); throw err }
}

export function checkDeps(dir = root) {
  let exists, inputs, key
  try { exists = assertOwnedNodeModules(dir); inputs = readInputs(dir); key = depsKey(inputs) } catch (err) { return { ok: false, fatal: true, reason: err.message } }
  if (!exists) return { ok: false, reason: 'node_modules is missing in this checkout.' }
  try {
    if (!isRegularFile(join(dir, 'node_modules', '.package-lock.json'))) return { ok: false, reason: 'node_modules/.package-lock.json is missing.' }
    const target = receiptPath(dir)
    const parsed = isRegularFile(target) ? JSON.parse(readFileSync(target, 'utf8')) : null
    if (parsed?.version !== RECEIPT_VERSION || parsed.key !== key) return { ok: false, reason: 'Dependency receipt is missing or stale for this lockfile, manifest, platform, arch, or Node ABI.' }
  } catch (err) {
    return err instanceof SyntaxError ? { ok: false, reason: 'Dependency receipt is unreadable.' } : { ok: false, fatal: true, reason: err.message }
  }
  const missingOpt = missingOptionalWitness(dir, inputs)
  if (missingOpt) return { ok: false, reason: `Required optional dependency is missing: ${missingOpt}.` }
  if (!installedElectronBinary()) return { ok: false, repairOnly: true, reason: 'Electron binary is missing.' }
  return { ok: true }
}

function withLock(dir, fn) {
  const stateDir = join(dir, '.mousse-dev')
  try { mkdirSync(stateDir) } catch (err) { if (err?.code !== 'EEXIST') throw err }
  const dirStat = lstatOrNull(stateDir)
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error(`${stateDir} is not a real directory.`)
  const file = lockDbPath(dir)
  for (const p of [file, `${file}-journal`, `${file}-wal`, `${file}-shm`]) {
    if (lstatOrNull(p)?.isSymbolicLink()) throw new Error(`${p} is a symbolic link; refusing to lock.`)
  }
  const db = new DatabaseSync(file, { timeout: LOCK_TIMEOUT_MS })
  let locked = false
  try {
    db.exec('BEGIN EXCLUSIVE')
    locked = true
    return fn()
  } finally {
    try { if (locked) db.exec('ROLLBACK') } catch { /* released on close */ }
    db.close()
  }
}

export function ensureDeps(dir = root) {
  const initial = checkDeps(dir)
  if (initial.ok) return
  if (initial.fatal) throw new Error(initial.reason)
  withLock(dir, () => {
    const current = checkDeps(dir)
    if (current.ok) return
    if (current.fatal) throw new Error(current.reason)
    if (current.repairOnly) { ensureElectron(); return }
    if (isPartialEnv()) throw new Error('Refusing managed dependency setup with ignore-scripts, omit, no-optional, production, or dry-run set; run full npm ci.')
    const keyBefore = depsKey(readInputs(dir))
    rmSync(receiptPath(dir), { force: true })
    console.log('[deps] installing checkout-owned dependencies…')
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const res = spawnSync(npm, ['ci', '--prefer-offline'], { cwd: dir, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, [ACTIVE_ENV]: '1' } })
    if (res.error) throw res.error
    if (res.status !== 0) throw new Error(`npm ci --prefer-offline failed (exit ${res.status ?? 'unknown'}).`)
    if (!assertOwnedNodeModules(dir) || !isRegularFile(join(dir, 'node_modules', '.package-lock.json'))) {
      throw new Error('npm ci finished without a complete checkout-owned node_modules.')
    }
    const marker = markerPath(dir)
    const ranPostinstall = isRegularFile(marker)
    rmSync(marker, { force: true })
    if (!ranPostinstall) throw new Error('postinstall did not run during npm ci (check ignore-scripts or omitted optional deps); no receipt written.')
    ensureElectron()
    ensureNodePtyHelperExecutable()
    const inputsAfter = readInputs(dir)
    const missingOpt = missingOptionalWitness(dir, inputsAfter)
    if (missingOpt) throw new Error(`Required optional dependency is missing after npm ci: ${missingOpt}; no receipt written.`)
    const keyAfter = depsKey(inputsAfter)
    if (keyAfter !== keyBefore) throw new Error('package.json or package-lock.json changed during dependency setup; no receipt written.')
    writeReceipt(dir, keyAfter)
  })
}

function runPostinstall(dir) {
  assertOwnedNodeModules(dir)
  ensureElectron()
  ensureNodePtyHelperExecutable()
  if (isPartialEnv() || process.env.npm_lifecycle_event !== 'postinstall') return
  if (process.env.npm_command && !['ci', 'install'].includes(process.env.npm_command)) return
  if (process.env.npm_command === 'install' && process.env.npm_config_save === 'false') return
  if (!isRegularFile(join(dir, 'node_modules', '.package-lock.json'))) return
  const inputs = readInputs(dir)
  if (missingOptionalWitness(dir, inputs)) return
  if (process.env[ACTIVE_ENV] === '1') { writeFileSync(markerPath(dir), `${process.pid}\n`); return }
  writeReceipt(dir, depsKey(inputs))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes('--postinstall')) runPostinstall(root)
    else ensureDeps(root)
  } catch (err) {
    console.error(`[deps] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
