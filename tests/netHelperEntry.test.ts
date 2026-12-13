/**
 * `<AppImage> --net-helper <args>` (what `$MOUSSE_HOME/bin/mousse-helper` runs on a Linux AppImage install): the app
 * becomes its network helper with the arguments after the switch, or exits 1 saying why.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { netHelperArgs, startNetHelperInstead } from '../src/main/netHelperEntry'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('netHelperArgs', () => {
  it.each([
    ['packaged', ['/tmp/.mount_X/mousse', '--net-helper', 'pipe', '--profile', 'abc'], 1, ['pipe', '--profile', 'abc']],
    ["AppRun's --no-sandbox first", ['/tmp/.mount_X/mousse', '--no-sandbox', '--net-helper', 'pipe'], 1, ['pipe']],
    ['no arguments', ['/tmp/.mount_X/mousse', '--net-helper'], 1, []],
    ['a development run', ['/x/electron', '/x/out/main/index.js', '--net-helper', '--version'], 2, ['--version']],
    ['not given', ['/tmp/.mount_X/mousse', '--cli', '--version'], 1, undefined],
    // A CLI argument that happens to be the switch is not this.
    ['after a CLI argument', ['/tmp/.mount_X/mousse', '--cli', 'run', '--net-helper'], 1, undefined],
    ['the app path of a development run', ['/x/electron', '--net-helper', 'pipe'], 2, undefined]
  ] as const)('%s', (_name, argv, first, args) => {
    expect(netHelperArgs(argv, first)).toEqual(args)
  })
})

describe('startNetHelperInstead', () => {
  const argv = ['/tmp/.mount_X/mousse', '--no-sandbox', '--net-helper', 'pipe', '--profile', 'abc']
  const env = { HOME: '/home/u' }
  const helper = () => '/tmp/.mount_X/resources/net-helper/mousse-helper'

  it('becomes the helper with the arguments after the switch, in the same environment', () => {
    const app = { exit: vi.fn() }
    const execve = vi.fn((() => {
      throw new Error('stop')
    }) as (file: string, args: string[], env: NodeJS.ProcessEnv) => never)
    vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    startNetHelperInstead(app, 'linux', argv, env, helper, execve, () => undefined, 1)
    expect(execve).toHaveBeenCalledWith(helper(), [helper(), 'pipe', '--profile', 'abc'], env)
  })

  it('does nothing without the switch, or off Linux', () => {
    const app = { exit: vi.fn() }
    const execve = vi.fn()
    expect(startNetHelperInstead(app, 'linux', ['/m/mousse', '--cli', '--version'], env, helper, execve as never, () => undefined, 1)).toBe(false)
    expect(startNetHelperInstead(app, 'darwin', argv, env, helper, execve as never, () => undefined, 1)).toBe(false)
    expect(execve).not.toHaveBeenCalled()
    expect(app.exit).not.toHaveBeenCalled()
  })

  it.each([
    ['no helper in this build', () => undefined, () => undefined, true, /no network helper/],
    ['the helper cannot run', helper, () => { throw new Error('EACCES: permission denied') }, true, /EACCES/],
    ['no execve in this runtime', helper, () => undefined, false, /cannot start a program/]
  ] as const)('%s: exits 1 and says why, without calling execve', (_name, find, canExecute, hasExecve, message) => {
    const app = { exit: vi.fn() }
    const execve = vi.fn()
    const written: string[] = []
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => (written.push(String(chunk)), true))
    expect(startNetHelperInstead(app, 'linux', argv, env, find, hasExecve ? (execve as never) : null, canExecute, 1)).toBe(true)
    expect(execve).not.toHaveBeenCalled()
    expect(app.exit).toHaveBeenCalledWith(1)
    expect(written.join('')).toMatch(message)
  })
})
