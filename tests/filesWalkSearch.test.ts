import { describe, expect, it } from 'vitest'
import { walkSearch, type WalkSearchProgress } from '../src/renderer/components/filesWalkSearch'
import type { FileEntry } from '../src/shared/types'

const run = (query: string, list: (dir: string) => Promise<FileEntry[]>, over: Partial<Parameters<typeof walkSearch>[0]> = {}) => {
  const reports: WalkSearchProgress[] = []
  const controller = new AbortController()
  const done = walkSearch({ query, list, signal: controller.signal, onProgress: (report) => reports.push(report), ...over })
  return { done, reports, controller }
}

describe('searching a folder without an index (a walk)', () => {
  it('leaves out a folder that does not answer in time, and never hangs on it', async () => {
    const list = async (dir: string): Promise<FileEntry[]> => {
      if (dir === 'net') return new Promise(() => {})
      return dir === '' ? [{ name: 'net', path: 'net', kind: 'directory' }, { name: 'here.md', path: 'here.md', kind: 'file' }] : []
    }
    const result = await run('here', list, { folderTimeoutMs: 20 }).done
    expect(result?.results.map((r) => r.path)).toEqual(['here.md'])
    expect(result?.skipped).toBe(1)
  })
})
