/**
 * Linux AppImage install: `$MOUSSE_HOME/bin/mousse-cli` and `mousse-helper`, which another computer's SSH session
 * runs, must name the AppImage file (`$APPIMAGE`), never the runtime's private `/tmp/.mount_*` (`$APPDIR`), which goes
 * away when the service that wrote them exits. An AppImage update that renames the file points them at the new one.
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { cliCommand, helperCommand, SshRemote } from '../../src/mms/netEngine/ssh/remote'
import { retargetLaunchers, shLauncherText } from '../../src/mms/netEngine/ssh/launcherShims'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mousse-appimage-launchers-'))
  cleanups.push(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function setEnv(values: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(values)) {
    const saved = process.env[name]
    cleanups.push(() => {
      if (saved === undefined) delete process.env[name]
      else process.env[name] = saved
    })
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

const FILE = '/home/u/Applications/Mousse-1.2.3.AppImage'
const MOUNT = '/tmp/.mount_MousseqqxlX3'
const IN_MOUNT = `${MOUNT}/mousse`
const HELPER = `${MOUNT}/resources/net-helper/mousse-helper`

describe('the CLI and helper commands the launchers run', () => {
  const exists = (path: string) => path === FILE || path.startsWith(`${MOUNT}/`)
  const helper = () => HELPER

  it.each([
    ['an AppImage install: the AppImage file', { APPIMAGE: FILE, APPDIR: MOUNT }, IN_MOUNT, [FILE, '--cli'], [FILE, '--net-helper']],
    ['APPDIR given with a trailing slash', { APPIMAGE: FILE, APPDIR: `${MOUNT}/` }, IN_MOUNT, [FILE, '--cli'], [FILE, '--net-helper']],
    // An editor packaged as an AppImage passes its own APPIMAGE and APPDIR to what it starts.
    ["another AppImage app's variables: the paths beside this binary", { APPIMAGE: '/opt/Editor.AppImage', APPDIR: '/tmp/.mount_Editor1' }, '/opt/Mousse/mousse', ['/opt/Mousse/mousse-cli'], [HELPER]],
    ['no APPDIR', { APPIMAGE: FILE }, IN_MOUNT, [`${MOUNT}/mousse-cli`], [HELPER]],
    ['a relative APPIMAGE', { APPIMAGE: 'Mousse.AppImage', APPDIR: MOUNT }, IN_MOUNT, [`${MOUNT}/mousse-cli`], [HELPER]],
    ['an unpacked install', {}, '/opt/Mousse/mousse', ['/opt/Mousse/mousse-cli'], [HELPER]]
  ] as const)('%s', (_name, env, execPath, cli, helperRun) => {
    expect(cliCommand(env, execPath, 'linux', (path) => exists(path) || path.startsWith('/opt/Mousse/'))).toEqual(cli)
    expect(helperCommand(env, execPath, 'linux', exists, helper)).toEqual(helperRun)
  })

  it('names the mount when the AppImage file is gone, and nothing for a build without a helper', () => {
    const env = { APPIMAGE: FILE, APPDIR: MOUNT }
    const noFile = (path: string) => path !== FILE && exists(path)
    expect(cliCommand(env, IN_MOUNT, 'linux', noFile)).toEqual([`${MOUNT}/mousse-cli`])
    expect(helperCommand(env, IN_MOUNT, 'linux', exists, () => undefined)).toBeUndefined()
  })

  it('only Linux uses the AppImage file; MOUSSE_NET_ENGINE_CLI still wins', () => {
    const env = { APPIMAGE: FILE, APPDIR: MOUNT }
    expect(cliCommand(env, IN_MOUNT, 'darwin', () => true)).not.toContain(FILE)
    expect(helperCommand(env, IN_MOUNT, 'darwin', () => true, helper)).toEqual([HELPER])
    expect(cliCommand({ ...env, MOUSSE_NET_ENGINE_CLI: 'node /m/out/cli/index.js' }, IN_MOUNT, 'linux', exists)).toEqual([
      'node',
      '/m/out/cli/index.js'
    ])
  })
})

describe.runIf(process.platform === 'linux')('the launchers written on an AppImage install', () => {
  /** A stand-in AppImage file: prints the arguments and MOUSSE_HOME it got, and exits 7. */
  function stubAppImage(path: string): void {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, '#!/bin/sh\nprintf "%s\\n" "MOUSSE_HOME=$MOUSSE_HOME" "$@"\nexit 7\n')
    chmodSync(path, 0o755)
  }

  function remote(home: string): SshRemote {
    return new SshRemote({
      home,
      profiles: () => [],
      engine: async () => {
        throw new Error('unused')
      },
      createProfile: async () => '',
      startsAtLogin: () => false
    })
  }

  it('run the AppImage file with the session arguments, never a path in the mount', () => {
    const root = tempRoot()
    const home = join(root, "it's home")
    const appImage = join(root, 'Applications', 'Mousse 1.2.3.AppImage')
    stubAppImage(appImage)
    const helper = join(root, 'helper')
    writeFileSync(helper, '')
    // This test's own runtime plays the binary in the mount.
    setEnv({ APPIMAGE: appImage, APPDIR: dirname(process.execPath), MOUSSE_NET_HELPER: helper, MOUSSE_NET_ENGINE_CLI: undefined })
    remote(home).writeLaunchers()

    const cli = join(home, 'bin', 'mousse-cli')
    const helperLauncher = join(home, 'bin', 'mousse-helper')
    expect(readFileSync(cli, 'utf8')).toBe(shLauncherText(home, [appImage, '--cli']))
    expect(readFileSync(helperLauncher, 'utf8')).toBe(shLauncherText(home, [appImage, '--net-helper']))
    for (const path of [cli, helperLauncher]) expect(readFileSync(path, 'utf8')).not.toContain(dirname(process.execPath))

    // An SSH session runs them from a shell with nothing of the app's environment.
    const run = (path: string, args: string[]) =>
      spawnSync(path, args, { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } })
    const version = run(cli, ['--json', '--version'])
    expect(version.status).toBe(7)
    expect(version.stdout.split('\n')).toEqual([`MOUSSE_HOME=${home}`, '--cli', '--json', '--version', ''])
    const pipe = run(helperLauncher, ['pipe', '--profile', 'abc def'])
    expect(pipe.status).toBe(7)
    expect(pipe.stdout.split('\n')).toEqual([`MOUSSE_HOME=${home}`, '--net-helper', 'pipe', '--profile', 'abc def', ''])
  })

  it('point at the new file when an update renames the AppImage, and leave other launchers alone', () => {
    const root = tempRoot()
    const home = join(root, 'home')
    const before = join(root, 'Mousse-1.2.3.AppImage')
    // `$'`, `$&` and `$$` are replacement patterns to String.replace with a string; a quote becomes `'\''`.
    const after = join(root, "Mousse-1.2.4 a$'b $& $$.AppImage")
    stubAppImage(after)
    mkdirSync(join(home, 'bin'), { recursive: true })
    const cli = join(home, 'bin', 'mousse-cli')
    const helper = join(home, 'bin', 'mousse-helper')
    writeFileSync(cli, shLauncherText(home, [before, '--cli']))
    // Written by an unpacked install: not this AppImage's.
    const other = shLauncherText(home, ['/opt/Mousse/resources/net-helper/mousse-helper'])
    writeFileSync(helper, other)

    retargetLaunchers(home, before, after)
    expect(readFileSync(cli, 'utf8')).toBe(shLauncherText(home, [after, '--cli']))
    expect(readFileSync(helper, 'utf8')).toBe(other)
    const version = spawnSync(cli, ['--version'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } })
    expect(version.stdout.split('\n')).toEqual([`MOUSSE_HOME=${home}`, '--cli', '--version', ''])

    // A launcher left with the right text but not runnable (a write cut short) is made runnable when the service
    // writes the launchers again.
    chmodSync(cli, 0o600)
    setEnv({ APPIMAGE: after, APPDIR: dirname(process.execPath), MOUSSE_NET_ENGINE_CLI: undefined })
    remote(home).writeLaunchers()
    expect(readFileSync(cli, 'utf8')).toBe(shLauncherText(home, [after, '--cli']))
    expect(statSync(cli).mode & 0o777).toBe(0o700)

    // No launchers yet: nothing to do.
    expect(() => retargetLaunchers(join(root, 'none'), before, after)).not.toThrow()
  })
})
