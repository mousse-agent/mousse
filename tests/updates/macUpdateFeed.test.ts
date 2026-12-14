// js-yaml is the parser electron-updater reads feeds with.
import { load } from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { feedToYaml, mergeMacFeeds } from '../../scripts/mac-update-feed.mjs'

/** A feed as electron-builder writes it for one architecture's dmg and zip. */
const feed = (arch: 'arm64' | 'x64', overrides: Record<string, unknown> = {}) => ({
  version: '0.1.6-nightly.20261201.170',
  files: [
    { url: `Mousse-0.1.6-nightly.20261201.170-${arch}-mac.zip`, sha512: `zip-${arch}==`, size: 200, blockMapSize: 20 },
    { url: `Mousse-0.1.6-nightly.20261201.170-${arch}.dmg`, sha512: `dmg-${arch}==`, size: 300 }
  ],
  path: `Mousse-0.1.6-nightly.20261201.170-${arch}-mac.zip`,
  sha512: `zip-${arch}==`,
  releaseDate: arch === 'x64' ? '2026-12-01T03:10:00.000Z' : '2026-12-01T03:05:00.000Z',
  ...overrides
})

/** electron-updater's MacUpdater.filterFilesForArch then findFile(files, 'zip'), as in 6.x. */
const zipFor = (files: Array<{ url: string }>, arm64Mac: boolean) => {
  const isArm64 = (file: { url: string }) => file.url.includes('arm64')
  const mine = arm64Mac && files.some(isArm64) ? files.filter(isArm64) : files.filter((file) => !isArm64(file))
  return mine.find((file) => file.url.endsWith('.zip'))?.url
}

describe('the macOS update feed a release carries', () => {
  it('names both zips, and each Mac finds its own in the YAML electron-updater reads', () => {
    const read = load(feedToYaml(mergeMacFeeds([feed('x64'), feed('arm64')]))) as ReturnType<typeof feed>
    expect(read.version).toBe('0.1.6-nightly.20261201.170')
    expect(read.files).toHaveLength(4)
    expect(read.files[0]).toEqual(feed('arm64').files[0])
    expect(zipFor(read.files, true)).toBe('Mousse-0.1.6-nightly.20261201.170-arm64-mac.zip')
    expect(zipFor(read.files, false)).toBe('Mousse-0.1.6-nightly.20261201.170-x64-mac.zip')
    expect(read.releaseDate).toBe('2026-12-01T03:10:00.000Z')
  })

  it.each([
    ['the versions differ', [feed('arm64'), feed('x64', { version: '0.1.6-nightly.20261201.171' })], 'different versions'],
    ['an architecture is missing', [feed('arm64')], 'No macOS feed for x64'],
    ['an architecture comes twice', [feed('arm64'), feed('arm64')], 'Two macOS feeds have the arm64 zip'],
    ['a feed has no zip', [feed('arm64'), feed('x64', { files: [feed('x64').files[1]] })], 'has 0 zips']
  ])('refuses to publish when %s', (_name, feeds, message) => {
    expect(() => mergeMacFeeds(feeds)).toThrow(message)
  })
})
