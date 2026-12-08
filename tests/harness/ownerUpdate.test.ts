import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { InstanceEnv } from '../../src/mms/harness/env'
import { ownerUpdateLaunch, runOwnerUpdate, wingetHasNoUpgrade, wingetNotInstalled, withUpdateEnv } from '../../src/mms/harness/ownerUpdate'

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

  it('finds nothing to run when the owner\'s program is not on PATH', () => {
    expect(ownerUpdateLaunch('mousse-no-such-updater upgrade x', { path: process.execPath }, noPath)).toBeUndefined()
    expect(ownerUpdateLaunch('  ', undefined, noPath)).toBeUndefined()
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

  it('sets the update\'s own variables over the entry\'s, also over those it enforces, whatever their case', () => {
    const env = {
      instanceId: 'codex:work', driver: 'codex', configRevision: 1, homeId: 'private:codex:work', searchPath: [],
      env: { codex_home: '/private/work', PATH: '/bin' },
      enforced: { CODEX_HOME: '/private/work', CODEX_SQLITE_HOME: '/private/work' }
    } as unknown as InstanceEnv
    const next = withUpdateEnv(env, { CODEX_HOME: '/Users/me/.codex' })
    expect(next.env).toEqual({ PATH: '/bin', CODEX_HOME: '/Users/me/.codex' })
    expect(next.enforced).toEqual({ CODEX_SQLITE_HOME: '/private/work' })
    expect(withUpdateEnv(env, undefined)).toBe(env)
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

  it('a WinGet update of a package no longer installed fails in plain words', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'owner-update-'))
    dirs.push(dir)
    // A stand-in `winget`, run as the instance's own executable (its name is the command's first word): it answers as
    // WinGet does for a package removed since Mousse checked.
    const script = join(dir, 'node_modules', 'winget', 'cli.js')
    mkdirSync(join(script, '..'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'winget', 'package.json'), JSON.stringify({ name: 'winget', bin: 'cli.js' }))
    writeFileSync(script, `#!/usr/bin/env node\nprocess.stdout.write('No installed package found matching input criteria.'); process.exit(${0x8a150014 - 0x1_0000_0000} & 255)\n`)
    let winget = join(dir, 'winget')
    if (process.platform === 'win32') {
      winget = join(dir, 'winget.cmd')
      writeFileSync(winget, `@ECHO off\r\n"%~dp0\node_modules\winget\cli.js" %*\r\n`)
    } else {
      writeFileSync(winget, `#!/usr/bin/env node\nrequire(${JSON.stringify(script)})\n`)
      chmodSync(winget, 0o755)
    }
    const env: InstanceEnv = { env: { ...process.env } as Record<string, string>, searchPath: [] }
    const update = runOwnerUpdate({ command: 'winget upgrade --id OpenAI.Codex', binary: { path: winget, version: '0.171.0' }, env, signal: new AbortController().signal, onProgress: () => {}, label: 'Codex' })
    await expect(update).rejects.toThrow('WinGet no longer has Codex installed. Check again to find the copy Mousse runs now.')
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
})