/**
 * Process-level checks for checkout-owned dependency setup against real disposable checkouts.
 * Uses local `file:` stubs so real `npm ci --offline` and `postinstall` run without mocks or network.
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
const lockDbOf = (dir: string) => join(dir, '.mousse-dev', 'deps.lock.sqlite')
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

  const optHost = join(dir, 'vendor', 'opt-host')
  mkdirSync(optHost, { recursive: true })
  writeFileSync(join(optHost, 'package.json'), JSON.stringify({
    name: 'opt-host', version: '1.0.0', os: [process.platform], cpu: [process.arch]
  }))
  const optOther = join(dir, 'vendor', 'opt-other')
  mkdirSync(optOther, { recursive: true })
  writeFileSync(join(optOther, 'package.json'), JSON.stringify({
    name: 'opt-other', version: '1.0.0', os: ['aix'], cpu: ['ppc64']
  }))

  const pkg = {
    name: 'deps-fixture',
    version: '1.0.0',
    type: 'module',
    scripts: { postinstall: opts.postinstall ?? 'node scripts/ensure-deps.mjs --postinstall' },
    devDependencies: { electron: 'file:./vendor/electron' },
    optionalDependencies: { 'opt-host': 'file:./vendor/opt-host', 'opt-other': 'file:./vendor/opt-other' },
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
    expect(existsSync(lockDbOf(dir))).toBe(true)

    // Packaging sets the app's version, in package.json and package-lock.json: node_modules must stay.
    const sentinel = join(dir, 'node_modules', '.sentinel')
    writeFileSync(sentinel, 'kept')
    const lockBefore = readFileSync(join(dir, 'package-lock.json'), 'utf8')
    expect(runNpm(dir, ['version', '2.0.0-nightly.1', '--no-git-tag-version']).status).toBe(0)
    expect(readFileSync(join(dir, 'package-lock.json'), 'utf8')).not.toBe(lockBefore)
    expect(runNode(dir, ['scripts/ensure-deps.mjs']).status).toBe(0)
    expect(existsSync(sentinel)).toBe(true)

    // So must another change that installs nothing.
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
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

    // So must a new script that `npm ci` runs.
    pkg.scripts.prepare = `node -e "require('fs').writeFileSync('prepared', '')"`
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`)
    expect(runNode(dir, ['scripts/ensure-deps.mjs']).status).toBe(0)
    expect(existsSync(join(dir, 'prepared'))).toBe(true)
  }, 30_000)

  it('stamps full npm ci and refuses receipts for --ignore-scripts, --omit=peer --omit=optional, and --no-optional', () => {
    const dir = makeFixture()
    expect(runNpm(dir, ['ci', '--offline']).status).toBe(0)
    expect(existsSync(receiptOf(dir))).toBe(true)

    // A later partial npm ci replaces node_modules and wipes the receipt inside it.
    expect(runNpm(dir, ['ci', '--ignore-scripts', '--offline']).status).toBe(0)
    expect(existsSync(receiptOf(dir))).toBe(false)

    // npm 11 joins repeated --omit values with double newlines; neither --omit nor --no-optional may stamp.
    expect(runNpm(dir, ['ci', '--omit=peer', '--omit=optional', '--offline']).status).toBe(0)
    expect(existsSync(receiptOf(dir))).toBe(false)
    expect(runNpm(dir, ['ci', '--no-optional', '--offline']).status).toBe(0)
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

    // Managed setup refuses partial env flags (including npm 11 newline-joined omit) without stamping.
    expect(runNode(dir, ['scripts/ensure-deps.mjs'], { npm_config_ignore_scripts: 'true' }).status).not.toBe(0)
    expect(runNode(dir, ['scripts/ensure-deps.mjs'], { npm_config_omit: 'peer\n\noptional' }).status).not.toBe(0)
    expect(runNode(dir, ['scripts/ensure-deps.mjs'], { npm_config_optional: 'false' }).status).not.toBe(0)
    expect(existsSync(receiptOf(dir))).toBe(false)

    // .npmrc ignore-scripts=true prevents postinstall marker so no receipt is stamped.
    writeFileSync(join(dir, '.npmrc'), 'ignore-scripts=true\n')
    const rc = runNode(dir, ['scripts/ensure-deps.mjs'])
    expect(rc.status).not.toBe(0)
    expect(rc.stderr).toMatch(/postinstall did not run/i)
    expect(existsSync(receiptOf(dir))).toBe(false)
  }, 30_000)

  it('serializes concurrent installs through SQLite after an interrupted owner is killed', async () => {
    const started = 'started.flag'
    const oncePostinstall = `node -e "const fs=require('fs');if(!fs.existsSync('${started}')){fs.writeFileSync('${started}','1');setTimeout(()=>{},60000);}" && node scripts/ensure-deps.mjs --postinstall`
    const dir = makeFixture({ postinstall: oncePostinstall })

    const holder = spawn(process.execPath, ['scripts/ensure-deps.mjs'], { cwd: dir, stdio: 'ignore' })
    const deadline = Date.now() + 10_000
    while (!existsSync(join(dir, started)) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25))
    }
    expect(existsSync(join(dir, started))).toBe(true)

    // Start two waiters while holder owns BEGIN EXCLUSIVE, then SIGKILL the holder.
    const waitExit = (child: ReturnType<typeof spawn>) =>
      new Promise<number | null>((ok) => child.on('exit', ok))
    const w1 = spawn(process.execPath, ['scripts/ensure-deps.mjs'], { cwd: dir, stdio: 'ignore' })
    const w2 = spawn(process.execPath, ['scripts/ensure-deps.mjs'], { cwd: dir, stdio: 'ignore' })
    await new Promise((r) => setTimeout(r, 100))
    const holderDone = waitExit(holder)
    holder.kill('SIGKILL')
    await holderDone

    expect(await Promise.all([waitExit(w1), waitExit(w2)])).toEqual([0, 0])
    expect(existsSync(receiptOf(dir))).toBe(true)
    expect(existsSync(lockDbOf(dir))).toBe(true)

    // Failing postinstall leaves no receipt.
    const broken = makeFixture({ postinstall: 'node -e "process.exit(1)"' })
    expect(runNode(broken, ['scripts/ensure-deps.mjs']).status).not.toBe(0)
    expect(existsSync(receiptOf(broken))).toBe(false)
  }, 30_000)

  it('rejects live and dangling node_modules links before imports or release cleanup', () => {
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

    // dist scripts that clean release/ must guard node_modules before clean:build-output.
    const repoPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
    for (const name of ['dist', 'dist:win:cli:prep', 'dist:linux:package', 'dist:mac:prep']) {
      expect(repoPkg.scripts[name], name).toMatch(/^node scripts\/ensure-deps\.mjs && npm run clean:build-output/)
    }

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
})
