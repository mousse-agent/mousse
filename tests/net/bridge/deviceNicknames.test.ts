/**
 * A name given a device on this computer only (Settings → Devices, `bridge nickname`): kept in the profile, it shows in
 * place of the device's own name in every list this computer reads (`bridge.nodes`, the computers whose threads and
 * bots are listed, one device's name), while the list served to another computer keeps the device's own name.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DeviceNicknames } from '../../../src/mms/bridge/deviceNicknames'
import { newId, type NodeId } from '../../../src/shared/net'

const SELF = newId('node') as NodeId
const DESK = newId('node') as NodeId
const LAPTOP = newId('node') as NodeId
const PAIRED = newId('node') as NodeId

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function profileDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mousse-nicknames-'))
  dirs.push(dir)
  return dir
}

describe('a device nickname', () => {
  it('never saves over a file of names it could not read', () => {
    const dir = profileDir()
    const file = join(dir, 'device-nicknames.json')
    writeFileSync(file, '{ not json')
    expect(() => new DeviceNicknames(dir).set(DESK, 'Work desk')).toThrow()
    expect(readFileSync(file, 'utf8')).toBe('{ not json')
  })
})
