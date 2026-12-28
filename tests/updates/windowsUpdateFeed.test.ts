import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request as httpRequest, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { AppUpdater } from 'electron-updater'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { feedToYaml } from '../../scripts/mac-update-feed.mjs'
import { releaseWindowsFeed } from '../../scripts/windows-update-feed.mjs'
import { requireArm64Installer } from '../../src/main/updates/electronUpdaterAdapters'

const require = createRequire(import.meta.url)
const { NsisUpdater } = require('electron-updater/out/NsisUpdater.js') as { NsisUpdater: new (options: unknown, app: unknown) => AppUpdater }
const { ElectronHttpExecutor } = require('electron-updater/out/electronHttpExecutor.js') as { ElectronHttpExecutor: new () => object }

const version = '0.3.2-nightly.20261228.430'
const x64Name = `Mousse.Setup.${version}.exe`
const arm64Name = `Mousse.Setup.${version}-arm64.exe`
const sha512 = (content: string) => createHash('sha512').update(content).digest('base64')

/** A feed as electron-builder writes it for the one installer of a build. */
const built = (url: string, content: string, overrides: Record<string, unknown> = {}) => ({
  version,
  files: [{ url, sha512: sha512(content), size: content.length }],
  path: url,
  sha512: sha512(content),
  releaseDate: '2026-12-28T01:09:31.643Z',
  ...overrides
})
const x64 = built(x64Name, 'x64 setup')
const arm64 = built(arm64Name, 'arm64 setup')
const both = feedToYaml(releaseWindowsFeed(x64, arm64))
const x64Only = feedToYaml(releaseWindowsFeed(x64))

describe('the Windows update feed, read by electron-updater itself', () => {
  const realArch = Object.getOwnPropertyDescriptor(process, 'arch')!
  let dir: string
  let server: Server
  let served: Record<string, string>

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mousse-win-feed-'))
    served = { [x64Name]: 'x64 setup', [arm64Name]: 'arm64 setup' }
    server = createServer((request, response) => {
      const body = served[basename(new URL(request.url!, 'http://localhost').pathname)]
      response.writeHead(body === undefined ? 404 : 200).end(body)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  })
  afterEach(async () => {
    Object.defineProperty(process, 'arch', realArch)
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  })

  /** An installed Mousse of `arch`: electron-updater's NsisUpdater with its real provider, download and cache. */
  function installed(arch: 'x64' | 'arm64'): AppUpdater {
    Object.defineProperty(process, 'arch', { ...realArch, value: arch })
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
    const appUpdateConfigPath = join(dir, 'app-update.yml')
    writeFileSync(appUpdateConfigPath, `provider: generic\nurl: ${url}\nupdaterCacheDirName: mousse-updater\n`)
    const app = {
      version: '0.3.1-nightly.20261228.426', name: 'mousse', isPackaged: true, appUpdateConfigPath,
      userDataPath: dir, baseCachePath: dir, whenReady: async () => undefined, onQuit: () => undefined
    }
    const updater = new NsisUpdater(null, app)
    // electron-updater's own requests and hash check, over Node's sockets instead of Electron's. The platform decides
    // the feed's name; no differential download of these tiny files.
    Object.assign(updater, { httpExecutor: Object.assign(new ElectronHttpExecutor(), { createRequest: httpRequest }), _testOnlyOptions: { platform: 'win32', isUseDifferentialDownload: false } })
    updater.setFeedURL({ provider: 'generic', url, channel: 'nightly' })
    Object.assign(updater, { autoDownload: false, autoInstallOnAppQuit: false, logger: null })
    updater.on('error', () => undefined)
    return updater
  }
  const offered = async (updater: AppUpdater) => (await updater.checkForUpdates())!.isUpdateAvailable
  const download = async (updater: AppUpdater) => {
    expect(await offered(updater)).toBe(true)
    const [file] = await updater.downloadUpdate()
    return [basename(file!), readFileSync(file!, 'utf8')]
  }

  it.each([
    ['x64', both, [x64Name, 'x64 setup']],
    ['arm64', both, [arm64Name, 'arm64 setup']],
    ['x64', x64Only, [x64Name, 'x64 setup']],
    // The bug: versions without requireArm64Installer turn into the x64 app when the feed names only that.
    ['arm64', x64Only, [x64Name, 'x64 setup']]
  ] as const)('an installed %s version downloads the right installer (case %#)', async (arch, feed, expected) => {
    served['nightly.yml'] = feed
    expect(await download(installed(arch))).toEqual(expected)
  })

  it('Mousse on arm64 is not offered a release without its installer, and takes it once the feed has it', async () => {
    const updater = installed('arm64')
    requireArm64Installer(updater)
    served['nightly.yml'] = x64Only
    expect(await offered(updater)).toBe(false)
    served['nightly.yml'] = both
    expect(await download(updater)).toEqual([arm64Name, 'arm64 setup'])
  })

  it('the arm64 check keeps electron-updater\'s own check of the Windows version', async () => {
    const updater = installed('arm64')
    requireArm64Installer(updater)
    served['nightly.yml'] = `${both}minimumSystemVersion: 99.0.0\n`
    expect(await offered(updater)).toBe(false)
  })

  it('an x64 installer of the same version left in the download folder is not installed on arm64', async () => {
    const pending = join(dir, 'mousse-updater', 'pending')
    mkdirSync(pending, { recursive: true })
    writeFileSync(join(pending, x64Name), 'x64 setup')
    writeFileSync(join(pending, 'update-info.json'), JSON.stringify({ fileName: x64Name, sha512: sha512('x64 setup'), isAdminRightsRequired: false }))
    served['nightly.yml'] = both
    expect(await download(installed('arm64'))).toEqual([arm64Name, 'arm64 setup'])
  })

  it('an arm64 installer that does not match the feed is refused, and a good one downloads after', async () => {
    served['nightly.yml'] = both
    served[arm64Name] = 'arm64 SETUP'
    const updater = installed('arm64')
    await expect(download(updater)).rejects.toThrow(/sha512 checksum mismatch/)
    served[arm64Name] = 'arm64 setup'
    expect(await download(updater)).toEqual([arm64Name, 'arm64 setup'])
  })
})

it.each([
  ['the x64 build is the arm64 one, which x64 computers would download', arm64, undefined, `not ${x64Name}`],
  ['the arm64 build is not named arm64', x64, x64, `not ${arm64Name}`],
  ['the builds are of two versions', x64, built(arm64Name, 'a', { version: '0.3.2' }), 'and 0.3.2'],
  ['a file has no hash', x64, built(arm64Name, 'a', { files: [{ url: arm64Name, size: 1 }] }), 'no hash or size'],
  ['a build names no file', built(x64Name, 'x', { files: [] }), arm64, 'names nothing']
])('no Windows feed is written when %s', (_name, first, second, message) => {
  expect(() => releaseWindowsFeed(first, second)).toThrow(message)
})
