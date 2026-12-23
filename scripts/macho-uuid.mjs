import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

// macOS finds out which app a process belongs to, for the Local Network permission, by the build ID (LC_UUID) in the
// app's main executable, which must be unique (Apple TN3179 and TN3178). Ours is Electron's own launcher renamed, so
// without this every app on the same Electron version has the same ID, and macOS can refuse Mousse the local network
// because of another app's permission (electron/electron#55101).
const MH_MAGIC_64 = 0xfeedfacf
const LC_UUID = 0x1b
const HEADER_SIZE = 32

/** The same in every build: an ID that changed with the version would make macOS meet a new program at each update. */
function uuidFor(appId, cpuType) {
  const uuid = createHash('sha256').update(`${appId}\0${cpuType}`).digest().subarray(0, 16)
  uuid[6] = (uuid[6] & 0x0f) | 0x80 // RFC 9562 version 8 (custom)
  uuid[8] = (uuid[8] & 0x3f) | 0x80 // RFC 9562 variant
  return uuid
}

/** Gives a Mach-O executable the build ID of `appId` and its processor type. Changes only those 16 bytes. */
export function setMachoUuid(executable, appId) {
  const file = readFileSync(executable)
  if (file.length < HEADER_SIZE || file.readUInt32LE(0) !== MH_MAGIC_64)
    throw new Error(`${executable} is not a 64-bit Mach-O file for one processor type`)
  const end = HEADER_SIZE + file.readUInt32LE(20)
  let offset = HEADER_SIZE
  for (let left = file.readUInt32LE(16); left > 0 && offset + 8 <= end; left -= 1) {
    const size = file.readUInt32LE(offset + 4)
    if (file.readUInt32LE(offset) === LC_UUID && size === 24) {
      uuidFor(appId, file.readUInt32LE(4)).copy(file, offset + 8)
      writeFileSync(executable, file)
      return
    }
    if (size < 8) break
    offset += size
  }
  throw new Error(`${executable} has no build ID (LC_UUID) to replace`)
}

/**
 * Signs the changed executable ad hoc. Builds without a certificate are not signed later, and Apple silicon ends a
 * program whose signature no longer matches. It is signed as a copy outside the app, because inside it `codesign`
 * would check the whole, still unsigned app.
 */
export function signAdHoc(executable) {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-macho-'))
  try {
    const copy = join(dir, basename(executable))
    copyFileSync(executable, copy)
    const result = spawnSync('codesign', ['--force', '--sign', '-', copy], { stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`codesign failed for ${executable} (exit ${result.status ?? 'unknown'})`)
    copyFileSync(copy, executable)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
