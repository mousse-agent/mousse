/**
 * Process-level checks for checkout-owned dependency setup against real disposable checkouts.
 * Uses a local `file:./vendor/electron` stub so real `npm ci --offline` and `postinstall`
 * run end to end without mocks, DI, or network access.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const repoRoot = resolve(import.meta.dirname, '..')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const dirs: string[] = []
const receiptOf = (dir: string) => join(dir, 'node_modules', '.mousse-deps-receipt.json')
const lockOf = (dir: string) => join(dir, '.mousse-dev', 'deps.lock')
const linkDir = (target: string, path: string) =>
  symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir')

function makeFixture(opts: { postinstall?: string; extraPkg?: Record<string, unknown> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-deps-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'scripts'), { recursive: true })
  for (const name of [
    'ensure-deps.mjs', 'ensure-electron.mjs', 'ensure-native-executables.mjs',
    'ensure-node-pty.mjs', 'dev.mjs', 'dev-mms.mjs', 'start.mjs',
    'prepare-package.mjs', 'rebuild-native.mjs', 'verify.mjs', 'work-lib.mjs',
    'net-engine-package-smoke.mjs', 'check-packaged-net-helper.mjs',
    'net-helper-build.mjs', 'glibc-floor.mjs'
  ]) {
    writeFileSync(join(dir, 'scripts', name), readFileSync(join(repoRoot, 'scripts', name)))
  }
  const vendor = join(dir, 'vendor', 'electron')
  mkdirSync(join(vendor, 'dist'), { recursive: true })
  writeFileSync(join(vendor, 'package.json'), JSON.stringify({ name: 'electron', version: '44.0.0' }))
  writeFileSync(join(vendor, 'path.txt'), 'electron-bin\n')
  writeFileSync(join(vendor, 'dist', 'electron-bin'), 'stub')
  writeFileSync(join(vendor, 'install.js'), '')

  const pkg = {
    name: 'deps-fixture',
    version: '1.0.0',
    type: 'module',
    scripts: { postinstall: opts.postinstall ?? 'node scripts/ensure-deps.mjs --postinstall' },
    devDependencies: { electron: 'file:./vendor/electron' },
    ...opts.extraPkg
  }
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
  const lock = spawnSync(npm, ['install', '--package-lock-only', '--ignore-scripts', '--offline'], {
    cwd: dir, encoding: 'utf8', shell: process.platform === 'win32'
  })
  expect(lock.status, lock.stderr).toBe(0)
  return dir
}

function runNode(dir: string, args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, args, {
    cwd: dir, encoding: 'utf8', env: { ...process.env, ...env }
  })
}

function runNpm(dir: string, args: string[]) {
  return spawnSync(npm, args, { cwd: dir, encoding: 'utf8', shell: process.platform === 'win32' })
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

describe('owned dependency setup', () => {
  it('installs lazily, writes receipt inside node_modules, reuses on version edits, and reinstalls on dep edits', () => {
    const dir = makeFixture()
    expect(runNode(dir, ['scripts/ensure-deps.mjs']).status).toBe(0)
    expect(existsSync(receiptOf(dir))).toBe(true)
    expect(existsSync(lockOf(dir))).toBe(false)

    // Non-dep manifest change (e.g. npm version) must reuse node_modules.
    const sentinel = join(dir, 'node_modules', '.sentinel')
    writeFileSync(sentinel, 'kept')
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    pkg.version = '2.0.0-nightly.1'
    pkg.scripts.dev = 'node other.mjs'
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
    expect(runNode(dir, ['scripts/ensure-deps.mjs']).status).toBe(0)
    expect(existsSync(sentinel)).toBe(true)

    // Dep-relevant manifest change must run npm ci and replace node_modules.
    pkg.allowScripts = { electron: true }
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
    expect(runNode(dir, ['scripts/ensure-deps.mjs']).status).toBe(0)
    expect(existsSync(sentinel)).toBe(false)
    expect(existsSync(receiptOf(dir))).toBe(true)
  }, 30_000)

  it('stamps full npm ci and drops receipt on npm ci --ignore-scripts or partial installs', () => {
    const dir = makeFixture()
    expect(runNpm(dir, ['ci', '--offline']).status).toBe(0)
    expect(existsSync(receiptOf(dir))).toBe(true)

    // A later partial npm ci replaces node_modules and wipes the receipt inside it.
    expect(runNpm(dir, ['ci', '--ignore-scripts', '--offline']).status).toBe(0)
    expect(existsSync(receiptOf(dir))).toBe(false)

    // verify.mjs stays read-only and rejects the partial install.
    execFileSync('git', ['init', '-q'], { cwd: dir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
    execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: dir })
    writeFileSync(join(dir, 'a.test.ts'), 'export {}\n')
    execFileSync('git', ['add', '.'], { cwd: dir })
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir })
    const verify = runNode(dir, ['scripts/verify.mjs', 'a.test.ts'])
    expect(verify.status).toBe(1)
    expect(verify.stderr).toMatch(/receipt is missing or stale/i)
    expect(existsSync(receiptOf(dir))).toBe(false)

    // Managed setup refuses partial env flags without stamping.
    expect(runNode(dir, ['scripts/ensure-deps.mjs'], { npm_config_ignore_scripts: 'true' }).status).not.toBe(0)
    expect(runNode(dir, ['scripts/ensure-deps.mjs'], { npm_config_omit: 'dev' }).status).not.toBe(0)
    expect(existsSync(receiptOf(dir))).toBe(false)

    // .npmrc ignore-scripts=true prevents postinstall marker so no receipt is stamped.
    writeFileSync(join(dir, '.npmrc'), 'ignore-scripts=true\n')
    const rc = runNode(dir, ['scripts/ensure-deps.mjs'])
    expect(rc.status).not.toBe(0)
    expect(rc.stderr).toMatch(/postinstall did not run/i)
    expect(existsSync(receiptOf(dir))).toBe(false)
  }, 30_000)

  it('handles concurrent setup, dead-PID lock recovery, and interrupted postinstall', async () => {
    const dir = makeFixture()
    const runOne = () => new Promise<number | null>((ok) => {
      spawn(process.execPath, ['scripts/ensure-deps.mjs'], { cwd: dir, stdio: 'ignore' }).on('exit', ok)
    })
    const codes = await Promise.all([runOne(), runOne()])
    expect(codes).toEqual([0, 0])
    expect(existsSync(receiptOf(dir))).toBe(true)
    expect(existsSync(lockOf(dir))).toBe(false)

    // Dead PID lock is recovered automatically when setup runs.
    rmSync(receiptOf(dir))
    mkdirSync(join(dir, '.mousse-dev'), { recursive: true })
    writeFileSync(lockOf(dir), JSON.stringify({ pid: 999999, token: 'dead' }))
    expect(runNode(dir, ['scripts/ensure-deps.mjs']).status).toBe(0)
    expect(existsSync(lockOf(dir))).toBe(false)
    expect(existsSync(receiptOf(dir))).toBe(true)

    // Failing postinstall leaves no receipt and releases the lock.
    const broken = makeFixture({ postinstall: 'node -e "process.exit(1)"' })
    expect(runNode(broken, ['scripts/ensure-deps.mjs']).status).not.toBe(0)
    expect(existsSync(receiptOf(broken))).toBe(false)
    expect(existsSync(lockOf(broken))).toBe(false)
  }, 30_000)

  it('rejects live and dangling node_modules links across bootstrapped entry scripts before imports', () => {
    const outside = mkdtempSync(join(tmpdir(), 'mousse-outside-'))
    dirs.push(outside)
    writeFileSync(join(outside, 'keep.txt'), 'safe')

    const dir = makeFixture()
    const missing = join(dir, 'does-not-exist')
    linkDir(missing, join(dir, 'node_modules'))
    const target = `${process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch}`
    for (const args of [
      ['scripts/dev.mjs'],
      ['scripts/dev-mms.mjs'],
      ['scripts/start.mjs'],
      ['scripts/prepare-package.mjs'],
      ['scripts/rebuild-native.mjs'],
      ['scripts/net-engine-package-smoke.mjs', '--helper', join(dir, 'h'), '--target', target, '--out', join(dir, 'out')]
    ]) {
      const res = runNode(dir, args)
      expect(res.status, args.join(' ')).not.toBe(0)
      expect(`${res.stdout}\n${res.stderr}`, args.join(' ')).toMatch(/not a real directory|symlink|junction/i)
      expect(`${res.stdout}\n${res.stderr}`, args.join(' ')).not.toMatch(/ERR_MODULE_NOT_FOUND/)
    }
    expect(lstatSync(join(dir, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(existsSync(missing)).toBe(false)
    expect(existsSync(join(dir, 'out'))).toBe(false)

    // Live link target contents are untouched.
    rmSync(join(dir, 'node_modules'))
    linkDir(outside, join(dir, 'node_modules'))
    expect(runNode(dir, ['scripts/ensure-deps.mjs']).status).not.toBe(0)
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('safe')
  }, 15_000)

  it('guards node_modules/.vite against links and does not sweep global temp directories', () => {
    const dir = makeFixture()
    expect(runNode(dir, ['scripts/ensure-deps.mjs']).status).toBe(0)
    const outside = mkdtempSync(join(tmpdir(), 'mousse-vite-'))
    const evalDir = join(tmpdir(), `mousse-browser-eval-keep-${Date.now()}`)
    mkdirSync(evalDir)
    const old = new Date(Date.now() - 48 * 60 * 60 * 1_000)
    utimesSync(evalDir, old, old)
    dirs.push(outside, evalDir)
    writeFileSync(join(outside, 'keep.txt'), 'safe')

    linkDir(outside, join(dir, 'node_modules', '.vite'))
    expect(runNode(dir, ['scripts/prepare-package.mjs']).status).not.toBe(0)
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('safe')

    rmSync(join(dir, 'node_modules', '.vite'))
    mkdirSync(join(dir, 'node_modules', '.vite'))
    expect(runNode(dir, ['scripts/prepare-package.mjs']).status).toBe(0)
    expect(existsSync(join(dir, 'node_modules', '.vite'))).toBe(false)
    expect(existsSync(evalDir)).toBe(true)
  }, 30_000)

  it('orders npm version before npm ci in every packaging workflow job', () => {
    const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'package.yml'), 'utf8')
    const versions = [...workflow.matchAll(/^\s*- run: npm version .*/gm)]
    const installs = [...workflow.matchAll(/^\s*- run: npm ci$/gm)]
    expect(versions).toHaveLength(3)
    expect(installs).toHaveLength(3)
    for (let i = 0; i < 3; i++) expect(versions[i].index!).toBeLessThan(installs[i].index!)
  })
})
