#!/usr/bin/env node
// Uploads one platform's nightly files to the existing GitHub prerelease, keeps
// SHA256SUMS-<version>.txt complete, sorted, and free of duplicate lines, and reports how each platform ended.
//
// Binary files are uploaded first, SHA256SUMS is updated and verified against their local SHA-256,
// and only then is any update feed (nightly*.yml) uploaded — so no installed app sees an update
// before its download and checksum are live.
//
//   node scripts/nightly-release-assets.mjs upload --tag v<ver> --version <ver> --dir <dir> [--only-feeds] [--require-assets a,b]
//   node scripts/nightly-release-assets.mjs sync-checksums --tag v<ver> --version <ver>
//   node scripts/nightly-release-assets.mjs delete-release --tag v<ver> --version <ver>
//   node scripts/nightly-release-assets.mjs report --tag v<ver> --version <ver>   # NEEDS_JSON, GH_REPO, GITHUB_RUN_ID
import { execFileSync } from 'node:child_process'
import { createHash, randomInt } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const SHA256_HEX = /^[0-9a-f]{64}$/
const DIGEST_PREFIX = /^sha256:([0-9a-fA-F]{64})$/
const SUM_LINE = /^([0-9a-fA-F]{64}) [ *](.+)$/
const NIGHTLY_FEED = /^nightly.*\.yml$/
const NIGHTLY_VERSION = /^\d+\.\d+\.\d+-nightly\.\d{8}\.\d+$/
// What `gh release view`, `upload` and `delete` say when the release is missing. A bare 404 is not that: `upload --clobber`
// also gets one when another job has just deleted the old copy of the same file.
const RELEASE_NOT_FOUND = /release not found/i

export class ReleaseGoneError extends Error {
  constructor(tag) {
    super(`Release ${tag} no longer exists`)
    this.name = 'ReleaseGoneError'
  }
}

export function isReleaseNotFound(error) {
  const message = `${error instanceof Error ? error.message : String(error)}\n${error?.stderr ?? ''}`
  return RELEASE_NOT_FOUND.test(message)
}

/**
 * Verifies a release belongs to this exact nightly run before deleting it so a cleanup job can
 * never touch a stable release or another nightly.
 */
export function assertReleaseOwnedByRun({ tag, version, release, runNumber, sha }) {
  if (!NIGHTLY_VERSION.test(version)) throw new Error(`Refusing to delete non-nightly version: ${version}`)
  if (tag !== `v${version}`) throw new Error(`Tag ${tag} does not match version v${version}`)
  if (runNumber && !version.endsWith(`.${runNumber}`)) {
    throw new Error(`Version ${version} does not belong to run number ${runNumber}`)
  }
  if (!release || release.tagName !== tag) {
    throw new Error(`Release tag mismatch: expected ${tag}, got ${String(release?.tagName)}`)
  }
  if (release.isPrerelease !== true) {
    throw new Error(`Refusing to delete ${tag}: it is not a prerelease`)
  }
  if (sha && release.targetCommitish !== sha) {
    throw new Error(`Refusing to delete ${tag}: target ${String(release.targetCommitish)} does not match ${sha}`)
  }
}

/** Deletes a failed nightly's release and git tag only when verified to belong to this run. */
export async function deleteReleaseIfOwned({ tag, version, runNumber, sha, getRelease, deleteRelease }) {
  if (!NIGHTLY_VERSION.test(version)) throw new Error(`Refusing to delete non-nightly version: ${version}`)
  if (tag !== `v${version}`) throw new Error(`Tag ${tag} does not match version v${version}`)
  if (runNumber && !version.endsWith(`.${runNumber}`)) {
    throw new Error(`Version ${version} does not belong to run number ${runNumber}`)
  }
  const release = await getRelease()
  if (!release) return { deleted: false, reason: 'not_found' }
  assertReleaseOwnedByRun({ tag, version, release, runNumber, sha })
  try {
    await deleteRelease()
    return { deleted: true }
  } catch (error) {
    if (error instanceof ReleaseGoneError || isReleaseNotFound(error)) {
      return { deleted: false, reason: 'not_found' }
    }
    throw error
  }
}

