import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  buildChecksums,
  checksumsFileName,
  deleteReleaseIfOwned,
  findChecksumProblems,
  isReleaseNotFound,
  missingAssets,
  parseAssetDigest,
  parseChecksums,
  reconcileChecksums,
  ReleaseGoneError,
  splitReleaseFiles,
  uploadWithFeedOrdering
} from './nightly-release-assets.mjs'

const hexA = 'a'.repeat(64)
const hexB = 'b'.repeat(64)
const hexC = 'c'.repeat(64)
const sumsName = checksumsFileName('0.3.2-nightly.20261221.1')

const asset = (name, hex, state = 'uploaded') => ({
  name,
  state,
  digest: `sha256:${hex}`
})

describe('nightly-release-assets helpers', () => {
  it('parses GitHub sha256 digests and rejects malformed values', () => {
    assert.equal(parseAssetDigest(`sha256:${hexA.toUpperCase()}`), hexA)
    assert.equal(parseAssetDigest(`md5:${hexA}`), undefined)
    assert.equal(parseAssetDigest(null), undefined)
  })

  it('splits update feeds out from binary payload files', () => {
    assert.deepEqual(
      splitReleaseFiles(['nightly-linux-arm64.yml', 'Mousse-0.3.2-arm64.AppImage', 'mousse-cli-0.3.2-linux-arm64.AppImage']),
      {
        payload: ['Mousse-0.3.2-arm64.AppImage', 'mousse-cli-0.3.2-linux-arm64.AppImage'],
        feeds: ['nightly-linux-arm64.yml']
      }
    )
  })

  it('builds sorted SHA256SUMS excluding itself and incomplete uploads', () => {
    const text = buildChecksums(
      [
        asset('z.exe', hexB),
        asset('a.AppImage', hexA),
        asset(sumsName, hexC),
        asset('pending.dmg', hexC, 'starter')
      ],
      sumsName
    )
    assert.equal(text, `${hexA}  a.AppImage\n${hexB}  z.exe\n`)
    const parsed = parseChecksums(text)
    assert.deepEqual(parsed.duplicates, [])
    assert.deepEqual(parsed.malformed, [])
    assert.equal(parsed.entries.get('a.AppImage'), hexA)
    assert.equal(parsed.entries.get('z.exe'), hexB)
  })

  it('throws on duplicate uploaded assets or missing digests', () => {
    assert.throws(() => buildChecksums([asset('a.exe', hexA), asset('a.exe', hexA)], sumsName), /Duplicate/)
    assert.throws(() => buildChecksums([{ name: 'a.exe', state: 'uploaded', digest: null }], sumsName), /no sha256 digest/)
  })

  it('reports missing required assets and digest mismatches', () => {
    const assets = [asset('a.zip', hexA), asset('b.zip', hexB, 'starter')]
    assert.deepEqual(missingAssets(assets, ['a.zip', 'b.zip', 'c.dmg']), ['b.zip', 'c.dmg'])
    assert.deepEqual(findChecksumProblems(assets, { 'a.zip': hexA }), [])
    assert.match(findChecksumProblems(assets, { 'a.zip': hexB })[0], /digest mismatch/)
    assert.match(findChecksumProblems(assets, { 'b.zip': hexB })[0], /missing uploaded asset/)
  })
})

describe('reconcileChecksums', () => {
  it('heals a concurrent clobber on SHA256SUMS so no uploaded asset is lost', async () => {
    let assets = [asset('core.exe', hexA), asset('arm64.AppImage', hexB)]
    let remoteSums = `${hexA}  core.exe\n`
    let uploads = 0
    let clobberedOnce = false

    const result = await reconcileChecksums({
      sumsName,
      expectedHashes: { 'arm64.AppImage': hexB },
      listAssets: async () => assets,
      readRemoteSums: async () => remoteSums,
      uploadSums: async (content) => {
        uploads++
        // Simulate another job overwriting SHA256SUMS right after our first upload, adding its own asset.
        if (!clobberedOnce) {
          clobberedOnce = true
          assets = [asset('core.exe', hexA), asset('arm64.AppImage', hexB), asset('win-cli.exe', hexC)]
          remoteSums = `${hexA}  core.exe\n${hexC}  win-cli.exe\n`
          return
        }
        remoteSums = content
      },
      wait: async () => undefined,
      jitterMs: () => 0
    })

    assert.equal(uploads, 2)
    assert.equal(result.attempts, 2)
    assert.equal(remoteSums, `${hexB}  arm64.AppImage\n${hexA}  core.exe\n${hexC}  win-cli.exe\n`)
  })

  it('skips uploading when remote SHA256SUMS already matches', async () => {
    const assets = [asset('core.exe', hexA)]
    let uploads = 0
    const result = await reconcileChecksums({
      sumsName,
      expectedHashes: { 'core.exe': hexA },
      listAssets: async () => assets,
      readRemoteSums: async () => `${hexA}  core.exe\n`,
      uploadSums: async () => {
        uploads++
      },
      wait: async () => undefined,
      jitterMs: () => 0
    })
    assert.equal(uploads, 0)
    assert.equal(result.updated, false)
  })
})

