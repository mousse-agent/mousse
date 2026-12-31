import type { GuideStep, PullRequestGuide } from '../../../shared/pullRequestGuide'
import type { PullRequestFile } from '../../../shared/pullRequestFiles'
import type { CommitList } from '../../stores/pullRequestFilesStore'
import { countText } from '../pullRequestHeaderLogic'

/** The files of a step the pull request still changes: the ones its circle marks as viewed. */
export function stepFiles(step: Pick<GuideStep, 'files'>, files: ReadonlyMap<string, PullRequestFile>): PullRequestFile[] {
  return step.files.flatMap((path) => files.get(path) ?? [])
}

/** Which steps are finished: every file of theirs is viewed, as it is now. */
export function doneSteps(steps: readonly GuideStep[], files: ReadonlyMap<string, PullRequestFile>, isViewed: (file: PullRequestFile) => boolean): boolean[] {
  return steps.map((step) => {
    const own = stepFiles(step, files)
    return own.length > 0 && own.every(isViewed)
  })
}

/** The first step that is not finished, after `from` when there is one there; null when all are. */
export function nextStep(done: readonly boolean[], from = -1): number | null {
  const after = done.findIndex((is, index) => index > from && !is)
  const next = after >= 0 ? after : done.indexOf(false)
  return next >= 0 ? next : null
}

/** `4 steps through 36 files.`, or how many of them when the steps leave some out. */
export function guideSize({ steps, others, notRead }: PullRequestGuide): string {
  const covered = new Set(steps.flatMap(({ files }) => files)).size
  const all = covered + others.length + notRead.length
  return `${steps.length} ${steps.length === 1 ? 'step' : 'steps'} through ${covered < all ? `${countText(covered)} of ` : ''}${countText(all)} ${all === 1 ? 'file' : 'files'}.`
}

/** What each file is called: its name, with the folders that tell it from another file here of the same name. */
export function shortNames(paths: Iterable<string>): Map<string, string> {
  const parts = new Map([...new Set(paths)].map((path) => [path, path.split('/')]))
  const alike = new Map<string, string[][]>()
  for (const own of parts.values()) alike.set(own.at(-1)!, [...alike.get(own.at(-1)!) ?? [], own])
  return new Map([...parts].map(([path, own]) => {
    let from = own.length - 1
    const tail = (of: string[]) => of.slice(from - own.length).join('/')
    while (from > 0 && alike.get(own.at(-1)!)!.some((other) => other !== own && tail(other) === tail(own))) from--
    return [path, own.slice(from).join('/')]
  }))
}

/** What a guide of an older commit says about that; null for one of what the page shows. */
export function guideAge(guide: Pick<PullRequestGuide, 'headSha'>, headSha: string, commits: Pick<CommitList, 'commits' | 'before'> | null): string | null {
  if (guide.headSha === headSha) return null
  // Newest first. The list may be from before the last push, or not reach back that far.
  const at = commits?.commits[0]?.sha === headSha ? commits.commits.findIndex(({ sha }) => sha === guide.headSha) : -1
  if (at > 0) return at === 1 ? '1 commit came after this guide.' : `${countText(at)} commits came after this guide.`
  if (commits?.commits[0]?.sha === headSha && commits.before) return `More than ${countText(commits.commits.length - 1)} commits came after this guide.`
  return 'The pull request changed after this guide.'
}
