import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { atomicWriteJsonSync } from '../data/AtomicFs'

/**
 * `account-auto-allow.json` in a profile's engine folder: "Let phones in without asking" was settled here (turned on
 * by default once, or set by the owner), so it is never turned on by default again. Settled is kept in memory at once;
 * a write that failed is tried again at the next settle, so an owner's later Off still reaches the disk. `settle`
 * says whether the record is on disk.
 */
export function autoAllowMarker(path: string): { settled(): boolean; settle(): boolean } {
  let settled: boolean | undefined
  let written = false
  const read = (): boolean => {
    if (settled === undefined) {
      try {
        const value = JSON.parse(readFileSync(path, 'utf8')) as { settled?: unknown }
        settled = written = value?.settled === true
      } catch {
        settled = false
      }
    }
    return settled
  }
  return {
    settled: read,
    settle() {
      read()
      settled = true
      if (written) return true
      try {
        mkdirSync(dirname(path), { recursive: true })
        atomicWriteJsonSync(path, { settled: true })
        written = true
      } catch {
        // Kept for this run; written at the next settle.
      }
      return written
    }
  }
}
