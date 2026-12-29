import { useEffect } from 'react'
import type { PullRequestTarget } from '../../../shared/pullRequestChanges'
import { changeLineComment, pageDraft, usePageDraft, type PendingLineComment } from '../../stores/pullRequestDrafts'
import { currentPullRequestFiles, listKey, readPullRequestFile, usePullRequestFilesStore } from '../../stores/pullRequestFilesStore'
import { findAnchor, inParts, sideLines } from './lineComments'

/** Whether the lines of a comment were looked for in this commit. A push can also bring back the code it was written on. */
const isPlaced = ({ head, lostIn }: PendingLineComment, commit: string): boolean => (lostIn ?? head) === commit

/**
 * Finds the lines of a page's unsent comments in its newest commit, after a push: a comment whose lines moved goes with
 * them, and one whose lines changed is marked, stays, and is not sent. Returns that commit, which every comment that can
 * be sent is then on. Throws when the files can't be read.
 */
export async function placeLines(draft: string, target: PullRequestTarget, headSha: string): Promise<string> {
  const { headSha: head, files } = await currentPullRequestFiles(target, headSha)
  const waiting = pageDraft(draft).lines.filter((line) => !isPlaced(line, head))
  await Promise.all(waiting.map(async (line) => {
    const at = await placeIn(line)
    changeLineComment(draft, line.id, at === null
      ? { lostIn: head }
      : { head, lostIn: undefined, line: at + line.anchor.lines.length - 1, startLine: line.anchor.lines.length > 1 ? at : undefined })
  }))
  return head

  async function placeIn(line: PendingLineComment): Promise<number | null> {
    const file = files.find((candidate) => candidate.path === line.path)
    if (!file) return null
    const side = line.side === 'LEFT' ? 'deletions' : 'additions'
    const at = findAnchor(line.anchor, sideLines(await readPullRequestFile(target, { path: file.path, headSha: head, commit: null }), side))
    return at !== null && inParts(file, { side, start: at, end: at + line.anchor.lines.length - 1 }) ? at : null
  }
}

/** Does that for the page that is shown. A read that fails is tried again before the review is sent. */
export function usePlacedLines(draft: string | null, target: PullRequestTarget | null, headSha: string): void {
  // The files can be newer than the page around them.
  const listed = usePullRequestFilesStore((state) => (target ? state.files[listKey(target)] : undefined))
  const head = (listed?.askedAt === headSha && listed.value?.headSha) || headSha
  const waiting = usePageDraft(draft ?? '', ({ lines }) => lines.some((line) => !isPlaced(line, head)))
  useEffect(() => {
    if (waiting && draft && target) void placeLines(draft, target, head).catch(() => undefined)
  }, [waiting, draft, head])
}
