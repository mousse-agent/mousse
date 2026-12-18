import { describe, expect, it } from 'vitest'
import { lowerPath } from '../src/shared/fuzzyPath'
import type { WorkspaceIndexSnapshot } from '../src/mms/files/WorkspaceIndex'
import { searchWorkspacePaths } from '../src/mms/files/WorkspaceSearch'

const ROOT = process.platform === 'win32' ? 'C:\\repo' : '/repo'

function snapshot(files: string[], folders: string[] = []): WorkspaceIndexSnapshot {
  return {
    root: ROOT,
    source: 'git',
    files,
    folders,
    lowerFiles: files.map(lowerPath),
    lowerFolders: folders.map(lowerPath),
    builtAt: 0,
    truncated: false,
    complete: true
  }
}

describe('searchWorkspacePaths', () => {
  it('drops a path that escapes the root', async () => {
    const result = await searchWorkspacePaths(snapshot(['../escape/secret.txt', 'a/../../secret-outside.txt', 'src/secret.txt']), 'secret', { limit: 10 })
    expect(result.results.map((entry) => entry.path)).toEqual(['src/secret.txt'])
  })
})