/** Every platform of a nightly: the ids of the jobs in nightly.yml that check, build and publish it, and its release files. */
export const NIGHTLY_PLATFORMS = [
  { name: 'Linux x64', checks: 'checks-linux', build: 'package-linux-x64', publish: ['publish', 'publish-feed-linux-x64'], files: (v) => [`Mousse-${v}.AppImage`, `mousse-cli-${v}-linux-x86_64.AppImage`, 'nightly-linux.yml'] },
  { name: 'Linux arm64', checks: 'checks-linux', build: 'package-linux-arm64', publish: ['publish-linux-arm64'], files: (v) => [`Mousse-${v}-arm64.AppImage`, `mousse-cli-${v}-linux-arm64.AppImage`, 'nightly-linux-arm64.yml'] },
  { name: 'Windows app x64', checks: 'checks-windows', build: 'package-windows-x64', publish: ['publish-windows-x64'], files: (v) => [`Mousse.Setup.${v}.exe`, `Mousse.Setup.${v}.exe.blockmap`, 'nightly.yml'] },
  { name: 'Windows app arm64', checks: 'checks-windows', build: 'package-windows-arm64', publish: ['publish-windows-arm64'], files: (v) => [`Mousse.Setup.${v}-arm64.exe`, `Mousse.Setup.${v}-arm64.exe.blockmap`] },
  { name: 'Windows CLI x64', checks: 'checks-windows', build: 'package-windows-cli-x64', publish: ['publish-windows-cli-x64'], files: (v) => [`mousse-cli-${v}-win-x64.exe`] },
  { name: 'Windows CLI arm64', checks: 'checks-windows', build: 'package-windows-cli-arm64', publish: ['publish-windows-cli-arm64'], files: (v) => [`mousse-cli-${v}-win-arm64.exe`] },
  { name: 'macOS arm64', checks: 'checks-mac', build: 'package-mac-arm64', publish: ['publish-mac-arm64'], files: (v) => [`Mousse-${v}-arm64.dmg`, `Mousse-${v}-arm64-mac.zip`, `Mousse-${v}-arm64-mac.zip.blockmap`, 'nightly-mac.yml'] }
]

/** The names nightly.yml gives the jobs that call another workflow: GitHub lists what they ran as `<name> / <job>`. */
export const NIGHTLY_CALLS = {
  'checks-linux': 'Linux checks',
  'checks-windows': 'Windows checks',
  'checks-mac': 'Mac checks',
  'package-linux-x64': 'Package Linux x64',
  'package-linux-arm64': 'Package Linux arm64',
  'package-windows-x64': 'Package Windows x64',
  'package-windows-arm64': 'Package Windows arm64',
  'package-windows-cli-x64': 'Package Windows CLI x64',
  'package-windows-cli-arm64': 'Package Windows CLI arm64',
  'package-mac-arm64': 'Package macOS arm64'
}

const wentWell = (result) => result === 'success' || result === 'skipped'

/**
 * How each platform ended: `published`, `left out` (GitHub had no machine for its checks or its build) or `failed`.
 * `needs` is the last job's `needs` context, `jobs` the run's jobs as the GitHub API lists them, and `assets` the
 * files on the release, or null when there is no release. A platform is published only when all its files are there,
 * its update feed among them. Linux is never left out: a nightly without it failed.
 */
