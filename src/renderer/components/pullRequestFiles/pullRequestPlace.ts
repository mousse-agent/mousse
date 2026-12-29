import { COMMIT_SHA, type PullRequestFile } from '../../../shared/pullRequestFiles'
import type { LinePlace } from './filesModel'

/** The part of a pull request's page an address names. */
export type PullRequestPlace =
  | { view: 'commits' }
  | {
      view: 'files'
      commit: string | null
      /** GitHub names a file by the SHA-256 of its path (`hash`). */
      file?: ({ hash: string } | { path: string }) & { line: LinePlace | null }
      /** A line comment, by its number. */
      comment?: string
    }

/**
 * Where in a pull request a github.com address leads: `/pull/7/files#diff-<hash>R40`, `/pull/7/commits/<sha>`, a line
 * comment under its files. Null for its first page, and for anything else.
 */
export function pullRequestPlace(address: string): PullRequestPlace | null {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return null
  }
  const [, , kind, , page, part] = url.pathname.split('/').filter((segment, index) => index > 0 || segment !== '')
  if (kind !== 'pull') return null
  const commit = part !== undefined && COMMIT_SHA.test(part) ? part : null
  if (page === 'commits' && !commit) return { view: 'commits' }
  if (page !== 'files' && page !== 'changes' && page !== 'commits') return null
  const file = /^#diff-([0-9a-f]{64})(?:([LR])(\d{1,9}))?/.exec(url.hash)
  if (file) {
    const line = file[3] ? { side: file[2] === 'L' ? 'deletions' as const : 'additions' as const, line: Number(file[3]) } : null
    return { view: 'files', commit, file: { hash: file[1], line } }
  }
  const comment = /^#(?:discussion_)?r(\d{1,20})$/.exec(url.hash)
  return { view: 'files', commit, ...(comment ? { comment: comment[1] } : {}) }
}

/** The file a place names. */
export async function fileOfPlace(files: readonly PullRequestFile[], place: { hash: string } | { path: string }): Promise<PullRequestFile | null> {
  if ('path' in place) return files.find(({ path }) => path === place.path) ?? null
  for (const file of files) {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(file.path)))
    if ([...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('') === place.hash) return file
  }
  return null
}
