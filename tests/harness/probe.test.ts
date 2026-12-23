import { execFileSync } from 'node:child_process'
import { rmSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeInstanceConfig, type DriverRuntime, type HarnessDriver } from '../../src/mms/harness/driver'
import { cliNames } from '../../src/mms/harness/env'
import { captureShellPath, parseShellPath, parseShellVariables, shellPathCommand } from '../../src/mms/harness/shellPath'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const driver: HarnessDriver = {
  kind: 'claude',
  label: 'Fake CLI',
  binaryNames: cliNames('fakecli'),
  multiInstance: false,
  privateHome: false,
  canInstall: false,
  methodLabel: 'Fake sign-in',
  decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: false }),
  caps: () => ({ humanSteerMode: 'turn_end', agentNoticeDelivery: 'tool_boundary', interrupt: false, rollback: 'none', fork: 'portable', events: 'sparse', containment: 'weak', historyInjection: 'prompt', mcp: false, contextUsage: 'none' }),
  updateCommand: (owner) => (owner === 'npm' ? 'npm install -g fakecli@latest' : undefined),
  create: () => runtime()
}

function runtime(auth: DriverRuntime['auth'] = async () => ({ state: 'signed_in', account: { id: 'acct' } })): DriverRuntime {
  return { adapter: {} as DriverRuntime['adapter'], configured: () => true, models: () => [], auth, stop: () => {} }
}

describe('login-shell PATH', () => {
  it.skipIf(process.platform === 'win32')('a POSIX shell running the capture script prints the PATH between the markers', () => {
    // `$PATH__MOUSSE_PATH__` would be read as one (empty) variable name, losing the PATH and the closing marker.
    for (const shell of ['/bin/bash', '/usr/bin/nu']) {
      const script = shellPathCommand(shell, 'linux').args.at(-1)!
      const output = execFileSync('/bin/sh', ['-c', script], { env: { PATH: '/opt/fnm/bin:/usr/bin:/bin' }, encoding: 'utf8' })
      expect(parseShellPath(output, 'linux')).toEqual(['/opt/fnm/bin', '/usr/bin', '/bin'])
    }
  })

  it('on Windows also reads where Node version managers keep their programs, as the stored environment says now', async () => {
    const command = shellPathCommand('C:\\Windows\\cmd.exe', 'win32')
    expect(command.args.at(-1)).toContain("'FNM_DIR'")
    const output = "__MOUSSE_PATH__C:\\a;C:\\b__MOUSSE_PATH____MOUSSE_VARIABLES__{\"FNM_DIR\":\"C:\\\\scoop\\\\apps\\\\fnm\\\\current\",\"HOME\":\"x\",\"SCOOP\":\"\"}__MOUSSE_VARIABLES__"
    expect(parseShellVariables(output)).toEqual({ FNM_DIR: 'C:\\scoop\\apps\\fnm\\current' })
    expect(parseShellVariables('__MOUSSE_VARIABLES__not json__MOUSSE_VARIABLES__')).toEqual({})
    const result = await captureShellPath({ platform: 'win32', env: {}, run: async () => output, log: () => {} })
    expect(result).toEqual({ entries: ['C:\\a', 'C:\\b'], source: 'windows_registry', variables: { FNM_DIR: 'C:\\scoop\\apps\\fnm\\current' } })
  })
})