export function nightlyOutcomes({ version, needs, jobs, assets }) {
  const result = (id) => needs[id]?.result ?? 'missing'
  if (!assets) {
    const why =
      result('publish') !== 'skipped' && result('checks-linux') !== 'success'
        ? `the release was deleted: Linux checks ended with ${result('checks-linux')}`
        : result('publish') !== 'success'
          ? 'the release was not created'
          : 'the release no longer exists'
    return NIGHTLY_PLATFORMS.map(({ name }) => ({ name, outcome: 'failed', why }))
  }
  return NIGHTLY_PLATFORMS.map(({ name, checks, build, publish, files }) => {
    if (publish.every((id) => result(id) === 'success')) {
      const missing = missingAssets(assets, files(version))
      if (missing.length > 0) return { name, outcome: 'failed', why: `not on the release: ${missing.join(', ')}` }
      const why = checks === 'checks-mac' && result(checks) === 'skipped' ? 'its checks passed on our own Mac' : ''
      return { name, outcome: 'published', why }
    }
    const reasons = []
    let onlyMachinesMissing = !name.startsWith('Linux')
    for (const id of ['checks-linux', checks, build].filter((id, index, ids) => ids.indexOf(id) === index && !wentWell(result(id)))) {
      const stopped = jobs.filter((job) => job.name.startsWith(`${NIGHTLY_CALLS[id]} / `) && job.conclusion && !wentWell(job.conclusion))
      // GitHub cancels a job that waited too long for a machine. Such a job never had a runner; a job that timed out
      // or was stopped while it ran did.
      const noMachine = (job) => job.conclusion === 'cancelled' && !job.runner_id
      if (stopped.length === 0) reasons.push(`${NIGHTLY_CALLS[id]}: ${result(id)}`)
      for (const job of stopped) reasons.push(`${job.name}: ${noMachine(job) ? 'no machine' : job.conclusion}`)
      if (stopped.length === 0 || !stopped.every(noMachine)) onlyMachinesMissing = false
    }
    if (reasons.length === 0) return { name, outcome: 'failed', why: 'its files could not be uploaded' }
    return { name, outcome: onlyMachinesMissing ? 'left out' : 'failed', why: reasons.join('; ') }
  })
}

export function checksumsFileName(version) {
  return `SHA256SUMS-${version}.txt`
}

export function parseAssetDigest(digest) {
  if (typeof digest !== 'string') return undefined
  const match = DIGEST_PREFIX.exec(digest.trim())
  return match ? match[1].toLowerCase() : undefined
}

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Splits flat files in a folder into payload assets and nightly update feeds. */
export function splitReleaseFiles(fileNames) {
  const payload = []
  const feeds = []
  for (const name of [...fileNames].sort(asciiCompare)) {
    if (NIGHTLY_FEED.test(name)) feeds.push(name)
    else payload.push(name)
  }
  return { payload, feeds }
}

/**
 * Builds the canonical SHA256SUMS text from GitHub release asset metadata (`name`, `state`, `digest`).
 * Excludes the checksum file itself and assets still uploading. Throws on duplicate names or a missing
 * sha256 digest so a broken entry is never published silently.
 */
export function buildChecksums(assets, sumsName) {
  const entries = new Map()
  for (const asset of assets) {
    if (!asset || asset.state !== 'uploaded' || asset.name === sumsName) continue
    if (entries.has(asset.name)) throw new Error(`Duplicate uploaded release asset: ${asset.name}`)
    const hex = parseAssetDigest(asset.digest)
    if (!hex) throw new Error(`Release asset ${asset.name} has no sha256 digest (got ${String(asset.digest)})`)
    entries.set(asset.name, hex)
  }
  if (entries.size === 0) throw new Error('No uploaded release assets found to checksum')
  return [...entries.entries()]
    .sort(([a], [b]) => asciiCompare(a, b))
    .map(([name, hex]) => `${hex}  ${name}\n`)
    .join('')
}

/** Returns human-readable problems if any required asset is missing from `assets`. */
export function missingAssets(assets, requiredNames) {
  const uploaded = new Set(assets.filter((asset) => asset?.state === 'uploaded').map((asset) => asset.name))
  return requiredNames.filter((name) => !uploaded.has(name))
}

/** Checks that every expected asset is present in `assets` with the exact local SHA-256 hex. */
export function findChecksumProblems(assets, expectedHashes) {
  const byName = new Map(assets.filter((asset) => asset?.state === 'uploaded').map((asset) => [asset.name, asset]))
  const problems = []
  for (const [name, expected] of Object.entries(expectedHashes)) {
    const asset = byName.get(name)
    if (!asset) {
      problems.push(`missing uploaded asset ${name}`)
      continue
    }
    const remote = parseAssetDigest(asset.digest)
    if (remote !== expected.toLowerCase()) {
      problems.push(`digest mismatch for ${name}: expected ${expected.slice(0, 12)}, got ${String(asset.digest)}`)
    }
  }
  return problems
}

