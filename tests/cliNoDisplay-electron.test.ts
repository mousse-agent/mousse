/**
 * Linux, no display: the app's main entry (`src/main/index.ts`, through `tests/fixtures/cli-no-display/main.ts`) in a
 * real Electron with DISPLAY and WAYLAND_DISPLAY unset answers `--cli --version` and `--cli --help` and exits 0, and
 * becomes the network helper for `--net-helper`, where
 * Electron on its own aborts with SIGTRAP ("Missing X server or $DISPLAY") and a core dump. There is no control run of
 * that abort here, as each one would leave a core dump; without startCliWithoutDisplay's call in the entry, both fail.
 */
import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import electron from 'electron'
import { build } from 'esbuild'
import { fixtureBundleDir, removeFixtureBundleDir } from './fixtures/agent-platform/fixtureBundleDir'

let root = ''
let bundle = ''

interface Run { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string; pid?: number }

function run(args: string[], extra: NodeJS.ProcessEnv = {}): Promise<Run> {
  // A shell with none of the desktop's variables: with XDG_RUNTIME_DIR and XDG_SESSION_TYPE, Chromium would still find
  // the session's default Wayland socket.
  const env: NodeJS.ProcessEnv = { HOME: root, PATH: process.env.PATH, MOUSSE_HOME: join(root, 'home'), ...extra }
  return new Promise((done, fail) => {
    const child = spawn(electron as unknown as string, [bundle, ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.once('error', fail)
    child.once('exit', (code, signal) => done({ code, signal, stdout, stderr, pid: child.pid }))
  })
}

describe.skipIf(process.platform !== 'linux')('CLI with no display (real Electron)', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mousse-cli-no-display-'))
    bundle = join(fixtureBundleDir(root), 'main.mjs')
    await build({
      entryPoints: [resolve('tests/fixtures/cli-no-display/main.ts')],
      outfile: bundle,
      bundle: true,
      platform: 'node',
      format: 'esm',
      packages: 'external',
      logLevel: 'error',
      banner: {
        js: "import { createRequire as __fixtureCreateRequire } from 'node:module'; import { fileURLToPath as __fixtureFileURLToPath } from 'node:url'; import { dirname as __fixtureDirname } from 'node:path'; const require = __fixtureCreateRequire(import.meta.url); const __filename = __fixtureFileURLToPath(import.meta.url); const __dirname = __fixtureDirname(__filename);"
      }
    })
  }, 60_000)
  afterAll(() => {
    if (!root) return
    removeFixtureBundleDir(root)
    rmSync(root, { recursive: true, force: true })
  })

  it.each([
    ['--version', /^mousse-cli \S+\n$/],
    ['--help', /mousse-cli service run/]
  ])('%s prints and exits 0', async (flag, output) => {
    const result = await run(['--cli', flag])
    expect(result.stderr).not.toContain('Missing X server')
    expect({ code: result.code, signal: result.signal }).toEqual({ code: 0, signal: null })
    expect(result.stdout).toMatch(output)
  }, 60_000)

  // `$MOUSSE_HOME/bin/mousse-helper` on an AppImage install runs the AppImage file with `--net-helper` over SSH: the
  // process becomes the helper (same PID), and nothing but the helper writes to stdout, which carries its protocol.
  it('--net-helper becomes the network helper with the arguments after it', async () => {
    const helper = join(root, 'stub-helper')
    writeFileSync(helper, '#!/bin/sh\nprintf "%s\\n" "pid=$$" "$@"\nexit 5\n')
    chmodSync(helper, 0o755)
    const result = await run(['--net-helper', 'pipe', '--profile', 'abc'], { MOUSSE_NET_HELPER: helper })
    expect(result.stderr).not.toContain('Missing X server')
    expect({ code: result.code, signal: result.signal }).toEqual({ code: 5, signal: null })
    expect(result.stdout).toBe(`pid=${result.pid}\npipe\n--profile\nabc\n`)
  }, 60_000)
})
