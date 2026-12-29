import { pullRequestIdentityKey, type PullRequestIdentity } from '../../../shared/pullRequests'
import type { PullRequestFile } from '../../../shared/pullRequestFiles'
import type { FileComparison } from '../changes/fileDiff'
import { viewedKey } from '../changes/changesModel'
import type { PullRequestLineThread } from '../pullRequestPanelLogic'

/** Lines changed in one file that start folded: it takes a while to read and to draw, and is rarely read whole. */
export const FOLDED_LINES = 1_000
/** Below this the tree gives its room to the diff and becomes a menu. */
export const TREE_MIN_WIDTH = 700

export type TreeRow =
  | { kind: 'folder'; path: string; open: boolean }
  | { kind: 'file'; file: PullRequestFile; name: string; inFolder: boolean }

export const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1)
/** With its last slash; empty for a file of the repository's own folder. */
export const folderOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1)

/**
 * The files under their folders, each folder one row with its whole path: a nested tree spends more rows on folders and,
 * a few levels down, most of the width a name needs. The repository's own files come last.
 */
export function treeRows(files: readonly PullRequestFile[], closed: ReadonlySet<string>): TreeRow[] {
  const folders = new Map<string, PullRequestFile[]>()
  for (const file of files) {
    const folder = folderOf(file.path)
    const inside = folders.get(folder)
    if (inside) inside.push(file)
    else folders.set(folder, [file])
  }
  const paths = [...folders.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a < b ? -1 : 1))
  return paths.flatMap((path) => {
    const inFolder = path !== ''
    const open = !closed.has(path)
    const rows: TreeRow[] = inFolder ? [{ kind: 'folder', path, open }] : []
    if (!open) return rows
    return rows.concat(folders.get(path)!.sort((a, b) => (a.path < b.path ? -1 : 1)).map((file) => ({ kind: 'file', file, name: fileName(file.path), inFolder })))
  })
}

/** The files in the tree's order, which Next and Previous follow, folded or not. */
export function inTreeOrder(files: readonly PullRequestFile[]): PullRequestFile[] {
  return treeRows(files, new Set()).flatMap((row) => (row.kind === 'file' ? [row.file] : []))
}

const TEST_FOLDER = /(?:^|\/)(?:tests?|__tests__|__snapshots__|__mocks__|specs?|e2e|testdata|fixtures?)\//i
const TEST_NAME = /(?:[._-](?:test|spec|e2e)\.[^/]+|(?:^|\/)(?:test_[^/]+\.py|[^/]+Tests?\.(?:java|kt|cs|swift)|conftest\.py))$/

export function isTestPath(path: string): boolean {
  return TEST_FOLDER.test(path) || TEST_NAME.test(path)
}

/** Which files the tree lists. A search looks at all of them; tests stay when there is nothing else, and the open file always. */
export function listedFiles(files: readonly PullRequestFile[], { query, showTests, open }: { query: string; showTests: boolean; open: string | null }): { shown: PullRequestFile[]; tests: number } {
  const needle = query.trim().toLowerCase()
  if (needle) return { shown: files.filter((file) => file.path.toLowerCase().includes(needle)), tests: 0 }
  const tests = files.filter((file) => isTestPath(file.path)).length
  if (tests === files.length) return { shown: [...files], tests: 0 }
  return { shown: showTests ? [...files] : files.filter((file) => file.path === open || !isTestPath(file.path)), tests }
}

/** Marks of a pull request's files; one commit's are its own, since it shows only a part of the file's changes. */
export function pullRequestViewedKey(identity: PullRequestIdentity, commit: string | null, path: string): string {
  return viewedKey(`pull\u0000${pullRequestIdentityKey(identity)}`, commit ?? 'all', path)
}

export interface LinePlace {
  side: 'additions' | 'deletions'
  line: number
}

export function threadPlace(thread: PullRequestLineThread): LinePlace | null {
  return thread.line === null ? null : { side: thread.side === 'LEFT' ? 'deletions' : 'additions', line: thread.line }
}

type Metadata = NonNullable<FileComparison['metadata']>

/** Whether the diff draws a line without someone asking for more lines. */
export function isDrawn(metadata: Metadata, { side, line }: LinePlace): boolean {
  return metadata.hunks.some((hunk) => {
    const [start, count] = side === 'additions' ? [hunk.additionStart, hunk.additionCount] : [hunk.deletionStart, hunk.deletionCount]
    return line >= start && line < start + count
  })
}

/** The hidden lines a line is among: the gap before hunk `index` (or after the last one) and how many lines it hides. */
export function gapAround(metadata: Metadata, { side, line }: LinePlace): { index: number; lines: number } | null {
  const total = side === 'additions' ? metadata.additionLines.length : metadata.deletionLines.length
  if (line < 1 || line > total || isDrawn(metadata, { side, line })) return null
  let end = 0
  for (const [index, hunk] of metadata.hunks.entries()) {
    const [start, count] = side === 'additions' ? [hunk.additionStart, hunk.additionCount] : [hunk.deletionStart, hunk.deletionCount]
    if (line < start) return { index, lines: start - 1 - end }
    end = start + count - 1
  }
  return { index: metadata.hunks.length, lines: total - end }
}