/** Parses a SHA256SUMS file and reports duplicate lines or malformed entries. */
export function parseChecksums(text) {
  const entries = new Map()
  const duplicates = []
  const malformed = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '')
    if (!line) continue
    const match = SUM_LINE.exec(line)
    if (!match) {
      malformed.push(line)
      continue
    }
    const [, hex, name] = match
    if (entries.has(name)) duplicates.push(name)
    entries.set(name, hex.toLowerCase())
  }
  return { entries, duplicates, malformed }
}

/**
 * Keeps SHA256SUMS-<version>.txt converged with the live release asset list even when several
 * upload jobs finish together: uploads only when changed, pauses briefly, and re-checks the live
 * release and checksum file to heal any concurrent clobber. An upload that fails, as it does when another
 * job replaces the file at the same moment, is tried again with the then current list.
 */
export async function reconcileChecksums({
  sumsName,
  expectedHashes = {},
  listAssets,
  readRemoteSums,
  uploadSums,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  // Up to seven jobs upload at the same moment, when the Linux checks pass, and each changes the file.
  maxAttempts = 12,
  jitterMs = () => randomInt(1500, 3001)
}) {
  let lastError
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let assets
    try {
      assets = await listAssets()
    } catch (error) {
      if (error instanceof ReleaseGoneError) {
        return { attempts: attempt, updated: false, skipped: true, reason: 'release_deleted', text: '' }
      }
      throw error
    }
    const problems = findChecksumProblems(assets, expectedHashes)
    if (problems.length > 0) {
      lastError = new Error(problems.join('; '))
      if (attempt < maxAttempts) await wait(jitterMs())
      continue
    }
    const desired = buildChecksums(assets, sumsName)
    const current = await readRemoteSums()
    if (current !== desired) {
      try {
        await uploadSums(desired)
      } catch (error) {
        if (error instanceof ReleaseGoneError) {
          return { attempts: attempt, updated: false, skipped: true, reason: 'release_deleted', text: '' }
        }
        lastError = error
        if (attempt < maxAttempts) await wait(jitterMs())
        continue
      }
      await wait(jitterMs())
    }
    let verifiedAssets
    try {
      verifiedAssets = await listAssets()
    } catch (error) {
      if (error instanceof ReleaseGoneError) {
        return { attempts: attempt, updated: false, skipped: true, reason: 'release_deleted', text: '' }
      }
      throw error
    }
    const verifiedDesired = buildChecksums(verifiedAssets, sumsName)
    const verifiedSums = await readRemoteSums()
    if (verifiedSums === verifiedDesired) return { attempts: attempt, updated: current !== desired, skipped: false, text: verifiedDesired }
    lastError = new Error(`${sumsName} changed during verification; retrying`)
  }
  throw lastError ?? new Error(`Failed to reconcile ${sumsName}`)
}

/**
 * Uploads payload files, reconciles their checksums, then uploads any update feeds and reconciles
 * checksums again so the feeds themselves appear in SHA256SUMS-<version>.txt. If the release was
 * deleted (for example because checks failed), skips cleanly without throwing or recreating it.
 */
export async function uploadWithFeedOrdering({
  fileNames,
  onlyFeeds = false,
  requireAssets = [],
  hashFile,
  listAssets,
  uploadFiles,
  reconcile
}) {
  let assets
  try {
    assets = await listAssets()
  } catch (error) {
    if (error instanceof ReleaseGoneError) return { payload: [], feeds: [], skipped: true }
    throw error
  }
  if (requireAssets.length > 0) {
    const missing = missingAssets(assets, requireAssets)
    if (missing.length > 0) throw new Error(`Required release assets are not uploaded yet: ${missing.join(', ')}`)
  }
  const { payload, feeds } = splitReleaseFiles(fileNames)
  const uploadedPayload = onlyFeeds ? [] : payload
  try {
    if (uploadedPayload.length > 0) {
      const payloadHashes = {}
      for (const name of uploadedPayload) payloadHashes[name] = await hashFile(name)
      await uploadFiles(uploadedPayload)
      const result = await reconcile(payloadHashes)
      if (result?.skipped) return { payload: [], feeds: [], skipped: true }
    }
    if (feeds.length > 0) {
      const feedHashes = {}
      for (const name of feeds) feedHashes[name] = await hashFile(name)
      await uploadFiles(feeds)
      const result = await reconcile(feedHashes)
      if (result?.skipped) return { payload: [], feeds: [], skipped: true }
    }
  } catch (error) {
    if (error instanceof ReleaseGoneError) return { payload: [], feeds: [], skipped: true }
    throw error
  }
  return { payload: uploadedPayload, feeds, skipped: false }
}

