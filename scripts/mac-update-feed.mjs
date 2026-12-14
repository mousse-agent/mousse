#!/usr/bin/env node
// Joins the update feeds the arm64 and x64 macOS builds each write (release/latest-mac.yml) into the one feed a
// release carries: latest-mac.yml on stable releases, nightly-mac.yml on nightlies. electron-updater on a Mac picks
// the zip for its architecture from that feed's files: arm64 Macs take the files whose name has "arm64", Intel
// Macs the others.
//
//   node scripts/mac-update-feed.mjs to-json <latest-mac.yml> <out.json>   (needs node_modules, for `yaml`)
//   node scripts/mac-update-feed.mjs merge <out.yml> <feed.json>...        (no dependencies)
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ARCHES = ['arm64', 'x64']

/**
 * The oldest macOS the app runs on (Electron 44 needs macOS 13), as electron-updater compares it: with `os.release()`,
 * which on a Mac is the Darwin version (macOS 13 is Darwin 22). A Mac on an older system then does not download the
 * update, instead of installing an app that won't open. package.json's mac.minimumSystemVersion (13.0) is the same
 * limit, for the app itself.
 */
export const MINIMUM_DARWIN_VERSION = '22.0.0'

/** The architecture a feed's zip is for, from its name (`Mousse-<version>-<arch>-mac.zip`). */
function zipArch(url) {
  return ARCHES.find((arch) => url.endsWith(`-${arch}-mac.zip`))
}

/**
 * One feed from the per-architecture feeds: every file of each, the version they share, the newest release date and
 * the oldest macOS the update runs on.
 * Throws when the versions differ, an architecture is missing or doubled, or an x64 file's name says arm64.
 */
export function mergeMacFeeds(feeds) {
  if (feeds.length === 0) throw new Error('No macOS update feeds to merge')
  const version = feeds[0].version
  const byArch = new Map()
  for (const feed of feeds) {
    if (feed.version !== version) throw new Error(`The macOS feeds name different versions: ${version} and ${feed.version}`)
    const zips = (feed.files ?? []).filter((file) => typeof file.url === 'string' && file.url.endsWith('.zip'))
    if (zips.length !== 1) throw new Error(`A macOS feed for ${version} has ${zips.length} zips, not one`)
    const arch = zipArch(zips[0].url)
    if (!arch) throw new Error(`The macOS update zip ${zips[0].url} does not name its architecture`)
    if (byArch.has(arch)) throw new Error(`Two macOS feeds have the ${arch} zip`)
    for (const file of feed.files) {
      if (arch !== 'arm64' && file.url.includes('arm64')) throw new Error(`The ${arch} file ${file.url} names arm64`)
    }
    byArch.set(arch, feed)
  }
  const missing = ARCHES.filter((arch) => !byArch.has(arch))
  if (missing.length > 0) throw new Error(`No macOS feed for ${missing.join(', ')}`)
  const ordered = ARCHES.map((arch) => byArch.get(arch))
  // The top-level path and sha512 are read only by updaters too old to read files; they name the Intel zip.
  const intel = byArch.get('x64')
  const releaseDate = ordered.map((feed) => feed.releaseDate).filter(Boolean).sort().at(-1)
  return {
    version,
    files: ordered.flatMap((feed) => feed.files),
    path: intel.path,
    sha512: intel.sha512,
    ...(releaseDate ? { releaseDate } : {}),
    minimumSystemVersion: MINIMUM_DARWIN_VERSION
  }
}

/** A feed as YAML: strings quoted as JSON (which YAML reads), numbers bare, files as a list of maps. */
export function feedToYaml(feed) {
  const scalar = (value) => (typeof value === 'number' ? String(value) : JSON.stringify(String(value)))
  const lines = []
  for (const [key, value] of Object.entries(feed)) {
    if (!Array.isArray(value)) {
      lines.push(`${key}: ${scalar(value)}`)
      continue
    }
    lines.push(`${key}:`)
    for (const item of value) {
      Object.entries(item).forEach(([field, fieldValue], index) => {
        lines.push(`${index === 0 ? '  - ' : '    '}${field}: ${scalar(fieldValue)}`)
      })
    }
  }
  return `${lines.join('\n')}\n`
}

async function main([command, ...args]) {
  if (command === 'to-json' && args.length === 2) {
    const { parse } = await import('yaml')
    writeFileSync(args[1], `${JSON.stringify(parse(readFileSync(args[0], 'utf8')), null, 2)}\n`)
    return
  }
  if (command === 'merge' && args.length >= 2) {
    const [out, ...inputs] = args
    const merged = mergeMacFeeds(inputs.map((input) => JSON.parse(readFileSync(input, 'utf8'))))
    writeFileSync(out, feedToYaml(merged))
    process.stdout.write(feedToYaml(merged))
    return
  }
  throw new Error('Usage: mac-update-feed.mjs to-json <in.yml> <out.json> | merge <out.yml> <feed.json>...')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(`[mac-update-feed] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
