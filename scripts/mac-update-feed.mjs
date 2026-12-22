#!/usr/bin/env node
// Writes the macOS update feed a release carries (latest-mac.yml on stable releases, nightly-mac.yml on nightlies)
// from the one the arm64 build writes (release/latest-mac.yml). Releases have no Intel build.
//
//   node scripts/mac-update-feed.mjs to-json <latest-mac.yml> <out.json>   (needs node_modules, for `yaml`)
//   node scripts/mac-update-feed.mjs release <out.yml> <feed.json>         (no dependencies)
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The oldest macOS the app runs on (Electron 44 needs macOS 13), as electron-updater compares it: with `os.release()`,
 * which on a Mac is the Darwin version (macOS 13 is Darwin 22). A Mac on an older system then does not download the
 * update, instead of installing an app that won't open. package.json's mac.minimumSystemVersion (13.0) is the same
 * limit, for the app itself.
 */
export const MINIMUM_DARWIN_VERSION = '22.0.0'

/**
 * The feed a release carries: the build's own, with the oldest macOS the update runs on. Throws unless it has one zip
 * and every file is named arm64: that name is how electron-updater keeps an Intel Mac from taking it.
 */
export function releaseMacFeed(feed) {
  const zips = (feed.files ?? []).filter((file) => typeof file.url === 'string' && file.url.endsWith('.zip'))
  if (zips.length !== 1) throw new Error(`The macOS feed for ${feed.version} has ${zips.length} zips, not one`)
  for (const file of feed.files) {
    if (!file.url.includes('arm64')) throw new Error(`The macOS update file ${file.url} is not named arm64`)
  }
  const { version, files, path, sha512, releaseDate } = feed
  return { version, files, path, sha512, ...(releaseDate ? { releaseDate } : {}), minimumSystemVersion: MINIMUM_DARWIN_VERSION }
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
  if (command === 'release' && args.length === 2) {
    const yaml = feedToYaml(releaseMacFeed(JSON.parse(readFileSync(args[1], 'utf8'))))
    writeFileSync(args[0], yaml)
    process.stdout.write(yaml)
    return
  }
  throw new Error('Usage: mac-update-feed.mjs to-json <in.yml> <out.json> | release <out.yml> <feed.json>')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv.slice(2))
  } catch (error) {
    console.error(`[mac-update-feed] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
