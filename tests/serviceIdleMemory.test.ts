import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { actionsFileCounts, readActions, readActionsCopy, writeActions } from '../src/mms/actions/actionsFile'
import type { ThreadAction } from '../src/shared/threadActions'

describe('the actions file', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
  function threadDirectory(): string {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-actions-'))
    dirs.push(dir)
    return dir
  }
  const actions = [{ id: 'a1', kind: 'turn', text: 'x'.repeat(10_000) }, { id: 'a2', kind: 'turn', text: 'second' }] as unknown as ThreadAction[]

  it('skips a write that leaves the bytes as they are, and makes one that changes them', () => {
    const dir = threadDirectory()
    writeActions(dir, actions)
    readActions(dir)
    const writes = actionsFileCounts.writes
    writeActions(dir, structuredClone(actions))
    expect(actionsFileCounts.writes).toBe(writes)
    writeActions(dir, [...actions, { id: 'a3', kind: 'turn', text: 'third' } as unknown as ThreadAction])
    expect(actionsFileCounts.writes).toBe(writes + 1)
    expect(readActions(dir).map((action) => (action as unknown as { id: string }).id)).toEqual(['a1', 'a2', 'a3'])
  })

  it('gives a copy the caller may change without changing the cached actions', () => {
    const dir = threadDirectory()
    writeActions(dir, actions)
    const shared = readActions(dir)
    const reads = actionsFileCounts.reads
    const copy = readActionsCopy(dir)
    expect(actionsFileCounts.reads).toBe(reads)
    ;(copy[0] as unknown as { text: string }).text = 'changed'
    copy.pop()
    expect(readActions(dir)).toBe(shared)
    expect(readActions(dir)).toEqual(actions)
  })
})
