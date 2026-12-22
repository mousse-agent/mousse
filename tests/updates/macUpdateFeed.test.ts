// js-yaml is the parser electron-updater reads feeds with.
import { load } from 'js-yaml'
import os from 'node:os'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { feedToYaml, releaseMacFeed } from '../../scripts/mac-update-feed.mjs'

const require = createRequire(import.meta.url)
const zip = 'Mousse-0.1.6-nightly.20261201.170-arm64-mac.zip'

/** A feed as electron-builder writes it for the arm64 dmg and zip. */
const feed = (overrides: Record<string, unknown> = {}) => ({
  version: '0.1.6-nightly.20261201.170',
  files: [
    { url: zip, sha512: 'zip==', size: 200, blockMapSize: 20 },
    { url: 'Mousse-0.1.6-nightly.20261201.170-arm64.dmg', sha512: 'dmg==', size: 300 }
  ],
  path: zip,
  sha512: 'zip==',
  releaseDate: '2026-12-01T03:05:00.000Z',
  ...overrides
})
const published = () => load(feedToYaml(releaseMacFeed(feed()))) as ReturnType<typeof feed>

/** The zip electron-updater's own MacUpdater picks, as `doDownloadUpdate` does in installed copies. */
const { MacUpdater } = require('electron-updater/out/MacUpdater.js') as {
  MacUpdater: { filterFilesForArch(files: unknown[], isArm64Mac: boolean): unknown[] }
}
const { findFile } = require('electron-updater/out/providers/Provider.js') as {
  findFile(files: unknown[], extension: string, not: string[]): { info: { url: string } }
}
const picks = (arm64Mac: boolean) => {
  const files = published().files.map((info) => ({ url: new URL(info.url, 'https://example.test/'), info }))
  return findFile(MacUpdater.filterFilesForArch(files, arm64Mac), 'zip', ['pkg', 'dmg']).info.url
}

describe('the macOS update feed a release carries', () => {
  it('keeps what the build wrote, with the oldest macOS it runs on', () => {
    expect(published()).toEqual({ ...feed(), minimumSystemVersion: '22.0.0' })
  })

  it('gives an Apple silicon Mac its zip, also when the Intel app runs there under Rosetta', () => {
    expect(picks(true)).toBe(zip)
  })

  it('never gives an Intel Mac the Apple silicon zip', () => {
    expect(() => picks(false)).toThrow(expect.objectContaining({ code: 'ERR_UPDATER_NO_FILES_PROVIDED' }))
  })

  it.each([
    ['it has no zip', feed({ files: [feed().files[1]] }), 'has 0 zips'],
    ['a file is not named arm64, so an Intel Mac would take it', feed({ files: [{ url: 'Mousse-1-mac.zip', sha512: 'x', size: 1 }] }), 'is not named arm64']
  ])('refuses to publish when %s', (_name, input, message) => {
    expect(() => releaseMacFeed(input)).toThrow(message)
  })
})

describe('a Mac too old for the update', () => {
  afterEach(() => vi.restoreAllMocks())

  // electron-updater's own check (AppUpdater.checkIfUpdateSupported, as installed copies run it): it compares the
  // feed's minimumSystemVersion with os.release(), the Darwin version on a Mac.
  const { AppUpdater } = require('electron-updater/out/AppUpdater.js') as {
    AppUpdater: { prototype: { checkIfUpdateSupported(this: unknown, info: unknown): boolean } }
  }
  const supported = (darwin: string) => {
    vi.spyOn(os, 'release').mockReturnValue(darwin)
    return AppUpdater.prototype.checkIfUpdateSupported.call({ _logger: { info: () => undefined, warn: () => undefined } }, published())
  }

  it.each([
    ['macOS 12.7 (Darwin 21.6)', '21.6.0', false],
    ['macOS 13.0 (Darwin 22.1)', '22.1.0', true],
    ['macOS 15.6 (Darwin 24.6)', '24.6.0', true],
    ['macOS 26 (Darwin 25.0)', '25.0.0', true],
  ])('on %s gets the update: %s', (_system, darwin, expected) => {
    expect(supported(darwin)).toBe(expected)
  })
})
