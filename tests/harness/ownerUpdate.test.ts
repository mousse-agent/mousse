import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { InstanceEnv } from '../../src/mms/harness/env'
import { keepsRunningCopies, ownerUpdateLaunch, runOwnerUpdate, wingetHasNoUpgrade, wingetNotInstalled } from '../../src/mms/harness/ownerUpdate'

const noPath = { env: { PATH: '' }, searchPath: [] }
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('owner update command', () => {
  it('runs the CLI\'s own updater with the executable the instance runs, not another copy on PATH', () => {
    // `node` stands in for the CLI: its executable is the resolved binary.
    const resolved = ownerUpdateLaunch('node update --yes', { path: process.execPath }, noPath)
    expect(resolved?.launch.command).toBe(process.execPath)
    expect(resolved?.args).toEqual(['update', '--yes'])
  })

  it('runs Scoop\'s own script with PowerShell, from the Scoop folder the executable sits in', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-scoop-'))
    dirs.push(dir)
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    const powershell = join(bin, 'powershell.exe')
    writeFileSync(powershell, '')
    chmodSync(powershell, 0o755)
    const script = join(dir, 'scoop', 'apps', 'scoop', 'current', 'bin', 'scoop.ps1')
    mkdirSync(join(script, '..'), { recursive: true })
    writeFileSync(script, '')
    const env = { env: { PATH: '' }, searchPath: [bin] }
    const resolved = ownerUpdateLaunch('scoop update codex', { path: join(dir, 'scoop', 'shims', 'codex.exe') }, env, 'win32')
    expect(resolved?.launch.command).toBe(powershell)
    expect([...resolved!.launch.args, ...resolved!.args]).toEqual(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, 'update', 'codex'])
    // No Scoop script anywhere: nothing to run.
    expect(ownerUpdateLaunch('scoop update codex', { path: join(dir, 'elsewhere', 'codex.exe') }, { ...env, env: { PATH: '', USERPROFILE: bin } }, 'win32')).toBeUndefined()
  })

  it('tells WinGet having no newer package from a failed update', () => {
    const winget = 'winget upgrade --id OpenAI.Codex --exact'
    // APPINSTALLER_CLI_ERROR_UPDATE_NOT_APPLICABLE, as Node reports it either way, or WinGet's own words.
    expect(wingetHasNoUpgrade(winget, 0x8a15002b, '')).toBe(true)
    expect(wingetHasNoUpgrade(winget, -1978335189, '')).toBe(true)
    expect(wingetHasNoUpgrade(winget, 0, 'No available upgrade found.\nNo newer package versions are available from the configured sources.')).toBe(true)
    expect(wingetHasNoUpgrade(winget, 1, 'Installer failed with exit code: 1603')).toBe(false)
    expect(wingetHasNoUpgrade('npm install -g @openai/codex@latest', 0x8a15002b, '')).toBe(false)
  })

  it('tells WinGet having no such package installed from other failures', () => {
    const winget = 'winget upgrade --id OpenAI.Codex --exact'
    // APPINSTALLER_CLI_ERROR_NO_APPLICATIONS_FOUND either way Node reports it, or WinGet's own words (issue #2295).
    expect(wingetNotInstalled(winget, 0x8a150014, '')).toBe(true)
    expect(wingetNotInstalled(winget, 0x8a150014 - 0x1_0000_0000, '')).toBe(true)
    expect(wingetNotInstalled(winget, 1, 'No installed package found matching input criteria.')).toBe(true)
    expect(wingetNotInstalled(winget, 0x8a15002b, 'No available upgrade found.')).toBe(false)
    expect(wingetNotInstalled('npm install -g @openai/codex@latest', 0x8a150014, '')).toBe(false)
  })

  it('npm updates the copy under the Node beside its shim, not the first npm on PATH (fnm, nvm-windows)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-fnm-node-'))
    dirs.push(dir)
    const cli = join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js')
    mkdirSync(join(cli, '..'), { recursive: true })
    writeFileSync(cli, '')
    writeFileSync(join(dir, 'node.exe'), '')
    const resolved = ownerUpdateLaunch('npm install -g @openai/codex@latest', { path: join(dir, 'codex.cmd') }, noPath, 'win32')
    expect(resolved?.launch).toEqual({ path: cli, command: join(dir, 'node.exe'), args: [cli] })
    expect(resolved?.args).toEqual(['install', '-g', '@openai/codex@latest'])
  })

  describe.skipIf(process.platform === 'win32')('npm of the global prefix the CLI is installed under (fnm, nvm, Homebrew Node)', () => {
    /** A global prefix with its own `bin/node` (a launcher of this Node) and npm, and Codex's nested vendor binary. */
    function prefixWithNpm(withNode = true) {
      // Real path: a linked binary is read through its link (macOS's /var is /private/var).
      const prefix = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-npm-prefix-')))
      dirs.push(prefix)
      mkdirSync(join(prefix, 'bin'))
      const node = join(prefix, 'bin', 'node')
      if (withNode) symlinkSync(process.execPath, node)
      const cli = join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')
      mkdirSync(join(cli, '..'), { recursive: true })
      writeFileSync(cli, `require('node:fs').writeFileSync(process.env.MARKER, JSON.stringify({ args: process.argv.slice(2), prefix: process.env.npm_config_prefix, path: process.env.PATH }))\n`)
      const pkg = join(prefix, 'lib', 'node_modules', '@openai', 'codex')
      const vendor = join(pkg, 'node_modules', '@openai', 'codex-linux-x64', 'vendor', 'x86_64-unknown-linux-musl', 'codex', 'codex')
      mkdirSync(join(vendor, '..'), { recursive: true })
      writeFileSync(vendor, '')
      chmodSync(vendor, 0o755)
      mkdirSync(join(pkg, 'bin'))
      writeFileSync(join(pkg, 'bin', 'codex.js'), '')
      chmodSync(join(pkg, 'bin', 'codex.js'), 0o755)
      symlinkSync('../lib/node_modules/@openai/codex/bin/codex.js', join(prefix, 'bin', 'codex'))
      return { prefix, node, cli, vendor, linked: join(prefix, 'bin', 'codex') }
    }
    /** Another Node's npm, first on PATH. */
    function otherNpm() {
      const bin = mkdtempSync(join(tmpdir(), 'mousse-other-npm-'))
      dirs.push(bin)
      writeFileSync(join(bin, 'npm'), '#!/bin/sh\nexit 9\n')
      chmodSync(join(bin, 'npm'), 0o755)
      return { env: { PATH: bin }, searchPath: [] }
    }

    it('runs the prefix\'s own npm with its own Node for a nested binary and a linked one, over another npm on PATH', () => {
      const { prefix, node, cli, vendor, linked } = prefixWithNpm()
      for (const path of [vendor, linked]) {
        const resolved = ownerUpdateLaunch('npm install -g @openai/codex@latest', { path }, otherNpm(), 'linux')
        expect(resolved).toEqual({ launch: { path: cli, command: node, args: [cli] }, args: ['install', '-g', '@openai/codex@latest'], prefix })
      }
    })

    it('falls back to npm on PATH when the prefix has no Node of its own', () => {
      const { vendor } = prefixWithNpm(false)
      const env = otherNpm()
      expect(ownerUpdateLaunch('npm install -g @openai/codex@latest', { path: vendor }, env, 'linux')?.launch.command).toBe(join(env.env.PATH, 'npm'))
    })

    it('updates that prefix, with its Node first on PATH for the scripts npm runs', async () => {
      const { prefix, vendor } = prefixWithNpm()
      const marker = join(prefix, 'ran.json')
      const env: InstanceEnv = { env: { PATH: otherNpm().env.PATH, MARKER: marker, NPM_CONFIG_PREFIX: '/elsewhere' } as Record<string, string>, searchPath: ['/login/bin'] }
      await runOwnerUpdate({ command: 'npm install -g @openai/codex@latest', binary: { path: vendor, version: '0.1.0' }, env, signal: new AbortController().signal, onProgress: () => {} })
      const ran = JSON.parse(readFileSync(marker, 'utf8'))
      expect(ran.args).toEqual(['install', '-g', '@openai/codex@latest'])
      expect(ran.prefix).toBe(prefix)
      expect(ran.path.split(':')[0]).toBe(join(prefix, 'bin'))
      expect(ran.path.split(':')).toContain('/login/bin')
    })
  })

  it('a command runs with the login-shell folders after the inherited PATH', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-update-'))
    dirs.push(dir)
    const marker = join(dir, 'path.txt')
    const script = join(dir, 'update.js')
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.env.PATH)`)
    const env: InstanceEnv = { env: { PATH: '/inherited' }, searchPath: ['/login/bin'] } as unknown as InstanceEnv
    await runOwnerUpdate({ command: `node ${script}`, binary: { path: process.execPath, version: '1.0.0' }, env, signal: new AbortController().signal, onProgress: () => {} })
    const path = readFileSync(marker, 'utf8').split(process.platform === 'win32' ? ';' : ':')
    expect(path[0]).toBe('/inherited')
    expect(path).toContain('/login/bin')
  })

  it('names the file a running program keeps WinGet from replacing, instead of the end of its output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-update-'))
    dirs.push(dir)
    // WinGet's output when a Codex file is still open (issue #2264), then its failing exit.
    const output = [
      'Found Codex [OpenAI.Codex] Version 0.172.0',
      'Successfully verified installer hash',
      'Starting package install...',
      'An unexpected error occurred while executing the command:',
      'remove: Access is denied.: "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex_Microsoft.Winget.Source_8wekyb3d8bbwe\\codex-code-mode-host.exe"',
      'Installer failed with exit code: 0x8a150003'
    ].join('\n')
    const script = join(dir, 'winget.js')
    writeFileSync(script, `process.stdout.write(${JSON.stringify(output)}); process.exit(1)`)
    const env: InstanceEnv = { env: { ...process.env } as Record<string, string>, searchPath: [] }
    const update = runOwnerUpdate({ command: `node ${script}`, binary: { path: process.execPath, version: '0.171.0' }, env, signal: new AbortController().signal, onProgress: () => {}, label: 'Codex' })
    await expect(update).rejects.toThrow("Close Codex first: codex-code-mode-host.exe is still running and can't be replaced.")
  })

  it('reports a failed update as plain lines, without the colors and spinner frames it printed (OpenCode)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-update-'))
    dirs.push(dir)
    // `opencode upgrade` on Windows: a colored spinner redrawn in place, then the reason in a `|` gutter.
    const spin = (frame: string) => `\u001b[999D\u001b[J\u001b[35m${frame}\u001b[39m  Upgrading`
    const output = `T  Upgrade\n|\n•  Using method: curl\n|\n\u001b[35m•\u001b[39m  Upgrading${spin('o')}${spin('O')}\u001b[999D\u001b[Jx  Upgrade failed\n|\nx  The OpenCode installer failed\n|\n|  /bin/bash: install: No such file\n`
    const script = join(dir, 'opencode.js')
    writeFileSync(script, `process.stdout.write(${JSON.stringify(output)}); process.exit(1)`)
    const env: InstanceEnv = { env: { ...process.env } as Record<string, string>, searchPath: [] }
    const update = runOwnerUpdate({ command: `node ${script}`, binary: { path: process.execPath, version: '2.0.20' }, env, signal: new AbortController().signal, onProgress: () => {}, label: 'OpenCode' })
    await expect(update).rejects.toThrow(`node ${script} failed (exit 1): T  Upgrade\n•  Using method: curl\nx  Upgrade failed\nx  The OpenCode installer failed\n|  /bin/bash: install: No such file`)
  })

  it.skipIf(process.platform === 'win32')('a hung updater is stopped at its deadline with the processes it started, and says so', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-update-'))
    dirs.push(dir)
    const pids = join(dir, 'pids.txt')
    // An installer that starts a helper, then both hang.
    const script = join(dir, 'hang.js')
    writeFileSync(script, `const { spawn } = require('node:child_process'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); require('node:fs').writeFileSync(${JSON.stringify(pids)}, process.pid + ' ' + child.pid); setInterval(() => {}, 1000)`)
    const env: InstanceEnv = { env: { ...process.env } as Record<string, string>, searchPath: [] }
    const update = runOwnerUpdate({ command: `node ${script}`, binary: { path: process.execPath, version: '1.0.0' }, env, signal: new AbortController().signal, onProgress: () => {}, timeoutMs: 1_000 })
    await expect(update).rejects.toThrow(`node ${script} did not finish in time. Run it in a terminal to see why.`)
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    const started = readFileSync(pids, 'utf8').split(' ').map(Number)
    expect(started).toHaveLength(2)
    await vi.waitFor(() => expect(started.filter(alive)).toEqual([]), { timeout: 5_000 })
  })
})

/**
 * Which installs keep the copy a running chat uses when they update (no wait for chats). The policy: only a CLI's own
 * installer that keeps each version in its own file, behind a link on PATH, on Linux or macOS.
 */
describe('an update that leaves running copies alone', () => {
  const links: Record<string, string> = {
    '/home/me/.local/bin/claude': '/home/me/.local/share/claude/versions/2.1.300',
    '/usr/local/bin/claude': '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js',
    '/home/me/.opencode/bin/opencode': '/home/me/.opencode/bin/opencode'
  }
  const realpath = (path: string) => links[path]
  it.each([
    { name: "Claude Code's own installer: each version its own file", binary: { path: '/home/me/.local/bin/claude', version: '2.1.300', owner: 'standalone' as const }, platform: 'linux' as const, keeps: true },
    { name: 'the same on macOS', binary: { path: '/home/me/.local/bin/claude', version: '2.1.300', owner: 'standalone' as const }, platform: 'darwin' as const, keeps: true },
    { name: 'the same on Windows, where a running program cannot be replaced', binary: { path: '/home/me/.local/bin/claude', version: '2.1.300', owner: 'standalone' as const }, platform: 'win32' as const, keeps: false },
    { name: 'a link to a file not named for the running version', binary: { path: '/home/me/.local/bin/claude', version: '2.1.301', owner: 'standalone' as const }, platform: 'linux' as const, keeps: false },
    { name: 'an installer that replaces its one file', binary: { path: '/home/me/.opencode/bin/opencode', version: '1.0.0', owner: 'standalone' as const }, platform: 'linux' as const, keeps: false },
    { name: "npm's folder, replaced in place", binary: { path: '/usr/local/bin/claude', version: '2.1.300', owner: 'npm' as const }, platform: 'linux' as const, keeps: false },
    { name: 'a version Mousse could not read', binary: { path: '/home/me/.local/bin/claude', owner: 'standalone' as const }, platform: 'linux' as const, keeps: false },
    { name: 'no executable found', binary: undefined, platform: 'linux' as const, keeps: false }
  ])('$name: $keeps', ({ binary, platform, keeps }) => {
    expect(keepsRunningCopies(binary, platform, realpath)).toBe(keeps)
  })
})
