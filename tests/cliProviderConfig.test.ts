import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import type { CodexLaunch, CodexProcess } from '../src/mms/harness/vendors/codex/CodexAppServerClient'
import { CodexProviderService } from '../src/mms/harness/vendors/codex/CodexProviderService'
import { CliVersionCache, requireExecutable, withUserEnv, type StoredCliConfig } from '../src/mms/harness/cliConfig'

const homes: string[] = []
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function tempHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'mousse-cli-config-'))
  homes.push(home)
  return home
}
function executable(path: string): string {
  writeFileSync(path, '#!/bin/sh\nexit 0\n')
  chmodSync(path, 0o755)
  return path
}
const versions = (output = 'tool 1.2.3 (CLI)') => {
  const run = vi.fn(async () => output)
  return { cache: new CliVersionCache(run), run }
}

describe('CLI provider config validation', () => {
  it('refuses .cmd and .bat scripts on Windows unless they resolve to the program they run', () => {
    const home = tempHome()
    for (const name of ['codex.cmd', 'claude.BAT']) {
      const script = executable(join(home, name))
      expect(() => requireExecutable(script, 'Codex', 'win32')).toThrow(/\.cmd or \.bat script/)
      expect(requireExecutable(script, 'Codex', 'linux')).toBe(script)
    }
    expect(() => requireExecutable('relative/codex.cmd', 'Codex', 'win32')).toThrow(/absolute/)

    // An npm shim whose target exists is kept as chosen; launches resolve it.
    mkdirSync(join(home, 'node_modules', 'tool', 'bin'), { recursive: true })
    writeFileSync(join(home, 'node_modules', 'tool', 'bin', 'tool.exe'), 'MZ')
    const shim = join(home, 'tool.cmd')
    writeFileSync(shim, '@ECHO off\r\n"%dp0%\\node_modules\\tool\\bin\\tool.exe"   %*\r\n')
    // The existence check is the host's; on Linux and macOS it also needs the execute bit.
    chmodSync(shim, 0o755)
    expect(requireExecutable(shim, 'Codex', 'win32')).toBe(shim)
  })

  it('applies user env over the base env, case-insensitively on Windows', () => {
    expect(withUserEnv({ A: '1', B: '2' }, { B: 'x', C: 'y' }, 'linux')).toEqual({ A: '1', B: 'x', C: 'y' })
    expect(withUserEnv({ Path: 'C:\\old', B: '2' }, { PATH: 'C:\\new' }, 'win32')).toEqual({ B: '2', PATH: 'C:\\new' })
    expect(withUserEnv({ Path: 'p' }, { PATH: 'q' }, 'linux')).toEqual({ Path: 'p', PATH: 'q' })
  })
})

describe('Codex CLI config', () => {
  function server() {
    const launches: CodexLaunch[] = []
    const processes: Array<EventEmitter & { signalCode: NodeJS.Signals | null }> = []
    const launch = (spec: CodexLaunch): CodexProcess => {
      launches.push(spec)
      const stdout = new PassThrough()
      const stdin = new PassThrough()
      const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        stderr: new PassThrough(),
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill(signal: NodeJS.Signals = 'SIGTERM') {
          if (child.signalCode) return false
          child.signalCode = signal
          setImmediate(() => child.emit('exit', null, signal))
          return true
        }
      })
      let pending = ''
      stdin.on('data', (chunk: Buffer) => {
        pending += chunk.toString()
        let end: number
        while ((end = pending.indexOf('\n')) !== -1) {
          const message = JSON.parse(pending.slice(0, end)) as { id?: number; method?: string }
          pending = pending.slice(end + 1)
          if (message.id === undefined) continue
          const result =
            message.method === 'initialize'
              ? { userAgent: 'test', codexHome: '/h', platformFamily: 'unix', platformOs: 'linux' }
              : { account: { type: 'chatgpt', email: 'me@example.com', planType: 'plus' }, requiresOpenaiAuth: true }
          stdout.write(JSON.stringify({ id: message.id, result }) + '\n')
        }
      })
      processes.push(child)
      return child as unknown as CodexProcess
    }
    return { launch, launches, processes }
  }

  it('adds the telemetry switch after every other argument while it is off, and nothing on the agent\'s own setting', async () => {
    const home = tempHome()
    const binary = executable(join(home, 'codex'))
    const questions = new UserQuestionService()
    cleanups.push(() => questions.shutdown())
    const fake = server()
    const { cache } = versions('codex-cli 0.162.1')
    let telemetry: { args?: readonly string[] } | undefined
    const launch: StoredCliConfig = { binaryPath: binary, args: ['-c', 'analytics.enabled=true'] }
    const service = new CodexProviderService(home, questions, { launch: fake.launch, versions: cache }, { launch: () => launch, telemetry: () => telemetry })
    cleanups.push(() => service.stop())

    // The user's own Codex, never flipped: as the user set it up.
    expect(await service.status()).toMatchObject({ state: 'connected' })
    expect(fake.launches[0].args).toEqual(['-c', 'analytics.enabled=true'])
    // A bot's sandbox probe reads the very list the app-server started with (its Windows sandbox can be set there).
    expect(service.botSandboxProgram()?.args).toEqual(fake.launches[0].args)

    // Off: the switch last, so it wins over the entry's own `-c`; the home's config.toml is not touched.
    telemetry = { args: ['-c', 'analytics.enabled=false'] }
    service.launchChanged()
    expect(await service.status({ force: true })).toMatchObject({ state: 'connected' })
    expect(fake.launches[1].args).toEqual(['-c', 'analytics.enabled=true', '-c', 'analytics.enabled=false'])
    expect(service.botSandboxProgram()?.args).toEqual(fake.launches[1].args)
  })

  it.runIf(process.platform === 'win32')('keeps a chosen npm codex.cmd and launches the program it runs', async () => {
    const home = tempHome()
    const npm = join(home, 'npm')
    const pkg = join(npm, 'node_modules', '@openai', 'codex')
    mkdirSync(join(pkg, 'bin'), { recursive: true })
    writeFileSync(join(pkg, 'bin', 'codex.js'), '')
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@openai/codex' }))
    const script = join(pkg, 'bin', 'codex.js')
    const node = executable(join(npm, 'node.exe'))
    const shim = join(npm, 'codex.cmd')
    writeFileSync(shim, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n')
    const questions = new UserQuestionService()
    cleanups.push(() => questions.shutdown())
    const fake = server()
    const { cache, run } = versions('codex-cli 0.47.0')
    let launch: StoredCliConfig = {}
    const service = new CodexProviderService(home, questions, { launch: fake.launch, versions: cache, findBinary: () => undefined }, { launch: () => launch })
    cleanups.push(() => service.stop())

    // No native codex.exe in the package: node runs the entry script.
    service.validateLaunch({ binaryPath: shim })
    launch = { binaryPath: shim, args: ['-c', 'x=1'] }
    expect(await service.status({ force: true })).toMatchObject({ state: 'connected' })
    expect(await service.cliConfig()).toMatchObject({
      binaryPath: shim,
      resolvedBinaryPath: script,
      version: '0.47.0'
    })
    expect(run).toHaveBeenCalledWith({ path: script, command: node, args: [script] }, expect.anything())
    expect(fake.launches.at(-1)).toMatchObject({ binary: node, entryArgs: [script], args: ['-c', 'x=1'] })

    const exe = join(pkg, 'vendor', process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc', 'bin', 'codex.exe')
    mkdirSync(dirname(exe), { recursive: true })
    writeFileSync(exe, 'MZ')
    expect((await service.cliConfig()).resolvedBinaryPath).toBe(exe)
  })
})
