/**
 * The record that "Let phones in without asking" was settled on this computer: an owner's Off must reach the disk even
 * when the first write failed, or the next start would turn the default on again (PR #3263 review, R4).
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { autoAllowMarker } from '../../src/mms/netEngine/autoAllowMarker'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function folder(): string {
  const dir = mkdtempSync(join(tmpdir(), 'auto-allow-'))
  dirs.push(dir)
  return dir
}

describe('autoAllowMarker', () => {
  it('starts unsettled, and a settle is read back by the next start', () => {
    const path = join(folder(), 'net-engine', 'account-auto-allow.json')
    const first = autoAllowMarker(path)
    expect(first.settled()).toBe(false)
    expect(first.settle()).toBe(true)
    expect(first.settled()).toBe(true)
    expect(autoAllowMarker(path).settled()).toBe(true)
  })

  it('a write that failed is written at the next settle', () => {
    const root = folder()
    // A file where the folder should be: the first write fails.
    writeFileSync(join(root, 'net-engine'), 'in the way')
    const path = join(root, 'net-engine', 'account-auto-allow.json')
    const marker = autoAllowMarker(path)
    expect(marker.settle()).toBe(false)
    expect(marker.settled()).toBe(true)
    expect(autoAllowMarker(path).settled()).toBe(false)
    // Storage recovers; the owner then turns the setting off, which settles again.
    rmSync(join(root, 'net-engine'))
    expect(marker.settle()).toBe(true)
    expect(autoAllowMarker(path).settled()).toBe(true)
  })
})
