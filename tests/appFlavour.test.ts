/**
 * Mousse localstaging is a second app beside Mousse on one computer (src/shared/appFlavour.ts). These tests hold
 * the separation: the flavour is decided before anything else in the main entry, an installed app's own
 * package.json decides it, localstaging never opens the normal home or data folder, and every name two apps
 * would fight over (home, keychain item, service names, `mousse://`, webhook port, computer name, updater) is its own.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getVersion: () => '0.3.1', isPackaged: true, getPath: () => '/tmp', on: vi.fn(), removeListener: vi.fn(), quit: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { removeHandler: vi.fn(), handle: vi.fn() },
  nativeImage: { createFromPath: vi.fn() }
}))

import {
  APP_FLAVOURS,
  AppFlavourRefused,
  applyAppFlavour,
  assertFlavourHome,
  currentAppFlavour,
  installedAppFlavour,
  isNormalMousseHome,
  parseAppFlavour
} from '../src/shared/appFlavour'

const HOME = '/home/aen'
const LOCAL = APP_FLAVOURS.localstaging

/** An installed app (Electron's `app`) whose package.json carries `mousseFlavour`, or none. */
function installedApp(mousseFlavour?: string, isPackaged = true) {
  const dir = mkdtempSync(join(tmpdir(), 'app-flavour-'))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mousse', main: './out/main/index.js', ...(mousseFlavour ? { mousseFlavour } : {}) }))
  return { name: 'mousse', isPackaged, getAppPath: () => dir }
}

describe('applyAppFlavour', () => {
  it('an installed localstaging app takes its own home, turns updates off and names itself before ready', () => {
    const env: NodeJS.ProcessEnv = {}
    const app = installedApp('localstaging')
    const flavour = applyAppFlavour({ env, app, homedir: HOME, accountHomedir: HOME, appData: '/home/aen/.config', platform: 'linux' })

    expect(flavour.id).toBe('localstaging')
    expect(env).toMatchObject({ MOUSSE_FLAVOUR: 'localstaging', MOUSSE_HOME: '/home/aen/.mousse-localstaging', MOUSSE_DISABLE_UPDATES: '1' })
    expect(app.name).toBe('mousse-localstaging')
  })

  it('an installed Mousse stays Mousse when it inherits MOUSSE_FLAVOUR from a localstaging shell', () => {
    const env: NodeJS.ProcessEnv = { MOUSSE_FLAVOUR: 'localstaging', MOUSSE_HOME: '/home/aen/.mousse' }
    const app = installedApp()
    expect(applyAppFlavour({ env, app, homedir: HOME, platform: 'linux' }).id).toBe('mousse')
    expect(env.MOUSSE_FLAVOUR).toBe('mousse')
    expect(env.MOUSSE_DISABLE_UPDATES).toBeUndefined()
    expect(app.name).toBe('mousse')
  })

  it('a development run reads MOUSSE_FLAVOUR and keeps a home it was given', () => {
    const env: NodeJS.ProcessEnv = { MOUSSE_FLAVOUR: 'localstaging', MOUSSE_HOME: '/var/tmp/ls-home' }
    expect(applyAppFlavour({ env, app: installedApp(undefined, false), homedir: HOME, accountHomedir: HOME, platform: 'linux' }).id).toBe('localstaging')
    expect(env.MOUSSE_HOME).toBe('/var/tmp/ls-home')
  })

  it.each([
    ['through $HOME', { homedir: HOME, accountHomedir: '/home/other' }, '/home/aen/.mousse'],
    ['through the user database when $HOME was changed', { homedir: '/var/tmp/scratch', accountHomedir: HOME }, '/home/aen/.mousse/'],
    ['on Windows, in another case', { homedir: 'C:\\Users\\Aen', accountHomedir: 'C:\\Users\\Aen', platform: 'win32' as const }, 'c:\\users\\aen\\.MOUSSE']
  ])('localstaging refuses the normal Mousse home %s', (_label, check, home) => {
    const env: NodeJS.ProcessEnv = { MOUSSE_HOME: home }
    expect(() => applyAppFlavour({ env, app: installedApp('localstaging'), platform: 'linux', ...check })).toThrow(AppFlavourRefused)
  })

  it("localstaging refuses the normal app's Electron data folder", () => {
    const env: NodeJS.ProcessEnv = { MOUSSE_ELECTRON_USER_DATA: '/home/aen/.config/mousse' }
    expect(() => applyAppFlavour({ env, app: installedApp('localstaging'), homedir: HOME, accountHomedir: HOME, appData: '/home/aen/.config', platform: 'linux' }))
      .toThrow(/normal Mousse data folder/)
  })

  it('an unknown flavour is refused instead of read as the normal app', () => {
    expect(() => parseAppFlavour('staging')).toThrow(AppFlavourRefused)
    expect(() => applyAppFlavour({ env: {}, app: installedApp('Localstaging') })).toThrow(AppFlavourRefused)
  })

  it("an installed app's flavour comes from its own package.json, whatever the environment says", () => {
    expect(installedAppFlavour(installedApp('localstaging'))).toBe('localstaging')
    expect(installedAppFlavour(installedApp())).toBe('mousse')
    expect(installedAppFlavour(installedApp('localstaging', false))).toBeUndefined()
    expect(installedAppFlavour(undefined)).toBeUndefined()
  })
})

