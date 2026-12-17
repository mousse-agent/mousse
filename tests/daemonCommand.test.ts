import { describe, expect, it } from 'vitest'
import { LINUX_ELECTRON_DAEMON_JS_FLAGS, stripCliModeArgs } from '../src/cli/cliLaunch'
import { daemonCommand } from '../src/main/mms/daemonCommand'

const host = { command: '/usr/bin/node', argsPrefix: ['/repo/out/cli/index.js'], env: { MOUSSE_DEV: '1' } }

describe('the program the GUI starts the background service with', () => {
  it('is the AppImage file itself on Linux, with the daemon semi-space cap before --cli', () => {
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
      daemonCommand({ execPath: 'C:\\Program Files\\Mousse\\Mousse.exe', platform: 'win32', electron: true, env: {}, host })
    ).toEqual({ command: 'C:\\Program Files\\Mousse\\Mousse.exe', argsPrefix: ['--cli'], env: { MOUSSE_CLI: '1' } })
    // A Linux package that is not an AppImage (a .deb, or an unpacked build) has a stable path already.
    expect(
      daemonCommand({ execPath: '/opt/Mousse/mousse', platform: 'linux', electron: true, env: {}, host })
    ).toEqual({ command: '/opt/Mousse/mousse', argsPrefix: [LINUX_ELECTRON_DAEMON_JS_FLAGS, '--cli'], env: { MOUSSE_CLI: '1' } })
    expect(daemonCommand({ execPath: '/usr/bin/electron', platform: 'linux', electron: true, env: { APPIMAGE: '/x.AppImage' }, host })).toBe(host)
  })

  it('caps the semi-space for a Linux dev Electron daemon host while keeping the dev entry in argv[1]', () => {
    const devElectron = '/repo/node_modules/electron/dist/electron'
    const devHost = {
      command: devElectron,
      argsPrefix: ['/repo/out/main/index.js', '--cli', '--ozone-platform=headless', '--disable-gpu'],
      env: { MOUSSE_CLI: '1' }
    }
    const started = daemonCommand({
      execPath: devElectron,
      platform: 'linux',
      electron: true,
      env: {},
      host: devHost
    })
    expect(started).toEqual({
      command: devElectron,
      argsPrefix: [
        '/repo/out/main/index.js',
        LINUX_ELECTRON_DAEMON_JS_FLAGS,
        '--cli',
        '--ozone-platform=headless',
        '--disable-gpu'
      ],
      env: { MOUSSE_CLI: '1' }
    })
  })

  it.each([
    {
      label: 'non-Linux dev Electron',
      input: {
        execPath: '/repo/Electron',
        platform: 'darwin' as const,
        electron: true,
        env: {},
        host: { command: '/repo/Electron', argsPrefix: ['/repo/out/main/index.js', '--cli'], env: { MOUSSE_CLI: '1' } }
      }
    },
    {
      label: 'different executable (Node host)',
      input: {
        execPath: '/repo/electron',
        platform: 'linux' as const,
        electron: true,
        env: {},
        host: { command: '/usr/bin/node', argsPrefix: ['/repo/out/cli/index.js', '--cli'], env: {} }
      }
    },
    {
      label: 'ELECTRON_RUN_AS_NODE in host env',
      input: {
        execPath: '/repo/electron',
        platform: 'linux' as const,
        electron: true,
        env: {},
        host: { command: '/repo/electron', argsPrefix: ['/repo/out/main/index.js', '--cli'], env: { ELECTRON_RUN_AS_NODE: '1' } }
      }
    },
    {
      label: 'ELECTRON_RUN_AS_NODE in process env',
      input: {
        execPath: '/repo/electron',
        platform: 'linux' as const,
        electron: true,
        env: { ELECTRON_RUN_AS_NODE: '1' },
        host: { command: '/repo/electron', argsPrefix: ['/repo/out/main/index.js', '--cli'], env: { MOUSSE_CLI: '1' } }
      }
    },
    {
      label: 'dev Electron without --cli',
      input: {
        execPath: '/repo/electron',
        platform: 'linux' as const,
        electron: true,
        env: {},
        host: { command: '/repo/electron', argsPrefix: ['/repo/out/main/index.js'], env: {} }
      }
    },
    {
      label: 'dev Electron with existing custom --js-flags=',
      input: {
        execPath: '/repo/electron',
        platform: 'linux' as const,
        electron: true,
        env: {},
        host: {
          command: '/repo/electron',
          argsPrefix: ['/repo/out/main/index.js', '--js-flags=--max-semi-space-size=16', '--cli'],
          env: { MOUSSE_CLI: '1' }
        }
      }
    },
    {
      label: 'dev Electron with existing separate --js-flags',
      input: {
        execPath: '/repo/electron',
        platform: 'linux' as const,
        electron: true,
        env: {},
        host: {
          command: '/repo/electron',
          argsPrefix: ['/repo/out/main/index.js', '--js-flags', '--max-semi-space-size=16', '--cli'],
          env: { MOUSSE_CLI: '1' }
        }
      }
    },
    {
      label: 'non-Electron process',
      input: {
        execPath: '/repo/electron',
        platform: 'linux' as const,
        electron: false,
        env: {},
        host: { command: '/repo/electron', argsPrefix: ['/repo/out/main/index.js', '--cli'], env: {} }
      }
    }
  ])('leaves host untouched for $label', ({ input }) => {
    expect(daemonCommand(input)).toBe(input.host)
  })
})

describe('stripping the daemon semi-space cap from CLI args', () => {
  it.each([
    {
      label: 'strips exact flag before --cli in daemon prefix',
      argv: [LINUX_ELECTRON_DAEMON_JS_FLAGS, '--cli', 'service', 'run', '--home', '/h'],
      expected: ['service', 'run', '--home', '/h']
    },
    {
      label: 'strips exact flag alongside headless switches in daemon prefix',
      argv: ['--ozone-platform=headless', LINUX_ELECTRON_DAEMON_JS_FLAGS, '--cli', 'service', 'run', '--disable-gpu'],
      expected: ['service', 'run']
    },
    {
      label: 'preserves identical user-provided option value after subcommand',
      argv: ['--cli', 'send', '--prompt', LINUX_ELECTRON_DAEMON_JS_FLAGS],
      expected: ['send', '--prompt', LINUX_ELECTRON_DAEMON_JS_FLAGS]
    },
    {
      label: 'preserves identical user-provided value after --',
      argv: [LINUX_ELECTRON_DAEMON_JS_FLAGS, '--cli', 'send', '--', LINUX_ELECTRON_DAEMON_JS_FLAGS],
      expected: ['send', '--', LINUX_ELECTRON_DAEMON_JS_FLAGS]
    },
    {
      label: 'preserves identical value when --cli is not in the prefix',
      argv: [LINUX_ELECTRON_DAEMON_JS_FLAGS, 'send', 'hello'],
      expected: [LINUX_ELECTRON_DAEMON_JS_FLAGS, 'send', 'hello']
    },
    {
      label: 'preserves a custom --js-flags value even in the prefix',
      argv: ['--js-flags=--max-semi-space-size=16', '--cli', 'service', 'run'],
      expected: ['--js-flags=--max-semi-space-size=16', 'service', 'run']
    }
  ])('$label', ({ argv, expected }) => {
    expect(stripCliModeArgs(argv)).toEqual(expected)
  })
})
