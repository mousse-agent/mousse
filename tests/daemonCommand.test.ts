import { describe, expect, it } from 'vitest'
import { LINUX_ELECTRON_DAEMON_JS_FLAGS, stripCliModeArgs } from '../src/cli/cliLaunch'
import { daemonCommand } from '../src/main/mms/daemonCommand'

const host = { command: '/usr/bin/node', argsPrefix: ['/repo/out/cli/index.js'], env: { MOUSSE_DEV: '1' } }

describe('the program the GUI starts the background service with', () => {
  it('is the AppImage file itself on Linux, with the daemon size flag before --cli', () => {
    const started = daemonCommand({
      execPath: '/tmp/.mount_MousseAbc/mousse',
      platform: 'linux',
      electron: true,
      env: { APPIMAGE: '/home/u/Applications/Mousse.AppImage', APPDIR: '/tmp/.mount_MousseAbc', ARGV0: 'Mousse', OWD: '/home/u', HOME: '/home/u' },
      host
    })
    expect(started).toEqual({
      command: '/home/u/Applications/Mousse.AppImage',
      argsPrefix: [LINUX_ELECTRON_DAEMON_JS_FLAGS, '--cli'],
      env: { HOME: '/home/u', MOUSSE_CLI: '1' }
    })
  })

  it('does not hand the service the window\'s mount in PATH, which is dead once the window quits', () => {
    const started = daemonCommand({
      execPath: '/tmp/.mount_MousseAbc/mousse',
      platform: 'linux',
      electron: true,
      env: {
        APPIMAGE: '/home/u/Applications/Mousse.AppImage',
        APPDIR: '/tmp/.mount_MousseAbc',
        PATH: '/tmp/.mount_MousseAbc:/tmp/.mount_MousseAbc/usr/sbin:/usr/bin:/bin',
        LD_LIBRARY_PATH: '/tmp/.mount_MousseAbc/usr/lib'
      },
      host
    })
    expect(started.env).toEqual({ PATH: '/usr/bin:/bin', MOUSSE_CLI: '1' })
  })

  it('is the app\'s own executable elsewhere, and the CLI host when not packaged', () => {
    expect(
      daemonCommand({ execPath: '/Applications/Mousse.app/Contents/MacOS/Mousse', platform: 'darwin', electron: true, env: { HOME: '/Users/u' }, host })
    ).toEqual({ command: '/Applications/Mousse.app/Contents/MacOS/Mousse', argsPrefix: ['--cli'], env: { HOME: '/Users/u', MOUSSE_CLI: '1' } })
    expect(
      daemonCommand({ execPath: 'C:/Program Files/Mousse/Mousse.exe', platform: 'win32', electron: true, env: {}, host })
    ).toEqual({ command: 'C:/Program Files/Mousse/Mousse.exe', argsPrefix: ['--cli'], env: { MOUSSE_CLI: '1' } })
    // A Linux package that is not an AppImage (a .deb, or an unpacked build) has a stable path already.
    expect(
      daemonCommand({ execPath: '/opt/Mousse/mousse', platform: 'linux', electron: true, env: {}, host })
    ).toEqual({ command: '/opt/Mousse/mousse', argsPrefix: [LINUX_ELECTRON_DAEMON_JS_FLAGS, '--cli'], env: { MOUSSE_CLI: '1' } })
    expect(daemonCommand({ execPath: '/usr/bin/electron', platform: 'linux', electron: true, env: { APPIMAGE: '/x.AppImage' }, host })).toBe(host)
  })

  const entry = '/repo/out/main/index.js'
  const devHost = { command: '/repo/electron', argsPrefix: [entry, '--cli'], env: {} }
  const dev = { execPath: devHost.command, platform: 'linux' as const, electron: true, env: {}, host: devHost }

  it('keeps the dev entry first and passes only the service arguments on to the parser', () => {
    const argsPrefix = [entry, '--cli', '--ozone-platform=headless', '--disable-gpu']
    const started = daemonCommand({ ...dev, host: { ...devHost, argsPrefix } })
    expect(started.argsPrefix).toEqual([entry, '--js-flags=--optimize-for-size', ...argsPrefix.slice(1)])
    const args = ['service', 'run', '--home', '/h']
    expect(stripCliModeArgs([...started.argsPrefix.slice(1), ...args])).toEqual(args)
  })

  const asNode = { ELECTRON_RUN_AS_NODE: '1' }
  it.each([
    { label: 'macOS', platform: 'darwin' as const },
    { label: 'plain Node', electron: false },
    { label: 'Node host', host: { ...devHost, command: '/usr/bin/node' } },
    { label: 'Node mode in host', host: { ...devHost, env: asNode } },
    { label: 'Node mode in process', env: asNode },
    { label: 'missing CLI mode', host: { ...devHost, argsPrefix: [entry] } },
    { label: 'literal --cli', host: { ...devHost, argsPrefix: [entry, '--', '--cli'] } },
    { label: 'custom flags', host: { ...devHost, argsPrefix: [entry, '--js-flags=--jitless', '--cli'] } },
    { label: 'separate flags', host: { ...devHost, argsPrefix: [entry, '--js-flags', '--jitless', '--cli'] } }
  ])('preserves the host for $label', ({ label: _label, ...overrides }) => {
    const input = { ...dev, ...overrides }
    expect(daemonCommand(input)).toBe(input.host)
  })
})

describe('the Linux daemon size flag', () => {
  const flag = LINUX_ELECTRON_DAEMON_JS_FLAGS
  it('keeps prompt values and custom flags intact', () => {
    expect(stripCliModeArgs(['--cli', 'send', '--prompt', flag])).toEqual(['send', '--prompt', flag])
    expect(stripCliModeArgs([flag, '--cli', 'send', '--', flag])).toEqual(['send', '--', flag])
    expect(stripCliModeArgs([flag, 'send'])).toEqual([flag, 'send'])
    expect(stripCliModeArgs(['--js-flags=--jitless', '--cli', 'service'])).toEqual(['--js-flags=--jitless', 'service'])
  })
})