describe('uploadWithFeedOrdering', () => {
  it('uploads binaries and reconciles checksums before uploading the update feed', async () => {
    const events = []
    await uploadWithFeedOrdering({
      fileNames: ['nightly-linux-arm64.yml', 'Mousse-0.3.2-arm64.AppImage'],
      hashFile: async (name) => (name.endsWith('.yml') ? hexB : hexA),
      listAssets: async () => [],
      uploadFiles: async (names) => events.push(`upload:${names.join(',')}`),
      reconcile: async (hashes) => events.push(`reconcile:${Object.keys(hashes).join(',')}`)
    })
    assert.deepEqual(events, [
      'upload:Mousse-0.3.2-arm64.AppImage',
      'reconcile:Mousse-0.3.2-arm64.AppImage',
      'upload:nightly-linux-arm64.yml',
      'reconcile:nightly-linux-arm64.yml'
    ])
  })

  it('refuses to upload a feed when required assets are not yet uploaded', async () => {
    const events = []
    await assert.rejects(
      () =>
        uploadWithFeedOrdering({
          fileNames: ['nightly-mac.yml'],
          mode: 'feeds-only',
          requireAssets: ['Mousse-arm64-mac.zip', 'Mousse-x64-mac.zip'],
          hashFile: async () => hexA,
          listAssets: async () => [asset('Mousse-arm64-mac.zip', hexA)],
          uploadFiles: async (names) => events.push(`upload:${names.join(',')}`),
          reconcile: async () => events.push('reconcile')
        }),
      /Mousse-x64-mac\.zip/
    )
    assert.deepEqual(events, [])
  })

  it('supports payload-only and feeds-only modes separately', async () => {
    const payloadEvents = []
    await uploadWithFeedOrdering({
      fileNames: ['nightly-linux.yml', 'Mousse-0.3.2.AppImage'],
      mode: 'payload-only',
      hashFile: async () => hexA,
      listAssets: async () => [],
      uploadFiles: async (names) => payloadEvents.push(`upload:${names.join(',')}`),
      reconcile: async (hashes) => payloadEvents.push(`reconcile:${Object.keys(hashes).join(',')}`)
    })
    assert.deepEqual(payloadEvents, ['upload:Mousse-0.3.2.AppImage', 'reconcile:Mousse-0.3.2.AppImage'])

    const feedEvents = []
    await uploadWithFeedOrdering({
      fileNames: ['nightly-linux.yml', 'Mousse-0.3.2.AppImage'],
      mode: 'feeds-only',
      requireAssets: ['Mousse-0.3.2.AppImage'],
      hashFile: async () => hexB,
      listAssets: async () => [asset('Mousse-0.3.2.AppImage', hexA)],
      uploadFiles: async (names) => feedEvents.push(`upload:${names.join(',')}`),
      reconcile: async (hashes) => feedEvents.push(`reconcile:${Object.keys(hashes).join(',')}`)
    })
    assert.deepEqual(feedEvents, ['upload:nightly-linux.yml', 'reconcile:nightly-linux.yml'])
  })

  it('skips cleanly when the release is deleted before or during upload', async () => {
    const before = await uploadWithFeedOrdering({
      fileNames: ['Mousse-0.3.2.AppImage'],
      mode: 'payload-only',
      hashFile: async () => hexA,
      listAssets: async () => {
        throw new ReleaseGoneError('v0.3.2-nightly.20261221.1')
      },
      uploadFiles: async () => {
        throw new Error('must not upload')
      },
      reconcile: async () => {
        throw new Error('must not reconcile')
      }
    })
    assert.deepEqual(before, { payload: [], feeds: [], skipped: true })

    const during = await uploadWithFeedOrdering({
      fileNames: ['Mousse-0.3.2.AppImage'],
      mode: 'payload-only',
      hashFile: async () => hexA,
      listAssets: async () => [],
      uploadFiles: async () => {
        throw new ReleaseGoneError('v0.3.2-nightly.20261221.1')
      },
      reconcile: async () => {
        throw new Error('must not reconcile')
      }
    })
    assert.deepEqual(during, { payload: [], feeds: [], skipped: true })

    const duringReconcile = await uploadWithFeedOrdering({
      fileNames: ['Mousse-0.3.2.AppImage'],
      mode: 'payload-only',
      hashFile: async () => hexA,
      listAssets: async () => [],
      uploadFiles: async () => undefined,
      reconcile: async () => ({ skipped: true, reason: 'release_deleted', updated: false, attempts: 1, text: '' })
    })
    assert.deepEqual(duringReconcile, { payload: [], feeds: [], skipped: true })
  })

  it('reconcileChecksums skips cleanly when the release disappears mid-reconcile', async () => {
    const result = await reconcileChecksums({
      sumsName,
      listAssets: async () => {
        throw new ReleaseGoneError('v0.3.2-nightly.20261221.1')
      },
      readRemoteSums: async () => null,
      uploadSums: async () => {
        throw new Error('must not upload')
      },
      wait: async () => undefined,
      jitterMs: () => 0
    })
    assert.equal(result.skipped, true)
    assert.equal(result.reason, 'release_deleted')
  })
})

