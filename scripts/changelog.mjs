import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * The app's changelog, read from CHANGELOG.md at build time and bundled into the renderer, so "What's new" and
 * Settings work offline.
 *
 * CHANGELOG.md has a `## Unreleased` section and one `## <version> (<yyyy-mm-dd>)` section per release. A line under
 * Unreleased belongs to the first release tag that contains the commit that added it (git blame), or to the version
 * being built when no tag does yet. So a pull request only adds a line under Unreleased, and each nightly and stable
 * build files it under the right version without anyone editing the file at release time.
 *
 * A nightly build lists every version. A stable build lists stable versions only: a nightly's lines fold into the
 * stable version it led to (`0.2.1-nightly.*` into `0.2.1`).
 */

const HEADING = /^##\s+(.+?)\s*$/
const RELEASE_HEADING = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s+\((\d{4}-\d{2}-\d{2})\))?$/
const ITEM = /^[-*]\s+(.+?)\s*$/

/**
 * The sections of CHANGELOG.md. `line` is 1-based, for git blame. A line that continues the item above (indented)
 * joins it.
 * @param {string} text
 */
export function parseChangelog(text) {
  /** @type {{ text: string, line: number }[]} */
  const unreleased = []
  /** @type {{ version: string, date?: string, items: string[] }[]} */
  const releases = []
  /** @type {{ text: string, line: number }[] | string[] | null} */
  let target = null
  const lines = text.split(/\r?\n/)
  lines.forEach((raw, index) => {
    const heading = HEADING.exec(raw)
    if (heading) {
      const title = heading[1]
      if (/^unreleased$/i.test(title)) {
        target = unreleased
        return
      }
      const release = RELEASE_HEADING.exec(title)
      if (!release) throw new Error(`CHANGELOG.md line ${index + 1}: "${title}" is not "Unreleased" or "<version> (<yyyy-mm-dd>)"`)
      const section = { version: release[1], ...(release[2] ? { date: release[2] } : {}), items: [] }
      releases.push(section)
      target = section.items
      return
    }
    if (!target) return
    const item = ITEM.exec(raw)
    if (item) {
      if (target === unreleased) unreleased.push({ text: item[1], line: index + 1 })
      else target.push(item[1])
      return
    }
    // An indented line continues the item above it.
    if (/^\s+\S/.test(raw) && target.length) {
      const last = target.length - 1
      if (target === unreleased) unreleased[last].text += ` ${raw.trim()}`
      else target[last] += ` ${raw.trim()}`
    }
  })
  return { unreleased, releases }
}

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/

