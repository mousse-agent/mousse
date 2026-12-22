import { describe, expect, it } from 'vitest'
import { parseIgnoredListing } from '../src/mms/worktree/ignoredContent'

describe('normalizing Git ignored listings', () => {
  it.each([
    ['drops a parent directory entry when a file child is also listed (.env only inside build/)', 'build/\0build/.env\0', ['build/.env']],
    ['drops a parent directory entry when a glob child is listed (build/*)', 'build/\0build/a\0build/b\0', ['build/a', 'build/b']],
    ['drops a parent directory entry when a rebuildable subdirectory is listed (node_modules/ only inside build/)', 'build/\0build/node_modules/\0', ['build/node_modules/']],
    ['drops nested ancestor directory entries when a deeper child is listed', 'a/\0a/build/\0a/build/.env\0', ['a/build/.env']],
    ['keeps an explicitly ignored rebuildable directory with no descendant entries', 'build/\0', ['build/']],
    ['keeps a directory entry when a sibling only shares the same string prefix', 'build/\0build-2/file.txt\0', ['build/', 'build-2/file.txt']]
  ])('%s', (_name, stdout, expectedEntries) => {
    expect(parseIgnoredListing(stdout)).toEqual(expectedEntries)
  })
})
