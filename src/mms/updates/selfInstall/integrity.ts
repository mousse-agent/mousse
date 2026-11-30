import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { isReleaseVersion } from '../../../shared/remoteUpdates'
import { replaceFile } from './linuxLayout'

/**
 * What a version folder was made from: the release file (its name, and its SHA-256 as the release's SHA256SUMS
 * lists it) and, where the folder holds the file unpacked, a digest of the unpacked tree taken right after unpacking
 * the verified file. A kept version is used again (Roll back, an update to a version staged before) only once it
 * still matches this record; otherwise it is downloaded and checked again. A folder without a record was not made
 * from checked release bytes (the version installed by hand, say) and is never run or switched to as it is.
 */
export interface ReleaseRecord {
  version: string
  asset: string
  sha256: string
  /** `treeDigest` of the unpacked folder, for a version kept unpacked (Linux). */
  tree?: string
}

export const RECORD_FILE = '.mousse-release.json'
const SHA256 = /^[0-9a-f]{64}$/u

export function writeReleaseRecord(directory: string, record: ReleaseRecord): void {
  replaceFile(join(directory, RECORD_FILE), `${JSON.stringify(record)}\n`, 0o600)
}

export function readReleaseRecord(directory: string): ReleaseRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(join(directory, RECORD_FILE), 'utf8')) as Partial<ReleaseRecord>
    if (!isReleaseVersion(value.version) || typeof value.asset !== 'string' || typeof value.sha256 !== 'string' || !SHA256.test(value.sha256)) return undefined
    if (value.tree !== undefined && (typeof value.tree !== 'string' || !SHA256.test(value.tree))) return undefined
    return { version: value.version, asset: value.asset, sha256: value.sha256, ...(value.tree ? { tree: value.tree } : {}) }
  } catch {
    return undefined
  }
}

export function fileSha256(path: string, from: Pick<typeof import('node:fs'), 'createReadStream'> = fs): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    from.createReadStream(path)
      .on('error', reject)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * One digest of everything under `directory`: each entry's path, kind, executable bits, and its content (a file) or
 * target (a link), in a fixed order. Anything changed, added or removed changes it. `skip` names top-level entries
 * left out (the record itself).
 */
export async function treeDigest(directory: string, skip: readonly string[] = [RECORD_FILE]): Promise<string> {
  return digest(directory, skip)
}

/**
 * The file system without Electron's archive support (`original-fs`): an `.asar` archive is one file here, hashed
 * byte for byte, where Electron's own `fs` would show it as a folder of what it holds.
 */
function plainFs(): typeof import('node:fs') {
  if (!process.versions.electron) return fs
  try {
    return createRequire(typeof __filename === 'string' ? __filename : import.meta.url)('original-fs') as typeof import('node:fs')
  } catch {
    return fs
  }
}

async function digest(directory: string, skip: readonly string[]): Promise<string> {
  const { lstatSync, readdirSync, readlinkSync } = plainFs()
  const outer = createHash('sha256')
  const walk = async (relative: string): Promise<void> => {
    const names = readdirSync(join(directory, relative)).sort()
    for (const name of names) {
      if (!relative && skip.includes(name)) continue
      const path = relative ? `${relative}/${name}` : name
      const full = join(directory, path)
      const stat = lstatSync(full)
      const exec = (stat.mode & 0o111).toString(8)
      if (stat.isSymbolicLink()) outer.update(`l ${path} ${readlinkSync(full)}\n`)
      else if (stat.isDirectory()) {
        outer.update(`d ${path} ${exec}\n`)
        await walk(path)
      } else if (stat.isFile()) outer.update(`f ${path} ${exec} ${stat.size} ${await fileSha256(full)}\n`)
      else outer.update(`o ${path}\n`)
    }
  }
  await walk('')
  return outer.digest('hex')
}