describe('deleteReleaseIfOwned', () => {
  const version = '0.3.2-nightly.20261221.42'
  const tag = `v${version}`
  const sha = 'a'.repeat(40)
  const ownedRelease = { tagName: tag, isPrerelease: true, targetCommitish: sha }

  it('detects GitHub release-not-found errors', () => {
    assert.equal(isReleaseNotFound(new Error('release not found')), true)
    assert.equal(isReleaseNotFound(new Error('HTTP 404: Not Found')), true)
    assert.equal(isReleaseNotFound(new Error('HTTP 502: Bad Gateway')), false)
  })

  it('deletes only the nightly prerelease matching this run and treats already-deleted as ok', async () => {
    let deleted = 0
    const res = await deleteReleaseIfOwned({
      tag,
      version,
      runNumber: '42',
      sha,
      getRelease: async () => ownedRelease,
      deleteRelease: async () => {
        deleted++
      }
    })
    assert.deepEqual(res, { deleted: true })
    assert.equal(deleted, 1)

    const absent = await deleteReleaseIfOwned({
      tag,
      version,
      runNumber: '42',
      sha,
      getRelease: async () => null,
      deleteRelease: async () => {
        throw new Error('must not delete')
      }
    })
    assert.deepEqual(absent, { deleted: false, reason: 'not_found' })
  })

  it('refuses to delete a stable release, wrong run, non-prerelease, or wrong target SHA', async () => {
    await assert.rejects(
      () =>
        deleteReleaseIfOwned({
          tag: 'v0.3.2',
          version: '0.3.2',
          runNumber: '42',
          sha,
          getRelease: async () => ({ tagName: 'v0.3.2', isPrerelease: false, targetCommitish: sha }),
          deleteRelease: async () => undefined
        }),
      /non-nightly/
    )
    await assert.rejects(
      () =>
        deleteReleaseIfOwned({
          tag,
          version,
          runNumber: '99',
          sha,
          getRelease: async () => ownedRelease,
          deleteRelease: async () => undefined
        }),
      /run number/
    )
    await assert.rejects(
      () =>
        deleteReleaseIfOwned({
          tag,
          version,
          runNumber: '42',
          sha,
          getRelease: async () => ({ ...ownedRelease, isPrerelease: false }),
          deleteRelease: async () => undefined
        }),
      /not a prerelease/
    )
    await assert.rejects(
      () =>
        deleteReleaseIfOwned({
          tag,
          version,
          runNumber: '42',
          sha,
          getRelease: async () => ({ ...ownedRelease, targetCommitish: 'b'.repeat(40) }),
          deleteRelease: async () => undefined
        }),
      /does not match/
    )
  })
})
