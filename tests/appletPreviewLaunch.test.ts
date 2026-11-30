import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { appletPreviewLaunch } from '../src/mms/applets/preview/AppletPreviewService'

/** How the daemon starts the preview host: the binary it runs on, in preview mode, with no credentials in its environment. */
describe('appletPreviewLaunch', () => {
  const env = { PATH: '/bin', TEMP: '/tmp', ANTHROPIC_API_KEY: 'secret', NODE_OPTIONS: '--require x', MOUSSE_CLI: '1', ELECTRON_RUN_AS_NODE: '1' }
  const host = { electronMain: true, execPath: '/app/Mousse', argv: ['/app/Mousse', '--cli', 'service', 'run'], defaultApp: false, platform: 'win32' as NodeJS.Platform, env }

  it.each([
    ['a packaged daemon', {}, ['--applet-preview-host']],
    ['a development daemon (electron out/cli/index.js service run), with the app\'s script beside its own', { defaultApp: true, argv: ['/dev/electron', '/repo/out/cli/index.js', 'service', 'run'], exists: () => true }, [join('/repo/out', 'main', 'index.js'), '--applet-preview-host']],
    ['a daemon started from the app\'s script (electron out/main/index.js --cli)', { defaultApp: true, argv: ['/dev/electron', '/repo/out/main/index.js', '--cli'] }, ['/repo/out/main/index.js', '--applet-preview-host']],
    ['a daemon on Linux, display or not', { platform: 'linux' as NodeJS.Platform }, ['--applet-preview-host', '--ozone-platform=headless', '--disable-gpu']]
  ])('starts %s\'s own binary in preview mode', (_name, overrides, args) => {
    const launch = appletPreviewLaunch({ ...host, ...overrides })
    expect(launch).toMatchObject({ command: '/app/Mousse', args })
    expect('env' in launch && launch.env).toEqual({ PATH: '/bin', TEMP: '/tmp' })
  })

  it('cannot preview on a daemon that runs on plain Node, or in development before the app is built', () => {
    expect(appletPreviewLaunch({ ...host, electronMain: false })).toEqual({ unavailable: expect.stringMatching(/plain Node.*Publish without it/) })
    expect(appletPreviewLaunch({ ...host, defaultApp: true, argv: ['/dev/electron', '/repo/out/cli/index.js'], exists: () => false })).toEqual({ unavailable: expect.stringMatching(/not built.*Publish without it/) })
  })
})