/** -1, 0 or 1 by SemVer precedence; a prerelease sorts before its release. */
export function compareVersions(a, b) {
  const left = VERSION.exec(a),
    right = VERSION.exec(b)
  if (!left || !right) throw new Error(`Not a version: ${!left ? a : b}`)
  for (let index = 1; index <= 3; index++) {
    const diff = Number(left[index]) - Number(right[index])
    if (diff) return diff < 0 ? -1 : 1
  }
  const lp = left[4]?.split('.') ?? [],
    rp = right[4]?.split('.') ?? []
  if (!lp.length || !rp.length) return lp.length === rp.length ? 0 : lp.length ? -1 : 1
  for (let index = 0; index < Math.max(lp.length, rp.length); index++) {
    const l = lp[index],
      r = rp[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    if (l === r) continue
    const ln = /^\d+$/.test(l),
      rn = /^\d+$/.test(r)
    if (ln && rn) return Number(l) < Number(r) ? -1 : 1
    if (ln !== rn) return ln ? -1 : 1
    return l < r ? -1 : 1
  }
  return 0
}

export const isPrerelease = (version) => version.includes('-')
const stableOf = (version) => version.replace(/-.*$/, '')

/**
 * Where each Unreleased line belongs: the oldest listed tag containing the commit that added the line.
 * @param {{ git: (args: string[]) => string, file: string, lines: number[], listed: (version: string) => boolean }} options
 * @returns {Map<number, { version: string, date: string }>} by line; lines no tag contains are absent
 */
function releasedLines({ git, file, lines, listed }) {
  const commitByLine = new Map()
  let commit = ''
  let at = 0
  for (const row of git(['blame', '--line-porcelain', '--', file]).split('\n')) {
    const header = /^([0-9a-f]{40}) \d+ (\d+)/.exec(row)
    if (header) {
      commit = header[1]
      at = Number(header[2])
    } else if (row.startsWith('\t')) {
      // A line not committed yet blames to the all-zero commit: no tag has it.
      if (!/^0+$/.test(commit)) commitByLine.set(at, commit)
    }
  }
  const releaseOf = firstReleases(git, listed)
  const dates = new Map()
  const result = new Map()
  for (const line of lines) {
    const version = releaseOf.get(commitByLine.get(line))
    if (!version) continue
    if (!dates.has(version)) dates.set(version, releaseDate(git, version))
    result.set(line, { version, date: dates.get(version) })
  }
  return result
}

/**
 * The oldest listed release that contains each commit. Reads the history once and walks it from each release, oldest
 * first: asking git which tags contain a commit reads the history again for every commit.
 * @param {(args: string[]) => string} git
 * @param {(version: string) => boolean} listed
 * @returns {Map<string, string>} version by commit; commits no listed release contains are absent
 */
function firstReleases(git, listed) {
  const releases = []
  for (const row of git(['for-each-ref', '--format=%(refname:lstrip=2) %(objectname) %(*objectname)', 'refs/tags/v*']).split('\n')) {
    const [tag, object, tagged] = row.split(' ')
    const version = tag.replace(/^v/, '')
    // An annotated tag names its commit second.
    if (VERSION.test(version) && listed(version)) releases.push({ version, commit: tagged || object })
  }
  const found = new Map()
  if (!releases.length) return found
  const parents = new Map()
  for (const row of git(['rev-list', '--parents', '--tags=v*']).split('\n')) {
    const [commit, ...rest] = row.split(' ')
    if (commit) parents.set(commit, rest)
  }
  releases.sort((a, b) => compareVersions(a.version, b.version))
  for (const { version, commit } of releases) {
    const next = [commit]
    while (next.length) {
      const at = next.pop()
      if (found.has(at)) continue
      found.set(at, version)
      next.push(...(parents.get(at) ?? []))
    }
  }
  return found
}

/** A nightly's build day is in its version; a stable release's is its tagged commit's day. */
function releaseDate(git, version) {
  const nightly = /-nightly\.(\d{4})(\d{2})(\d{2})\./.exec(version)
  return nightly ? `${nightly[1]}-${nightly[2]}-${nightly[3]}` : git(['log', '-1', '--format=%cs', `v${version}`]).trim()
}

function runGit(cwd) {
  return (args) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
}

/**
 * The changelog a build of `version` bundles: newest version first, only versions up to `version`, each with its date
 * when known and its lines. `strict` refuses to guess when git history is missing (release builds).
 * @param {{ root: string, version: string, today?: string, strict?: boolean, git?: (args: string[]) => string }} options
 * @returns {{ version: string, date?: string, items: string[] }[]}
 */
export function buildChangelog({ root, version, today = new Date().toISOString().slice(0, 10), strict = false, git = runGit(root) }) {
  const file = 'CHANGELOG.md'
  const { unreleased, releases } = parseChangelog(readFileSync(resolve(root, file), 'utf8'))
  const nightly = isPrerelease(version)
  // A stable build lists stable versions only; tags of other channels or newer than this build are not its releases.
  const listed = (candidate) => (nightly || !isPrerelease(candidate)) && compareVersions(candidate, version) <= 0

  let placed = new Map()
  if (unreleased.length) {
    let history = false
    try {
      history = git(['rev-parse', '--is-shallow-repository']).trim() === 'false'
      // A full clone made without tags (`--no-tags`) has no releases to file lines under.
      if (strict && history && !git(['tag', '--list', 'v*']).trim()) history = false
    } catch {
      history = false
    }
    if (history) {
      try {
        placed = releasedLines({ git, file, lines: unreleased.map((item) => item.line), listed })
      } catch (error) {
        // A CHANGELOG.md not committed yet has nothing to blame: its lines are this build's.
        if (strict) throw error
      }
    } else if (strict) throw new Error('CHANGELOG.md: a release build needs the full git history and its release tags (fetch-depth: 0)')
  }

  /** @type {Map<string, { version: string, date?: string, items: string[] }>} */
  const byVersion = new Map()
  const section = (key, date) => {
    let entry = byVersion.get(key)
    if (!entry) byVersion.set(key, (entry = { version: key, items: [] }))
    if (date && (!entry.date || date > entry.date)) entry.date = date
    return entry
  }
  // Unreleased lines first: they are newer than anything written under a version heading for the same version.
  for (const item of unreleased) {
    const found = placed.get(item.line)
    const key = found ? found.version : version
    section(nightly ? key : stableOf(key), found ? found.date : today).items.push(item.text)
  }
  for (const release of releases) {
    if (compareVersions(release.version, version) > 0) continue
    if (!nightly && isPrerelease(release.version) && compareVersions(stableOf(release.version), version) > 0) continue
    section(nightly ? release.version : stableOf(release.version), release.date).items.push(...release.items)
  }
  // Newer nightlies come first within a folded stable version because `releases` is newest first.
  return [...byVersion.values()].filter((entry) => entry.items.length).sort((a, b) => compareVersions(b.version, a.version))
}
