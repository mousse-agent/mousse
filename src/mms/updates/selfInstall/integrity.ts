import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import { readFileSync } from 'node:fs'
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
  /** The release file's SHA-256, as its SHA256SUMS lists it; absent only for a copy of the running version. */
  sha256?: string
  /** `treeDigest` of the unpacked folder, for a version kept unpacked (Linux's folder, macOS's bundle). */
  tree?: string
  /**
   * `running`: a copy of the version that ran (macOS keeps the running bundle for Roll back), digested right after it
   * was copied and its signature checked; it has a tree and no release checksum.
   */
  source?: 'running'
}

export const RECORD_FILE = '.mousse-release.json'
const SHA256 = /^[0-9a-f]{64}$/u

export function writeReleaseRecord(directory: string, record: ReleaseRecord): void {
  replaceFile(join(directory, RECORD_FILE), `${JSON.stringify(record)}\n`, 0o600)
}

export function readReleaseRecord(directory: string): ReleaseRecord | undefined {
  try {
    const value = JSON.parse(readFileSync(join(directory, RECORD_FILE), 'utf8')) as Partial<ReleaseRecord>
    if (!isReleaseVersion(value.version) || typeof value.asset !== 'string') return undefined
    if (value.tree !== undefined && (typeof value.tree !== 'string' || !SHA256.test(value.tree))) return undefined
    const running = value.source === 'running'
    if (running ? value.sha256 !== undefined || value.tree === undefined : typeof value.sha256 !== 'string' || !SHA256.test(value.sha256)) return undefined
    return {
      version: value.version,
      asset: value.asset,
      ...(value.sha256 ? { sha256: value.sha256 } : {}),
      ...(value.tree ? { tree: value.tree } : {}),
      ...(running ? { source: 'running' as const } : {})
    }
  } catch {
    return undefined
  }
}

/**
 * Runs `call` (synchronous) without Electron's archive layer, so an `.asar` archive is a plain file to it. Switched
 * back before anything else can run: nothing else in the process ever sees it off.
 */
function plain<T>(call: () => T): T {
  const electron = process as NodeJS.Process & { noAsar?: boolean }
  const before = electron.noAsar
  electron.noAsar = true
  try {
    return call()
  } finally {
    electron.noAsar = before
  }
}

const CHUNK = 1024 * 1024

/** The SHA-256 of a file's bytes, read in chunks (an `.asar` archive too, byte for byte), yielding between chunks. */
export async function fileSha256(path: string): Promise<string> {
  const hash = createHash('sha256')
  const fd = plain(() => fs.openSync(path, 'r'))
  try {
    const buffer = Buffer.alloc(CHUNK)
    for (let n = 0; ; n++) {
      const read = fs.readSync(fd, buffer, 0, CHUNK, null)
      if (read === 0) break
      hash.update(buffer.subarray(0, read))
      if (n % 16 === 15) await new Promise((resolve) => setImmediate(resolve))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

/**
 * One digest of everything under `directory`: each entry's path, kind, executable bits, and its content (a file) or
 * target (a link), in a fixed order. Anything changed, added or removed changes it. `skip` names top-level entries
 * left out (the record itself). An `.asar` archive counts as the file it is.
 */
export async function treeDigest(directory: string, skip: readonly string[] = [RECORD_FILE]): Promise<string> {
  const outer = createHash('sha256')
  const walk = async (relative: string): Promise<void> => {
    const names = plain(() => fs.readdirSync(join(directory, relative))).sort()
    for (const name of names) {
      if (!relative && skip.includes(name)) continue
      const path = relative ? `${relative}/${name}` : name
      const full = join(directory, path)
      const stat = plain(() => fs.lstatSync(full))
      const exec = (stat.mode & 0o111).toString(8)
      if (stat.isSymbolicLink()) outer.update(`l ${path} ${plain(() => fs.readlinkSync(full))}\n`)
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
