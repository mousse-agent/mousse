import type { LocalstagingMark, LocalstagingPanelState, LocalstagingPullRequest } from '../../../shared/localstaging'

export type LocalstagingFilter = 'all' | 'todo' | 'broken'

/** A PR title without its Conventional Commit prefix ("fix(chat): ..."), first letter raised. Pure. */
export function displayTitle(title: string): string {
  const bare = title.replace(/^[a-z]+(\([^)]*\))?!?:\s+/i, '').trim() || title
  return bare.charAt(0).toUpperCase() + bare.slice(1)
}

/** A left-out PR's reason without the leading "#N" the row already shows. Pure. */
export function leftOutReason(number: number, line: string): string {
  const rest = line.replace(new RegExp(`^#${number}\\s+`), '').trim()
  return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : line
}

/** The PRs someone can try in the app, and the ones that change only tests, docs or scripts. Pure. */
export function splitPullRequests(state: LocalstagingPanelState): { tryable: LocalstagingPullRequest[]; quiet: LocalstagingPullRequest[] } {
  return {
    tryable: state.manifest.included.filter((pr) => !pr.nothingToTry),
    quiet: state.manifest.included.filter((pr) => pr.nothingToTry)
  }
}

export interface LocalstagingTally {
  works: number
  broken: number
  todo: number
}

/** Works, broken and not tried among the PRs someone can try. Pure. */
export function tally(state: LocalstagingPanelState): LocalstagingTally {
  const { tryable } = splitPullRequests(state)
  let works = 0
  let broken = 0
  for (const pr of tryable) {
    const verdict = state.marks[pr.number]?.verdict
    if (verdict === 'works') works++
    else if (verdict === 'broken') broken++
  }
  return { works, broken, todo: tryable.length - works - broken }
}

/** Whether a PR's row shows under a filter. Pure. */
export function shownUnder(filter: LocalstagingFilter, mark: LocalstagingMark | undefined): boolean {
  if (filter === 'todo') return !mark
  if (filter === 'broken') return mark?.verdict === 'broken'
  return true
}
