/**
 * Claim: each checkout owns its own `node_modules` with a dependency-free bootstrap that
 * rejects linked targets before touching contents, lazily runs `npm ci --prefer-offline`
 * under a checkout-local lock, stamps an atomic receipt only after a stable successful setup,
 * keeps `verify.mjs` read-only, preserves partial `--ignore-scripts` installs without a receipt,
 * separates Windows `node-pty` target rebuilds from the npm receipt, and orders `npm version`
 * before `npm ci` in packaging workflows.
 *
 * Inputs covered:
 * - checkout state: fresh (missing node_modules), valid reuse, stale receipt, missing .package-lock.json
 * - node_modules kinds: real directory, symlink to dir with sentinel, dangling symlink, regular file
 * - manifest changes: non-dep fields (version, description, scripts.dev, build) vs dep fields & lockfile
 * - environment dims: platform, arch, nodeAbi
 * - actors/ordering: concurrent ensureDeps processes, dead-PID lock, interrupted install, mid-install manifest edit
 * - install modes: postinstall via npm ci, nested postinstall (MOUSSE_ENSURE_DEPS_ACTIVE=1), omitted/prod, --ignore-scripts
 * - repairs: missing Electron binary, Unix spawn-helper 0644 -> 0755, Windows node-pty target switch
 * - prepare-package: symlinked .vite refused, real .vite removed, tmpdir()/mousse-browser-eval-* left alone
 * - entry scripts: dev, dev-mms, start, prepare-package, rebuild-native, net-engine-package-smoke, verify
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  checkDeps,
  computeDepsKey,
  depsLockPath,
  ensureDeps,
  nodePtyTargetPath,
  readDepsReceipt,
  readNodePtyTarget,
  runPostinstall
} from '../scripts/ensure-deps.mjs'
import { clearViteCache, preparePackage } from '../scripts/prepare-package.mjs'
import { rebuildNative } from '../scripts/rebuild-native.mjs'

const repoRoot = resolve(import.meta.dirname, '..')
const tempDirs: string[] = []

function makeTemp(prefix = 'mousse-owned-deps-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeManifest(
  dir: string,
  pkg: Record<string, unknown> = {},
  lock: Record<string, unknown> = {}
) {
  const fullPkg = {
    name: 'disposable-fixture',
    version: '1.0.0',
    type: 'module',
    dependencies: {},
    ...pkg
  }
  const fullLock = {
    name: 'disposable-fixture',
    version: '1.0.0',
    lockfileVersion: 3,
    requires: true,
    packages: {
      '': {
        name: 'disposable-fixture',
        version: '1.0.0',
        dependencies: (fullPkg.dependencies as Record<string, string>) ?? {}
      }
    },
    ...lock
  }
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(fullPkg, null, 2)}\n`)
  writeFileSync(join(dir, 'package-lock.json'), `${JSON.stringify(fullLock, null, 2)}\n`)
}

function simulateInstalledNodeModules(dir: string, { electron = true, helperMode = 0o755 } = {}) {
  const nm = join(dir, 'node_modules')
  mkdirSync(nm, { recursive: true })
  writeFileSync(join(nm, '.package-lock.json'), '{"lockfileVersion":3}\n')
  if (electron) {
    const electronDir = join(nm, 'electron')
    mkdirSync(join(electronDir, 'dist'), { recursive: true })
    writeFileSync(join(electronDir, 'package.json'), '{"name":"electron","version":"44.0.0"}\n')
    writeFileSync(join(electronDir, 'path.txt'), 'electron-bin\n')
    writeFileSync(join(electronDir, 'dist', 'electron-bin'), 'stub')
    writeFileSync(join(electronDir, 'install.js'), '')
  }
  if (process.platform !== 'win32') {
    const helperDir = join(nm, 'node-pty', 'prebuilds', 'linux-x64')
    mkdirSync(helperDir, { recursive: true })
    const helper = join(helperDir, 'spawn-helper')
    writeFileSync(helper, '#!/bin/sh\n')
    chmodSync(helper, helperMode)
  }
}

function seedValidInstall(dir: string, options: Parameters<typeof simulateInstalledNodeModules>[1] = {}) {
  ensureDeps(dir, {
    onLog: () => {},
    runNpmCi: (root: string) => simulateInstalledNodeModules(root, options)
  })
}

function linkDir(target: string, linkPath: string) {
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

function copyBootstrapScripts(dest: string) {
  const scriptsDir = join(dest, 'scripts')
  mkdirSync(scriptsDir, { recursive: true })
  for (const name of [
    'ensure-deps.mjs',
    'ensure-electron.mjs',
    'ensure-native-executables.mjs',
    'ensure-node-pty.mjs',
    'dev.mjs',
    'dev-mms.mjs',
    'start.mjs',
    'prepare-package.mjs',
    'rebuild-native.mjs',
    'verify.mjs',
    'work-lib.mjs',
    'net-engine-package-smoke.mjs',
    'check-packaged-net-helper.mjs',
    'net-helper-build.mjs',
    'glibc-floor.mjs'
  ]) {
    writeFileSync(join(scriptsDir, name), readFileSync(join(repoRoot, 'scripts', name)))
  }
}

function initDisposableGitRepo(dir: string) {
  execFileSync('git', ['init', '-q'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.test'], { cwd: dir })
  writeFileSync(join(dir, 'tests-placeholder.test.ts'), 'export {}\n')
  execFileSync('git', ['add', '.'], { cwd: dir })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir })
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('owned dependency setup', () => {
  it('installs on fresh checkout, writes an atomic valid receipt, and reuses it without reinstalling', () => {
    const dir = makeTemp()
    writeManifest(dir)
    expect(checkDeps(dir).code).toBe('missing_node_modules')

    let installCalls = 0
    const first = ensureDeps(dir, {
      onLog: () => {},
      runNpmCi: (root: string) => {
        installCalls += 1
        simulateInstalledNodeModules(root)
      }
    })
    expect(first).toMatchObject({ installed: true, repaired: false, waited: false })
    expect(installCalls).toBe(1)
    expect(checkDeps(dir).ok).toBe(true)
    expect(readDepsReceipt(dir)?.key).toBe(first.key)
    expect(existsSync(depsLockPath(dir))).toBe(false)

    const second = ensureDeps(dir, {
      onLog: () => {},
      runNpmCi: () => {
        installCalls += 1
        throw new Error('should reuse valid receipt')
      }
    })
    expect(second).toMatchObject({ installed: false, repaired: false, key: first.key })
    expect(installCalls).toBe(1)
  })

  it('keys the receipt on lockfile, dependency manifest fields, platform, arch, and Node ABI only', () => {
    const dir = makeTemp()
    writeManifest(dir)
    const base = computeDepsKey(dir, { platform: 'linux', arch: 'x64', nodeAbi: '137' })

    // Non-dependency manifest edits (including npm version stamping) keep the key unchanged.
    writeManifest(dir, {
      version: '2.0.0-nightly.1',
      description: 'changed',
      scripts: { dev: 'node something-else.mjs' },
      build: { productName: 'Other' }
    })
    expect(computeDepsKey(dir, { platform: 'linux', arch: 'x64', nodeAbi: '137' }).key).toBe(base.key)

    // Each dependency-relevant input changes the key.
    expect(computeDepsKey(dir, { platform: 'darwin', arch: 'x64', nodeAbi: '137' }).key).not.toBe(base.key)
    expect(computeDepsKey(dir, { platform: 'linux', arch: 'arm64', nodeAbi: '137' }).key).not.toBe(base.key)
    expect(computeDepsKey(dir, { platform: 'linux', arch: 'x64', nodeAbi: '138' }).key).not.toBe(base.key)

    writeManifest(dir, { dependencies: { foo: '1.0.0' } })
    expect(computeDepsKey(dir, { platform: 'linux', arch: 'x64', nodeAbi: '137' }).key).not.toBe(base.key)

    writeManifest(dir, { scripts: { postinstall: 'node scripts/other.mjs' } })
    expect(computeDepsKey(dir, { platform: 'linux', arch: 'x64', nodeAbi: '137' }).key).not.toBe(base.key)

    writeManifest(dir, { allowScripts: { 'node-pty': true } })
    expect(computeDepsKey(dir, { platform: 'linux', arch: 'x64', nodeAbi: '137' }).key).not.toBe(base.key)

    writeManifest(dir, {}, { lockfileVersion: 3, packages: { '': { name: 'disposable-fixture', version: '1.0.1' } } })
    expect(computeDepsKey(dir, { platform: 'linux', arch: 'x64', nodeAbi: '137' }).key).not.toBe(base.key)
  })

  it('rejects symlinked (live or dangling) and non-directory node_modules before touching contents', () => {
    const outside = makeTemp('mousse-outside-')
    const sentinel = join(outside, 'sentinel.txt')
    writeFileSync(sentinel, 'do-not-touch')

    const withLiveLink = makeTemp()
    writeManifest(withLiveLink)
    linkDir(outside, join(withLiveLink, 'node_modules'))
    expect(checkDeps(withLiveLink).code).toBe('invalid_node_modules')
    expect(() =>
      ensureDeps(withLiveLink, {
        onLog: () => {},
        runNpmCi: () => {
          throw new Error('must never run npm ci on linked node_modules')
        }
      })
    ).toThrow(/symbolic link|junction/i)
    expect(readFileSync(sentinel, 'utf8')).toBe('do-not-touch')
    expect(lstatSync(join(withLiveLink, 'node_modules')).isSymbolicLink()).toBe(true)

    const withDanglingLink = makeTemp()
    writeManifest(withDanglingLink)
    const missingTarget = join(withDanglingLink, 'does-not-exist')
    linkDir(missingTarget, join(withDanglingLink, 'node_modules'))
    expect(checkDeps(withDanglingLink).code).toBe('invalid_node_modules')
    expect(() =>
      ensureDeps(withDanglingLink, {
        onLog: () => {},
        runNpmCi: () => {
          throw new Error('must never run npm ci on dangling node_modules')
        }
      })
    ).toThrow(/symbolic link|junction/i)
    expect(lstatSync(join(withDanglingLink, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(existsSync(missingTarget)).toBe(false)

    const withFile = makeTemp()
    writeManifest(withFile)
    writeFileSync(join(withFile, 'node_modules'), 'not a dir')
    expect(checkDeps(withFile).code).toBe('invalid_node_modules')
    expect(() => ensureDeps(withFile, { onLog: () => {} })).toThrow(/not a directory/i)
  })

  it('drops the old receipt on interruption and refuses to stamp a receipt when inputs change mid-setup', () => {
    const dir = makeTemp()
    writeManifest(dir)
    seedValidInstall(dir)
    // Force stale state by bumping dependencies.
    writeManifest(dir, { dependencies: { a: '1.0.0' } })
    expect(checkDeps(dir).code).toBe('stale_receipt')
    expect(readDepsReceipt(dir)).not.toBeNull()

    expect(() =>
      ensureDeps(dir, {
        onLog: () => {},
        runNpmCi: () => {
          throw new Error('simulated SIGINT')
        }
      })
    ).toThrow(/simulated SIGINT/)
    expect(readDepsReceipt(dir)).toBeNull()
    expect(existsSync(depsLockPath(dir))).toBe(false)

    // Mid-setup manifest mutation must leave no receipt.
    expect(() =>
      ensureDeps(dir, {
        onLog: () => {},
        runNpmCi: (root: string) => {
          simulateInstalledNodeModules(root)
          writeManifest(root, { dependencies: { a: '2.0.0' } })
        }
      })
    ).toThrow(/changed during dependency setup/i)
    expect(readDepsReceipt(dir)).toBeNull()
  })

  it('serializes concurrent ensureDeps calls through the checkout-local lock and recovers dead-PID locks', async () => {
    const dir = makeTemp()
    writeManifest(dir)
    copyBootstrapScripts(dir)
    const counterFile = join(dir, 'install-count.txt')
    writeFileSync(counterFile, '0')
    const moduleUrl = pathToFileURL(join(dir, 'scripts', 'ensure-deps.mjs')).href
    const workerCode = `
      import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { ensureDeps } from ${JSON.stringify(moduleUrl)}
      const root = ${JSON.stringify(dir)}
      const counter = ${JSON.stringify(counterFile)}
      const res = ensureDeps(root, {
        onLog: () => {},
        lockPollMs: 25,
        runNpmCi: (r) => {
          const n = Number(readFileSync(counter, 'utf8').trim()) + 1
          writeFileSync(counter, String(n))
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250)
          const nm = join(r, 'node_modules')
          mkdirSync(join(nm, 'electron', 'dist'), { recursive: true })
          writeFileSync(join(nm, '.package-lock.json'), '{"lockfileVersion":3}\\n')
          writeFileSync(join(nm, 'electron', 'path.txt'), 'electron-bin\\n')
          writeFileSync(join(nm, 'electron', 'dist', 'electron-bin'), 'stub')
          writeFileSync(join(nm, 'electron', 'install.js'), '')
        }
      })
      process.stdout.write(JSON.stringify(res))
    `
    const runWorker = () =>
      new Promise<{ installed: boolean; waited: boolean }>((resolvePromise, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode], {
          cwd: dir,
          stdio: ['ignore', 'pipe', 'pipe']
        })
        let out = ''
        let err = ''
        child.stdout.on('data', (d) => (out += d))
        child.stderr.on('data', (d) => (err += d))
        child.on('exit', (code) => {
          if (code !== 0) reject(new Error(`worker exit ${code}: ${err}`))
          else resolvePromise(JSON.parse(out))
        })
      })

    const results = await Promise.all([runWorker(), runWorker()])
    expect(Number(readFileSync(counterFile, 'utf8').trim())).toBe(1)
    expect(results.filter((r) => r.installed)).toHaveLength(1)
    expect(results.filter((r) => !r.installed && r.waited)).toHaveLength(1)
    expect(checkDeps(dir, { helpersReady: () => true }).ok).toBe(true)

    // Dead PID lock is recovered automatically when setup actually needs the lock.
    const lockFile = depsLockPath(dir)
    writeManifest(dir, { dependencies: { retry: '1.0.0' } })
    mkdirSync(join(dir, '.mousse-dev', 'deps'), { recursive: true })
    writeFileSync(lockFile, JSON.stringify({ pid: 999999, token: 'dead', startedAt: new Date().toISOString() }))
    let deadRecoveryInstalls = 0
    const afterDead = ensureDeps(dir, {
      onLog: () => {},
      helpersReady: () => true,
      runNpmCi: (root: string) => {
        deadRecoveryInstalls += 1
        simulateInstalledNodeModules(root)
      }
    })
    expect(afterDead.installed).toBe(true)
    expect(deadRecoveryInstalls).toBe(1)
    expect(existsSync(lockFile)).toBe(false)
  }, 15_000)

  it('repairs missing Electron and Unix spawn-helper perms in place without reinstalling', () => {
    const dir = makeTemp()
    writeManifest(dir)
    ensureDeps(dir, {
      onLog: () => {},
      runNpmCi: (root: string) => simulateInstalledNodeModules(root, { electron: false, helperMode: 0o644 }),
      repairElectron: (root: string) => {
        const electronDir = join(root, 'node_modules', 'electron')
        mkdirSync(join(electronDir, 'dist'), { recursive: true })
        writeFileSync(join(electronDir, 'path.txt'), 'electron-bin\n')
        writeFileSync(join(electronDir, 'dist', 'electron-bin'), 'stub')
        writeFileSync(join(electronDir, 'install.js'), '')
      }
    })
    expect(checkDeps(dir).ok).toBe(true)

    // Remove Electron binary; npm receipt stays valid so repair must NOT call runNpmCi.
    rmSync(join(dir, 'node_modules', 'electron', 'dist', 'electron-bin'))
    expect(checkDeps(dir).code).toBe('missing_electron')
    let repairedElectron = false
    const electronRepair = ensureDeps(dir, {
      onLog: () => {},
      runNpmCi: () => {
        throw new Error('must not wipe node_modules for missing Electron binary')
      },
      repairElectron: (root: string) => {
        repairedElectron = true
        writeFileSync(join(root, 'node_modules', 'electron', 'dist', 'electron-bin'), 'stub')
      }
    })
    expect(repairedElectron).toBe(true)
    expect(electronRepair).toMatchObject({ installed: false, repaired: true })

    if (process.platform !== 'win32') {
      const helper = join(dir, 'node_modules', 'node-pty', 'prebuilds', 'linux-x64', 'spawn-helper')
      chmodSync(helper, 0o644)
      expect(checkDeps(dir).code).toBe('missing_helper_exec')
      const helperRepair = ensureDeps(dir, {
        onLog: () => {},
        runNpmCi: () => {
          throw new Error('must not wipe node_modules for helper mode bit')
        }
      })
      expect(helperRepair).toMatchObject({ installed: false, repaired: true })
      expect(statSync(helper).mode & 0o111).toBe(0o111)
    }
  })

  it('produces a valid receipt on full npm ci postinstall and omits it for --ignore-scripts or omitted installs', () => {
    const dir = makeTemp()
    copyBootstrapScripts(dir)
    writeManifest(dir, { scripts: { postinstall: 'node scripts/ensure-deps.mjs --postinstall' } })
    simulateInstalledNodeModules(dir)

    // Nested ensureDeps run leaves receipt writing to the parent.
    expect(
      runPostinstall(dir, {
        env: { npm_lifecycle_event: 'postinstall', npm_command: 'ci', MOUSSE_ENSURE_DEPS_ACTIVE: '1' },
        repairElectron: () => {},
        repairNativeHelpers: () => {}
      })
    ).toMatchObject({ wroteReceipt: false, reason: 'managed_by_ensure_deps' })

    // Omitted / production installs do not write a full dev/build receipt.
    expect(
      runPostinstall(dir, {
        env: { npm_lifecycle_event: 'postinstall', npm_command: 'ci', npm_config_omit: 'dev' },
        repairElectron: () => {},
        repairNativeHelpers: () => {}
      })
    ).toMatchObject({ wroteReceipt: false, reason: 'omitted_install' })
    expect(readDepsReceipt(dir)).toBeNull()

    // Full postinstall writes a valid receipt.
    const written = runPostinstall(dir, {
      env: { npm_lifecycle_event: 'postinstall', npm_command: 'ci' },
      repairElectron: () => {},
      repairNativeHelpers: () => {}
    })
    expect(written.wroteReceipt).toBe(true)
    expect(checkDeps(dir).ok).toBe(true)

    // Real offline npm ci --ignore-scripts leaves no receipt.
    const ciDir = makeTemp('mousse-real-ci-')
    copyBootstrapScripts(ciDir)
    writeManifest(ciDir, { scripts: { postinstall: 'node scripts/ensure-deps.mjs --postinstall' } })
    const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
    const partial = spawnSync(npm, ['ci', '--ignore-scripts', '--offline'], {
      cwd: ciDir,
      encoding: 'utf8',
      shell: process.platform === 'win32'
    })
    expect(partial.status, partial.stderr).toBe(0)
    expect(readDepsReceipt(ciDir)).toBeNull()
  }, 15_000)

  it('keeps verify.mjs read-only and failing fast on absent, stale, or linked node_modules', () => {
    const dir = makeTemp()
    copyBootstrapScripts(dir)
    writeManifest(dir)
    initDisposableGitRepo(dir)

    // Absent node_modules.
    const absent = spawnSync(process.execPath, ['scripts/verify.mjs', 'tests-placeholder.test.ts'], {
      cwd: dir,
      encoding: 'utf8'
    })
    expect(absent.status).toBe(1)
    expect(absent.stderr).toMatch(/node_modules is missing/i)
    expect(absent.stderr).toMatch(/npm ci/i)
    expect(existsSync(join(dir, 'node_modules'))).toBe(false)

    // Linked node_modules (dangling).
    linkDir(join(dir, 'nonexistent'), join(dir, 'node_modules'))
    const linked = spawnSync(process.execPath, ['scripts/verify.mjs', 'tests-placeholder.test.ts'], {
      cwd: dir,
      encoding: 'utf8'
    })
    expect(linked.status).toBe(1)
    expect(linked.stderr).toMatch(/symbolic link|junction/i)
    expect(lstatSync(join(dir, 'node_modules')).isSymbolicLink()).toBe(true)
    rmSync(join(dir, 'node_modules'))

    // Stale receipt.
    seedValidInstall(dir)
    writeManifest(dir, { dependencies: { changed: '1.0.0' } })
    const stale = spawnSync(process.execPath, ['scripts/verify.mjs', 'tests-placeholder.test.ts'], {
      cwd: dir,
      encoding: 'utf8'
    })
    expect(stale.status).toBe(1)
    expect(stale.stderr).toMatch(/receipt does not match/i)
    expect(stale.stderr).toMatch(/never installs or links/i)
    expect(readDepsReceipt(dir)).not.toBeNull()
  })

  it('separates Windows node-pty target rebuilds from the npm receipt', () => {
    const dir = makeTemp()
    writeManifest(dir)
    ensureDeps(dir, {
      platform: 'win32',
      arch: 'x64',
      helpersReady: () => true,
      onLog: () => {},
      runNpmCi: (root: string) => simulateInstalledNodeModules(root)
    })
    const before = readDepsReceipt(dir)
    expect(before).not.toBeNull()

    let configureCalls = 0
    let msbuildCalls = 0
    const res = rebuildNative(dir, {
      platform: 'win32',
      arch: 'x64',
      helpersReady: () => true,
      runNpmCi: () => {
        throw new Error('must not reinstall during native rebuild')
      },
      runConfigure: () => {
        configureCalls += 1
        return 0
      },
      runMsbuild: () => {
        msbuildCalls += 1
        return 0
      }
    })
    expect(res).toMatchObject({ rebuilt: true, target: 'electron', arch: 'x64' })
    expect(configureCalls).toBe(1)
    expect(msbuildCalls).toBe(1)
    expect(existsSync(nodePtyTargetPath(dir))).toBe(true)
    expect(readNodePtyTarget(dir)).toMatchObject({ target: 'electron', arch: 'x64' })
    // The npm receipt is unchanged, so switching back to dev never wipes node_modules.
    expect(readDepsReceipt(dir)).toEqual(before)
    expect(checkDeps(dir, { platform: 'win32', arch: 'x64', helpersReady: () => true }).ok).toBe(true)
  })

  it('guards node_modules/.vite against links and does not sweep global temp directories', async () => {
    const dir = makeTemp()
    writeManifest(dir)
    seedValidInstall(dir)

    // Control: an old (>24h) mousse-browser-eval-* folder in tmpdir() must NOT be touched.
    const evalDir = join(tmpdir(), `mousse-browser-eval-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    mkdirSync(evalDir)
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1_000)
    utimesSync(evalDir, twoDaysAgo, twoDaysAgo)
    tempDirs.push(evalDir)

    const outside = makeTemp('mousse-vite-outside-')
    const keepFile = join(outside, 'keep.txt')
    writeFileSync(keepFile, 'still-here')
    linkDir(outside, join(dir, 'node_modules', '.vite'))
    await expect(clearViteCache(dir)).rejects.toThrow(/linked Vite cache/i)
    expect(readFileSync(keepFile, 'utf8')).toBe('still-here')
    expect(lstatSync(join(dir, 'node_modules', '.vite')).isSymbolicLink()).toBe(true)
    rmSync(join(dir, 'node_modules', '.vite'))

    // Real .vite directory is removed and the global browser-eval temp dir remains untouched.
    mkdirSync(join(dir, 'node_modules', '.vite'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', '.vite', 'cache.js'), 'x')
    await preparePackage(dir, { minimumBytes: 0 })
    expect(existsSync(join(dir, 'node_modules', '.vite'))).toBe(false)
    expect(existsSync(evalDir)).toBe(true)
  })

  it('rejects dangling node_modules before importing deps in all bootstrapped entry scripts', () => {
    const dir = makeTemp()
    copyBootstrapScripts(dir)
    writeManifest(dir)
    linkDir(join(dir, 'missing-target'), join(dir, 'node_modules'))

    for (const [script, args] of [
      ['scripts/dev.mjs', []],
      ['scripts/dev-mms.mjs', []],
      ['scripts/start.mjs', []],
      ['scripts/prepare-package.mjs', []],
      ['scripts/rebuild-native.mjs', []],
      [
        'scripts/net-engine-package-smoke.mjs',
        ['--helper', join(dir, 'fake-helper'), '--target', `${process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch}`, '--out', join(dir, 'smoke-out')]
      ]
    ] as const) {
      const res = spawnSync(process.execPath, [script, ...args], {
        cwd: dir,
        encoding: 'utf8'
      })
      expect(res.status, `${script} stdout=${res.stdout} stderr=${res.stderr}`).not.toBe(0)
      const combined = `${res.stdout}\n${res.stderr}`
      expect(combined, script).toMatch(/symbolic link|junction/i)
      expect(combined, script).not.toMatch(/ERR_MODULE_NOT_FOUND/)
    }
    expect(lstatSync(join(dir, 'node_modules')).isSymbolicLink()).toBe(true)
    expect(existsSync(join(dir, 'smoke-out'))).toBe(false)
  })

  it('orders npm version before npm ci in every packaging workflow job', () => {
    const workflow = readFileSync(join(repoRoot, '.github', 'workflows', 'package.yml'), 'utf8')
    const versionMatches = [...workflow.matchAll(/^\s*- run: npm version .*/gm)]
    const ciMatches = [...workflow.matchAll(/^\s*- run: npm ci$/gm)]
    expect(versionMatches).toHaveLength(3)
    expect(ciMatches).toHaveLength(3)
    for (let i = 0; i < 3; i++) {
      expect(versionMatches[i].index!).toBeLessThan(ciMatches[i].index!)
    }
  })
})