function sha256File(filePath) {
  const hex = createHash('sha256').update(readFileSync(filePath)).digest('hex')
  if (!SHA256_HEX.test(hex)) throw new Error(`Invalid sha256 computed for ${filePath}`)
  return hex
}

function runGh(args, options = {}) {
  try {
    return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options })
  } catch (error) {
    const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
    const detail = stderr || (error instanceof Error ? error.message : String(error))
    const wrapped = new Error(`gh ${args[0]} ${args[1] ?? ''} failed: ${detail}`)
    wrapped.stderr = stderr
    throw wrapped
  }
}

async function retryGh(label, fn, { attempts = 3, tag, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (tag && isReleaseNotFound(error)) throw new ReleaseGoneError(tag)
      lastError = error
      if (error?.stderr) process.stderr.write(`${error.stderr}\n`)
      if (attempt === attempts) break
      const delayMs = attempt * 2000
      console.error(`[nightly-release-assets] ${label} failed (attempt ${attempt}/${attempts}); retrying in ${delayMs}ms`)
      await wait(delayMs)
    }
  }
  throw lastError
}

const BOOLEAN_FLAGS = new Set(['only-feeds'])

function parseArgs(argv) {
  const [command, ...rest] = argv
  const flags = {}
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`)
    const name = arg.slice(2)
    if (BOOLEAN_FLAGS.has(name)) {
      flags[name] = true
      continue
    }
    const value = rest[++i]
    if (value === undefined) throw new Error(`Missing value for ${arg}`)
    flags[name] = value
  }
  return { command, flags }
}

/** The release's operations through `gh`. Tests pass a `run` that stands in for it, and their own clock. */
export function makeGitHubOps(tag, sumsName, dir, { run = runGh, wait, jitterMs } = {}) {
  const tempDir = mkdtempSync(join(tmpdir(), 'mousse-sums-'))
  const cleanup = () => rmSync(tempDir, { recursive: true, force: true })
  const listAssets = async () =>
    retryGh('list release assets', async () => JSON.parse(await run(['release', 'view', tag, '--json', 'assets'])).assets ?? [], { tag, wait })
  const readRemoteSums = async () => {
    const target = join(tempDir, sumsName)
    rmSync(target, { force: true })
    try {
      await run(['release', 'download', tag, '--pattern', sumsName, '--dir', tempDir, '--clobber'])
      return readFileSync(target, 'utf8')
    } catch {
      return null
    }
  }
  const uploadFiles = async (names) => {
    const paths = names.map((name) => join(dir, name))
    await retryGh(`upload ${names.join(', ')}`, () => run(['release', 'upload', tag, '--clobber', ...paths]), { tag, wait })
  }
  const uploadSums = async (content) => {
    const target = join(tempDir, sumsName)
    writeFileSync(target, content, 'utf8')
    await retryGh(`upload ${sumsName}`, () => run(['release', 'upload', tag, '--clobber', target]), { tag, wait })
  }
  const reconcile = (expectedHashes) => reconcileChecksums({ sumsName, expectedHashes, listAssets, readRemoteSums, uploadSums, wait, jitterMs })
  return { listAssets, uploadFiles, reconcile, cleanup }
}

async function main(argv) {
  const { command, flags } = parseArgs(argv)
  const tag = flags.tag
  const version = flags.version
  if (!tag || !version) throw new Error('Both --tag and --version are required')
  const sumsName = checksumsFileName(version)

  if (command === 'sync-checksums') {
    const ops = makeGitHubOps(tag, sumsName, process.cwd())
    try {
      const result = await ops.reconcile()
      if (result.skipped) {
        console.log(`[nightly-release-assets] release ${tag} no longer exists; skipping checksum sync`)
        return
      }
      console.log(`[nightly-release-assets] ${sumsName} synced (updated=${result.updated}, attempts=${result.attempts})`)
      process.stdout.write(result.text)
    } finally {
      ops.cleanup()
    }
    return
  }

  if (command === 'delete-release') {
    const result = await deleteReleaseIfOwned({
      tag,
      version,
      runNumber: process.env.GITHUB_RUN_NUMBER?.trim() || undefined,
      sha: process.env.GITHUB_SHA?.trim() || undefined,
      getRelease: async () => {
        try {
          return await retryGh(
            'view release metadata',
            () => JSON.parse(runGh(['release', 'view', tag, '--json', 'tagName,isPrerelease,targetCommitish'])),
            { tag }
          )
        } catch (error) {
          if (error instanceof ReleaseGoneError) return null
          throw error
        }
      },
      deleteRelease: async () => {
        await retryGh(
          `delete release ${tag}`,
          () => runGh(['release', 'delete', tag, '--cleanup-tag', '--yes']),
          { tag }
        )
      }
    })
    console.log(
      result.deleted
        ? `[nightly-release-assets] deleted release and tag ${tag}`
        : `[nightly-release-assets] release ${tag} already absent; nothing to delete`
    )
    return
  }

  if (command === 'report') {
    const jobs = await retryGh('list the jobs of this run', () =>
      runGh(['api', '--paginate', `repos/${process.env.GH_REPO}/actions/runs/${process.env.GITHUB_RUN_ID}/jobs?per_page=100`, '--jq', '.jobs[] | {name, conclusion, runner_id}'])
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    )
    const ops = makeGitHubOps(tag, sumsName, process.cwd())
    const assets = await ops
      .listAssets()
      .catch((error) => {
        if (error instanceof ReleaseGoneError) return null
        throw error
      })
      .finally(ops.cleanup)
    const outcomes = nightlyOutcomes({ version, needs: JSON.parse(process.env.NEEDS_JSON), jobs, assets })
    const lines = [`### Nightly ${tag}`, '', '| Platform | Result | Why |', '|---|---|---|', ...outcomes.map(({ name, outcome, why }) => `| ${name} | ${outcome} | ${why} |`)]
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`)
    console.log(lines.join('\n'))
    for (const { name, outcome, why } of outcomes) {
      if (outcome === 'left out') console.log(`::warning::${name} is left out of ${tag}: ${why}`)
      if (outcome === 'failed') console.log(`::error::${name} failed in ${tag}: ${why}`)
    }
    if (outcomes.some(({ outcome }) => outcome === 'failed')) process.exitCode = 1
    return
  }

  if (command === 'upload') {
    const dir = flags.dir
    if (!dir || !existsSync(dir)) throw new Error('--dir must point to an existing folder')
    const fileNames = readdirSync(dir)
      .filter((name) => statSync(join(dir, name)).isFile())
      .map((name) => basename(name))
    if (fileNames.length === 0) throw new Error(`No files found in ${dir}`)
    const requireAssets = flags['require-assets']
      ? flags['require-assets'].split(',').map((item) => item.trim()).filter(Boolean)
      : []
    const ops = makeGitHubOps(tag, sumsName, dir)
    try {
      const uploaded = await uploadWithFeedOrdering({
        fileNames,
        onlyFeeds: flags['only-feeds'],
        requireAssets,
        hashFile: (name) => sha256File(join(dir, name)),
        listAssets: ops.listAssets,
        uploadFiles: ops.uploadFiles,
        reconcile: ops.reconcile
      })
      if (uploaded.skipped) {
        console.log(`[nightly-release-assets] release ${tag} no longer exists; skipping upload`)
        return
      }
      console.log(
        `[nightly-release-assets] uploaded payload=[${uploaded.payload.join(', ')}] feeds=[${uploaded.feeds.join(', ')}]`
      )
    } finally {
      ops.cleanup()
    }
    return
  }

  throw new Error('Usage: nightly-release-assets.mjs upload|sync-checksums|delete-release|report --tag <tag> --version <version> [--dir <dir>] [--only-feeds] [--require-assets a,b]')
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(`[nightly-release-assets] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
