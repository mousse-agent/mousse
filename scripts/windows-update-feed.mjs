#!/usr/bin/env node
// Writes the one Windows update feed a release carries (latest.yml on stable releases, nightly.yml on nightlies)
// from the ones the x64 and the arm64 build write. Each comes as JSON from `mac-update-feed.mjs to-json`.
//
//   node scripts/windows-update-feed.mjs <out.yml> <x64.json> [arm64.json]   (no dependencies)
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { feedToYaml } from './mac-update-feed.mjs'

/** The one installer a build's own feed names, which must be exactly `name` and carry its hash and size. */
function installerOf(feed, name) {
  const [file, ...others] = feed.files ?? []
  if (others.length > 0 || file?.url !== name) {
    throw new Error(`The Windows feed for ${feed.version} names ${(feed.files ?? []).map(({ url }) => url).join(', ') || 'nothing'}, not ${name}`)
  }
  if (!file.sha512 || !file.size) throw new Error(`The Windows feed for ${feed.version} has no hash or size for ${name}`)
  return file
}

/**
 * Windows reads the same feed on every architecture. electron-updater takes the first .exe with the running
 * architecture in its name, else the first .exe. The x64 installer names none, so it must come first: after the
 * arm64 one, x64 computers would download that. For the same reason there is no feed without the x64 installer.
 * Without the arm64 one (its build failed), Mousse on arm64 waits for a later release (`requireArm64Installer`).
 */
export function releaseWindowsFeed(x64, arm64) {
  const { version, releaseDate } = x64
  const first = installerOf(x64, `Mousse.Setup.${version}.exe`)
  if (arm64 && arm64.version !== version) throw new Error(`The Windows feeds are for ${version} and ${arm64.version}`)
  const files = arm64 ? [first, installerOf(arm64, `Mousse.Setup.${version}-arm64.exe`)] : [first]
  return { version, files, path: first.url, sha512: first.sha512, ...(releaseDate ? { releaseDate } : {}) }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [out, ...feeds] = process.argv.slice(2)
    if (!out || feeds.length < 1 || feeds.length > 2) throw new Error('Usage: windows-update-feed.mjs <out.yml> <x64.json> [arm64.json]')
    const yaml = feedToYaml(releaseWindowsFeed(...feeds.map((file) => JSON.parse(readFileSync(file, 'utf8')))))
    writeFileSync(out, yaml)
    process.stdout.write(yaml)
  } catch (error) {
    console.error(`[windows-update-feed] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