describe('homes', () => {
  it('only localstaging refuses the normal home', () => {
    expect(isNormalMousseHome('/home/aen/.mousse', { homedir: HOME, accountHomedir: HOME, platform: 'linux' })).toBe(true)
    expect(isNormalMousseHome('/home/aen/.mousse-localstaging', { homedir: HOME, accountHomedir: HOME, platform: 'linux' })).toBe(false)
    expect(() => assertFlavourHome('/home/aen/.mousse', APP_FLAVOURS.mousse, { homedir: HOME })).not.toThrow()
    expect(() => assertFlavourHome('/home/aen/.mousse', LOCAL, { homedir: HOME })).toThrow(AppFlavourRefused)
  })
})

describe('the main entry', () => {
  it('decides the flavour in its first import, before any other module of the app runs', () => {
    const source = readFileSync(join(__dirname, '../src/main/index.ts'), 'utf8')
    const firstImport = source.split('\n').find((line) => line.startsWith('import '))
    expect(firstImport).toBe("import './appFlavourBootstrap'")
  })
})

describe('names two apps on one computer would share', () => {
  const original = process.env.MOUSSE_FLAVOUR
  afterEach(() => {
    if (original === undefined) delete process.env.MOUSSE_FLAVOUR
    else process.env.MOUSSE_FLAVOUR = original
    vi.resetModules()
  })

  async function loadAs(flavour: 'mousse' | 'localstaging') {
    process.env.MOUSSE_FLAVOUR = flavour
    vi.resetModules()
    const [systemd, macos, windows, codec, config, pairLink, computerName, cliPaths, desktopUpdates, selfInstall] = await Promise.all([
      import('../src/mms/startup/linuxSystemd'),
      import('../src/mms/startup/macos'),
      import('../src/mms/startup/windows'),
      import('../src/mms/providers/secretCodec'),
      import('../src/mms/config/types'),
      import('../src/main/pairLink'),
      import('../src/mms/computerName'),
      import('../src/cli/paths'),
      import('../src/main/updates'),
      import('../src/mms/updates/selfInstall')
    ])
    return {
      systemd: systemd.SYSTEMD_SERVICE_NAME,
      launchd: macos.MACOS_LABEL,
      windowsTask: windows.WINDOWS_TASK_NAME,
      runValue: windows.WINDOWS_REGISTRY_VALUE,
      keychain: codec.MAC_KEYCHAIN_NAME,
      webhookPort: config.DEFAULT_SCHEDULED_WEBHOOK_PORT,
      scheme: pairLink.shouldRegisterMousseScheme({ packaged: true, env: process.env }),
      computer: computerName.chooseComputerName({ platform: 'linux', env: process.env, hostname: 'animatrix-k', lookup: null }),
      computerNow: computerName.computerNameNow(() => 'animatrix-k.local'),
      cliPaths,
      desktopUpdates: desktopUpdates.updatesDisabledReason(process.env, () => true),
      selfInstall: selfInstall.detectSelfInstall({ env: process.env, packaged: true, platform: 'linux', execPath: '/x/mousse', version: '0.3.1', arch: 'x64' })
    }
  }

  it('Mousse keeps the names it has always had', async () => {
    const names = await loadAs('mousse')
    expect(names).toMatchObject({
      systemd: 'mousse-mms',
      launchd: 'com.ryspa.mousse.mms',
      windowsTask: 'MousseMMS',
      runValue: 'MousseMMS',
      keychain: 'Mousse',
      webhookPort: 18790,
      scheme: true,
      computer: 'animatrix-k',
      computerNow: 'animatrix-k'
    })
  })

  it('localstaging has its own service, keychain item, webhook port and computer name, and no mousse:// handler or updater', async () => {
    const names = await loadAs('localstaging')
    expect(names).toMatchObject({
      systemd: 'mousse-localstaging-mms',
      launchd: 'com.ryspa.mousse.localstaging.mms',
      windowsTask: 'MousseLocalstagingMMS',
      runValue: 'MousseLocalstagingMMS',
      keychain: 'Mousse localstaging',
      webhookPort: 18890,
      scheme: false,
      computer: 'animatrix-k localstaging',
      computerNow: 'animatrix-k localstaging',
      desktopUpdates: LOCAL.updatesOffReason
    })
    expect(names.selfInstall).toEqual({ ok: false, reason: LOCAL.updatesOffReason })
    expect(currentAppFlavour().displayName).toBe('Mousse localstaging')
  })

  it("localstaging's CLI takes its own home and refuses --home ~/.mousse", async () => {
    const { cliPaths } = await loadAs('localstaging')
    const saved = process.env.MOUSSE_HOME
    delete process.env.MOUSSE_HOME
    try {
      expect(cliPaths.resolveMousseHome()).toMatch(/[\\/]\.mousse-localstaging$/)
      expect(() => cliPaths.resolveMousseHome(join(require('node:os').homedir(), '.mousse'))).toThrow(/never opens/)
      expect(process.env.MOUSSE_HOME).toBeUndefined()
    } finally {
      if (saved === undefined) delete process.env.MOUSSE_HOME
      else process.env.MOUSSE_HOME = saved
    }
  })
})
