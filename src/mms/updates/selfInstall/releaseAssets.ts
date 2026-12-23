import { compareVersions, isDevBuild } from '../../../shared/net/version'
import { channelForVersion, type UpdateChannel } from '../../../shared/updates'
import { isReleaseVersion } from '../../../shared/remoteUpdates'

/**
 * Where a Mousse that has no desktop app gets a release: the project's GitHub releases, over HTTPS, and only files
 * whose SHA-256 the same release's `SHA256SUMS-<version>.txt` lists under their exact name. No other address is
 * taken from anywhere, least of all from another computer: a request names a version, never a URL.
 */
export const RELEASE_REPOSITORY = 'mousse-agent/mousse'

/**
 * A local test feed (`docs/releases.md`, "Testing self-update"): `<base>/releases` lists releases as the GitHub API
 * does, and `<base>/download/v<version>/<file>` serves files. Only loopback addresses may use plain HTTP.
 */
export const RELEASES_URL_ENV = 'MOUSSE_UPDATE_RELEASES_URL'

/** Which build runs here: the headless CLI package or the full desktop package started with `--cli`. */
export type Flavor = 'cli' | 'full'
export type LinuxArch = 'x64' | 'arm64'

/** The release file of a Linux build, as the release workflow names it. */
export function linuxAssetName(version: string, flavor: Flavor, arch: LinuxArch): string {
  if (flavor === 'cli') return `mousse-cli-${version}-linux-${arch === 'x64' ? 'x86_64' : 'arm64'}.AppImage`
  return arch === 'x64' ? `Mousse-${version}.AppImage` : `Mousse-${version}-arm64.AppImage`
}

export function checksumsName(version: string): string {
  return `SHA256SUMS-${version}.txt`
}

export interface ReleaseFeed {
  /** The list of releases (GitHub API shape). */
  releasesUrl: string
  /** A release file's address. */
  fileUrl(version: string, name: string): string
}

/** The official feed, or the test feed `MOUSSE_UPDATE_RELEASES_URL` names; a refused override says why. */
export function releaseFeed(env: Record<string, string | undefined> = process.env): ReleaseFeed {
  const override = env[RELEASES_URL_ENV]?.trim()
  if (override) {
    const base = override.replace(/\/+$/u, '')
    if (!allowedUrl(base)) throw new Error(`${RELEASES_URL_ENV} must be an https address, or http on this computer only.`)
    return {
      releasesUrl: `${base}/releases`,
      fileUrl: (version, name) => `${base}/download/v${encodeURIComponent(version)}/${encodeURIComponent(name)}`
    }
  }
  return {
    releasesUrl: `https://api.github.com/repos/${RELEASE_REPOSITORY}/releases?per_page=40`,
    fileUrl: (version, name) =>
      `https://github.com/${RELEASE_REPOSITORY}/releases/download/v${encodeURIComponent(version)}/${encodeURIComponent(name)}`
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** HTTPS anywhere; plain HTTP only to this computer (a test feed). Every redirect is held to the same rule. */
export function allowedUrl(value: string): boolean {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  return url.protocol === 'http:' && LOOPBACK.has(url.hostname)
}

const SUM_LINE = /^([0-9a-fA-F]{64}) [ *](.+)$/u

/**
 * The SHA-256 of `name` in a `SHA256SUMS` file: the one line naming exactly that file. None, or two lines naming it
 * (even with the same hash), is no checksum; a file is never installed without one.
 */
export function checksumFor(sums: string, name: string): string | undefined {
  let found: string | undefined
  let count = 0
  for (const raw of sums.split('\n')) {
    const line = raw.replace(/\r$/u, '')
    const match = SUM_LINE.exec(line)
    if (!match || match[2] !== name) continue
    count++
    found = match[1]!.toLowerCase()
  }
  return count === 1 ? found : undefined
}

/**
 * Why this computer does not take `target` as an update from `current`, or undefined when it does. An update only
 * goes forward (Roll back is the one way back, and it is asked for by name); a stable build follows stable only, as
 * the desktop app does.
 */
export function refuseTarget(current: string, target: string): string | undefined {
  if (!isReleaseVersion(target) || isDevBuild(target)) return `${target} is not a release version.`
  if (isDevBuild(current)) return 'A development build does not update itself.'
  const order = compareVersions(target, current)
  if (order === undefined) return `${target} is not a release version.`
  if (order <= 0) return `Mousse ${current} runs here, which is not older than ${target}.`
  if (channelForVersion(current) === 'stable' && channelForVersion(target) === 'nightly')
    return `This computer follows stable releases; ${target} is a nightly.`
  return undefined
}

interface ReleaseRow {
  tag_name?: unknown
  draft?: unknown
  prerelease?: unknown
  assets?: unknown
}

/**
 * The newest release on `channel` in a release list (GitHub API shape); nightly also takes a newer stable. A nightly
 * is published one platform at a time and may stay without one: with `fileOf`, which names the file this computer
 * needs, releases that don't have it are passed over.
 */
export function newestRelease(list: unknown, channel: UpdateChannel, fileOf?: (version: string) => string): string | undefined {
  if (!Array.isArray(list)) return undefined
  let newest: string | undefined
  for (const row of list as ReleaseRow[]) {
    if (!row || typeof row !== 'object' || row.draft === true || typeof row.tag_name !== 'string') continue
    const version = row.tag_name.replace(/^v/u, '')
    if (!isReleaseVersion(version) || isDevBuild(version)) continue
    const own = channelForVersion(version)
    // A prerelease that is not a nightly (a release candidate) is offered to nobody.
    if (own === 'stable' && version.includes('-')) continue
    if (channel === 'stable' && own !== 'stable') continue
    if (fileOf && !(Array.isArray(row.assets) && row.assets.some((asset) => asset?.name === fileOf(version)))) continue
    if (!newest || compareVersions(version, newest) === 1) newest = version
  }
  return newest
}
