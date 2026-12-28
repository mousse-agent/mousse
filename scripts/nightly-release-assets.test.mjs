import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { describe, it } from 'node:test'
import {
  buildChecksums,
  checksumsFileName,
  deleteReleaseIfOwned,
  findChecksumProblems,
  isReleaseNotFound,
  makeGitHubOps,
  missingAssets,
  NIGHTLY_CALLS,
  NIGHTLY_PLATFORMS,
  nightlyOutcomes,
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
          onlyFeeds: true,
          requireAssets: ['Mousse-arm64-mac.zip', 'Mousse-arm64.dmg'],
          hashFile: async () => hexA,
          listAssets: async () => [asset('Mousse-arm64-mac.zip', hexA)],
          uploadFiles: async (names) => events.push(`upload:${names.join(',')}`),
          reconcile: async () => events.push('reconcile')
        }),
      /Mousse-arm64\.dmg/
    )
    assert.deepEqual(events, [])
  })

  it('uploads only the feed when asked to', async () => {
    const feedEvents = []
    await uploadWithFeedOrdering({
      fileNames: ['nightly-linux.yml', 'Mousse-0.3.2.AppImage'],
      onlyFeeds: true,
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

describe('several platforms uploading at once', () => {
  const version = '0.3.2-nightly.20261221.42'
  const tag = `v${version}`
  const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

  /** Time that passes only when every job waits, and a seeded random, so each round is the same on every machine. */
  function makeClock(seed) {
    let now = 0
    const waiting = []
    const random = (min, max) => {
      seed = (seed * 48271) % 2147483647
      return min + (seed % (max - min + 1))
    }
    const wait = (ms) => new Promise((resolve) => waiting.push({ at: now + ms, resolve }))
    const run = async (jobs) => {
      let settled = false
      const results = Promise.allSettled(jobs).finally(() => (settled = true))
      for (;;) {
        await new Promise(setImmediate)
        if (settled) return results
        waiting.sort((a, b) => a.at - b.at)
        const next = waiting.shift()
        now = next.at
        next.resolve()
      }
    }
    return { random, wait, run }
  }

  /**
   * `gh release` as it works against GitHub: `upload --clobber` reads the release, deletes the old copy by its id,
   * then uploads. A copy another job deleted first is a 404, and a name another job uploaded meanwhile a 422.
   */
  function fakeGh({ random, wait }, state) {
    const fail = (stderr) => {
      throw Object.assign(new Error(`gh failed: ${stderr}`), { stderr })
    }
    const call = async () => {
      await wait(random(100, 900))
      if (state.gone) fail('release not found')
    }
    return async ([, command, , ...args]) => {
      await call()
      if (command === 'view') return JSON.stringify({ assets: [...state.assets].map(([name, { bytes }]) => ({ name, state: 'uploaded', digest: `sha256:${sha256(bytes)}` })) })
      if (command === 'download') {
        const [, name, , dir] = args
        const found = state.assets.get(name)
        if (!found) fail('no assets match the file pattern')
        writeFileSync(join(dir, name), found.bytes)
        return ''
      }
      assert.equal(command, 'upload')
      const paths = args.slice(1).map((path) => ({ name: basename(path), bytes: readFileSync(path) }))
      const existing = new Map(paths.map(({ name }) => [name, state.assets.get(name)?.id]))
      for (const { name, bytes } of paths) {
        const id = existing.get(name)
        if (id !== undefined) {
          await wait(random(100, 900))
          if (state.assets.get(name)?.id !== id) {
            state.conflicts++
            fail(`HTTP 404: Not Found (https://api.github.com/repos/o/r/releases/assets/${id})`)
          }
          state.assets.delete(name)
        }
        await wait(random(100, 900))
        if (state.assets.has(name)) {
          state.conflicts++
          fail('HTTP 422: Validation Failed (https://uploads.github.com/repos/o/r/releases/1/assets)\nReleaseAsset.name already exists')
        }
        state.assets.set(name, { id: ++state.lastId, bytes })
      }
      return ''
    }
  }

  /** Every platform uploads its files at the same moment, as when the Linux checks pass. */
  async function round(root, seed, { deleteAfter } = {}) {
    const clock = makeClock(seed)
    const state = { assets: new Map([['base', { id: 1, bytes: 'base' }], [checksumsFileName(version), { id: 2, bytes: 'old' }]]), lastId: 2, conflicts: 0, gone: false }
    const run = fakeGh(clock, state)
    const jobs = NIGHTLY_PLATFORMS.map(async ({ files }, index) => {
      const dir = join(root, String(index))
      const ops = makeGitHubOps(tag, checksumsFileName(version), dir, { run, wait: clock.wait, jitterMs: () => clock.random(1500, 3000) })
      try {
        return await uploadWithFeedOrdering({
          fileNames: files(version),
          hashFile: async (name) => sha256(readFileSync(join(dir, name))),
          listAssets: ops.listAssets,
          uploadFiles: ops.uploadFiles,
          reconcile: ops.reconcile
        })
      } finally {
        ops.cleanup()
      }
    })
    if (deleteAfter) jobs.push(clock.wait(deleteAfter).then(() => (state.gone = true)))
    return { results: (await clock.run(jobs)).slice(0, NIGHTLY_PLATFORMS.length), state }
  }

  async function withFiles(use) {
    const root = mkdtempSync(join(tmpdir(), 'mousse-uploads-'))
    const { error } = console
    const { write } = process.stderr
    // Every lost race is logged; hundreds of them would bury the result.
    console.error = () => undefined
    process.stderr.write = () => true
    try {
      NIGHTLY_PLATFORMS.forEach(({ files }, index) => {
        mkdirSync(join(root, String(index)))
        for (const name of files(version)) writeFileSync(join(root, String(index), name), name)
      })
      await use(root)
    } finally {
      console.error = error
      process.stderr.write = write
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('publishes every file and feed, with their checksums, however the uploads cross', async () => {
    const problems = []
    let conflicts = 0
    await withFiles(async (root) => {
      for (let seed = 1; seed <= 200; seed++) {
        const { results, state } = await round(root, seed)
        conflicts += state.conflicts
        const live = [...state.assets].map(([name, { bytes }]) => asset(name, sha256(bytes)))
        const missing = missingAssets(live, NIGHTLY_PLATFORMS.flatMap(({ files }) => files(version)))
        const stopped = results.filter(({ status, value }) => status === 'rejected' || value.skipped)
        const sums = String(state.assets.get(checksumsFileName(version))?.bytes)
        if (missing.length || stopped.length || sums !== buildChecksums(live, checksumsFileName(version))) {
          problems.push(`round ${seed}: ${stopped.length} job(s) stopped (${stopped.map(({ reason }) => reason?.message ?? 'skipped')}), missing: ${missing}`)
        }
      }
    })
    assert.ok(conflicts > 0, 'the uploads never crossed')
    assert.equal(problems.length, 0, `${problems.length} of 200 rounds went wrong; first: ${problems[0]}`)
  })

  it('still skips cleanly when the release really is deleted', async () => {
    await withFiles(async (root) => {
      for (let seed = 1; seed <= 20; seed++) {
        const { results } = await round(root, seed, { deleteAfter: 500 * seed })
        for (const { status, reason, value } of results) {
          assert.equal(status, 'fulfilled', reason?.message)
          // Late in a round a job may have finished before the release went.
          if (seed < 5) assert.equal(value.skipped, true)
        }
      }
    })
  })
})

describe('deleteReleaseIfOwned', () => {
  const version = '0.3.2-nightly.20261221.42'
  const tag = `v${version}`
  const sha = 'a'.repeat(40)
  const ownedRelease = { tagName: tag, isPrerelease: true, targetCommitish: sha }

  it('detects GitHub release-not-found errors', () => {
    assert.equal(isReleaseNotFound(new Error('release not found')), true)
    // Another job deleted the file this one was replacing; the release is still there.
    assert.equal(isReleaseNotFound(new Error('HTTP 404: Not Found (https://api.github.com/repos/o/r/releases/assets/1)')), false)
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

describe('nightlyOutcomes', () => {
  const jobIds = [...new Set(NIGHTLY_PLATFORMS.flatMap(({ checks, build, publish }) => [checks, build, ...publish]))]
  /** Every job succeeded, except `results`. */
  const needs = (results = {}) => Object.fromEntries(jobIds.map((id) => [id, { result: results[id] ?? 'success' }]))
  const noMachine = (name) => ({ name, conclusion: 'cancelled', runner_id: 0 })
  const ran = (name, conclusion) => ({ name, conclusion, runner_id: 7 })
  const outcomes = (input) => Object.fromEntries(nightlyOutcomes({ version, jobs: [], assets: files(), ...input }).map(({ name, outcome }) => [name, outcome]))
  const version = '0.3.2-nightly.20261221.42'
  /** The release's files: every platform's, except `without`. */
  const files = (...without) => NIGHTLY_PLATFORMS.flatMap((platform) => platform.files(version)).filter((name) => !without.includes(name)).map((name) => asset(name, hexA))
  const all = Object.fromEntries(NIGHTLY_PLATFORMS.map(({ name }) => [name, 'published']))
  const windows = (outcome) => Object.fromEntries(NIGHTLY_PLATFORMS.filter(({ name }) => name.startsWith('Windows')).map(({ name }) => [name, outcome]))
  const windowsSkipped = Object.fromEntries(jobIds.filter((id) => /^publish-(feed-)?windows/.test(id)).map((id) => [id, 'skipped']))
  const macJob = 'Package macOS arm64 / Package macOS (arm64)'
  const macOut = (result) => ({ 'package-mac-arm64': result, 'publish-mac-arm64': 'skipped' })

  // The job lists follow what GitHub reported for a nightly whose Mac jobs got no machine (22 December 2026).
  const cases = [
    ['everything passed', { needs: needs() }, all],
    [
      'no machine came for the Mac',
      { needs: needs(macOut('cancelled')), jobs: [noMachine(macJob), ran('Linux checks / Build', 'success')] },
      { ...all, 'macOS arm64': 'left out' }
    ],
    ['the Mac build or its checks failed', { needs: needs(macOut('failure')), jobs: [ran(macJob, 'failure')] }, { ...all, 'macOS arm64': 'failed' }],
    ['the Mac job was stopped while it ran', { needs: needs(macOut('cancelled')), jobs: [ran(macJob, 'cancelled')] }, { ...all, 'macOS arm64': 'failed' }],
    ['the Mac upload failed', { needs: needs({ 'publish-mac-arm64': 'failure' }) }, { ...all, 'macOS arm64': 'failed' }],
    ['the Windows feed is not on the release, though its job passed', { needs: needs(), assets: files('nightly.yml') }, { ...all, 'Windows app x64': 'failed' }],
    ['the Windows feed could not be written', { needs: needs({ 'publish-feed-windows': 'failure' }), assets: files('nightly.yml') }, { ...all, 'Windows app x64': 'failed' }],
    ['the Windows checks failed', { needs: needs({ 'checks-windows': 'failure', ...windowsSkipped }), jobs: [ran('Windows checks / Windows focused checks', 'failure')] }, { ...all, ...windows('failed') }],
    ['no machine came for Windows', { needs: needs({ 'checks-windows': 'cancelled', ...windowsSkipped }), jobs: [noMachine('Windows checks / Windows focused checks')] }, { ...all, ...windows('left out') }],
    [
      'no machine came for the Linux arm64 build: Linux is never just left out',
      { needs: needs({ 'package-linux-arm64': 'cancelled', 'publish-linux-arm64': 'skipped' }), jobs: [noMachine('Package Linux arm64 / Package Linux (arm64)')] },
      { ...all, 'Linux arm64': 'failed' }
    ],
    ['the release is gone, whatever the jobs say', { needs: needs({ 'checks-linux': 'failure' }), assets: null }, Object.fromEntries(Object.keys(all).map((name) => [name, 'failed']))]
  ]
  for (const [title, input, expected] of cases) it(title, () => assert.deepEqual(outcomes(input), expected))

  // Every Mac a run asks for waits in one short line with everyone else's: two per pull request once held up nightlies for hours.
  it('asks GitHub for one Mac per nightly, and for none on a pull request or a push', () => {
    const read = (name) => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
    const jobsOnMac = (name) => read(name).split(/\n(?=  [\w-]+:\n)/).filter((job) => /macos-\d/.test(job.replaceAll(/#.*/g, '')))
    assert.equal(jobsOnMac('package').length, 1)
    assert.ok(jobsOnMac('package')[0].includes('uses: ./.github/actions/mac-checks'))
    assert.equal(read('nightly').match(/^      mac: true$/gm)?.length, 1)
    const inCi = jobsOnMac('ci')
    assert.equal(inCi.length, 1)
    assert.ok(inCi[0].includes("\n    if: github.event_name == 'workflow_dispatch' && !inputs.platform\n"))
  })

  it('names jobs that nightly.yml has, under the names it gives them, and that its last job waits for', () => {
    const workflow = readFileSync(new URL('../.github/workflows/nightly.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
    const last = workflow.slice(workflow.indexOf('\n  publish-checksums:\n'))
    for (const id of jobIds) {
      assert.ok(last.includes(`\n      - ${id}\n`), `publish-checksums does not need ${id}`)
      assert.ok(workflow.includes(`\n  ${id}:\n    name: ${NIGHTLY_CALLS[id] ?? ''}`), `${id} is not in nightly.yml under the name ${NIGHTLY_CALLS[id]}`)
    }
    for (const { checks, build } of NIGHTLY_PLATFORMS) for (const id of [checks, build]) assert.ok(NIGHTLY_CALLS[id], `${id} has no name`)
  })
})
