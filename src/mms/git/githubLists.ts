import type { HostReference } from '../../shared/issues'
import type { RepositoryIdentity } from '../../shared/pullRequests'
import {
  REPOSITORY_LIST_MAX, REPOSITORY_LIST_PAGE,
  type ListedIssue, type ListedPullRequest, type ListedRow, type RepositoryListFilter, type RepositoryListKind, type RepositoryListPart, type RepositoryListPartRead, type RepositoryListRead, type RepositoryListRequest
} from '../../shared/repositoryLists'
import { gitHubLabels } from './githubChanges'
import { ISSUE_REASONS, parseMergeState, parseReviewDecision, summarizeCheckRollup, upper } from './githubStates'
import type { ExecutableRunner } from './ghRunner'

/** The lists of the GitHub tab, each read by one GraphQL request with everything its rows show. */

const RECENT_DAYS = 7
/** GitHub refuses a search with more. */
const MAX_TEXT = 200

/** How many checks are in each state, without the checks themselves (`checkCounts` reads it). */
export const CHECK_COUNT_FIELDS = 'statusCheckRollup{contexts(first:1){checkRunCountsByState{state count} statusContextCountsByState{state count}}}'
const PULL_FIELDS = `number title url state isDraft headRefName updatedAt mergedAt reviewDecision mergeable author{login avatarUrl(size:48)} labels(first:6){nodes{name color}} ${CHECK_COUNT_FIELDS}`
/** Whether it may be merged is slow to ask: it doubles the time of a full page. */
const MERGE_FIELD = ' mergeStateStatus'
const ISSUE_FIELDS = 'number title url state stateReason createdAt closedAt author{login avatarUrl(size:48)} labels(first:6){nodes{name color}} closedByPullRequestsReferences(first:2){nodes{number url repository{nameWithOwner}}}'

interface Search {
  part: RepositoryListPart
  words: string
  /** Zero reads only the count. */
  rows: number
  merge?: boolean
}

const RECENTLY_UPDATED = 'sort:updated-desc'

function filterWords(kind: RepositoryListKind, { text = '', state, mine, label }: RepositoryListFilter): string {
  const typed = text.trim().slice(0, MAX_TEXT)
  return [
    state && `is:${state}`,
    // GitHub closes what it merges.
    kind === 'pulls' && state === 'closed' && 'is:unmerged',
    mine && 'author:@me',
    label && `label:"${label.replaceAll('"', '')}"`,
    // With words, GitHub's order is by how well they match.
    typed || RECENTLY_UPDATED
  ].filter(Boolean).join(' ')
}

/** The searches of a request, every one within the repository. */
export function listSearches(request: RepositoryListRequest, now: number): Search[] {
  const { kind, filter, more } = request
  const since = new Date(now - RECENT_DAYS * 86_400_000).toISOString().slice(0, 10)
  const all: Search[] = filter
    ? [{ part: 'found', words: filterWords(kind, filter), rows: REPOSITORY_LIST_PAGE, merge: filter.mine }]
    : kind === 'pulls'
      ? [
          { part: 'yours', words: `is:open author:@me ${RECENTLY_UPDATED}`, rows: REPOSITORY_LIST_PAGE, merge: true },
          { part: 'asked', words: `is:open review-requested:@me -author:@me ${RECENTLY_UPDATED}`, rows: REPOSITORY_LIST_PAGE, merge: true },
          { part: 'open', words: `is:open -author:@me -review-requested:@me ${RECENTLY_UPDATED}`, rows: REPOSITORY_LIST_PAGE },
          { part: 'recent', words: `is:merged merged:>=${since} ${RECENTLY_UPDATED}`, rows: 0 }
        ]
      : [
          { part: 'yours', words: `is:open assignee:@me ${RECENTLY_UPDATED}`, rows: REPOSITORY_LIST_PAGE },
          { part: 'open', words: `is:open -assignee:@me ${RECENTLY_UPDATED}`, rows: REPOSITORY_LIST_PAGE },
          { part: 'recent', words: `is:closed closed:>=${since} ${RECENTLY_UPDATED}`, rows: 0 }
        ]
  return all
    .filter(({ part }) => !more || part === more.part)
    .map((search) => ({ ...search, rows: more ? REPOSITORY_LIST_PAGE : Math.min(request.rows?.[search.part] ?? search.rows, REPOSITORY_LIST_MAX) }))
}

function listQuery(kind: RepositoryListKind, searches: readonly Search[]): string {
  const type = kind === 'pulls' ? 'PullRequest' : 'Issue'
  const fields = ({ merge }: Search) => (kind === 'pulls' ? `${PULL_FIELDS}${merge ? MERGE_FIELD : ''}` : ISSUE_FIELDS)
  return `query($owner:String!,$name:String!,$after:String,${searches.map(({ part }) => `$${part}:String!`).join(',')}){`
    + 'viewer{login} repository(owner:$owner,name:$name){pullRequests(states:OPEN){totalCount} issues(states:OPEN){totalCount}}'
    + searches.map((search) => ` ${search.part}:search(type:ISSUE,query:$${search.part},first:${search.rows || 1},after:$after){issueCount`
      + (search.rows ? ` pageInfo{hasNextPage endCursor} nodes{...on ${type}{${fields(search)}}}` : '') + '}').join('')
    + '}'
}

export type Fields = Record<string, unknown>
export const text = (value: unknown): string => (typeof value === 'string' ? value : '')
export const count = (value: unknown): number => (typeof value === 'number' ? value : 0)
export const object = (value: unknown): Fields => (value && typeof value === 'object' ? value as Fields : {})
export const nodes = (value: unknown): Fields[] => {
  const list = object(value).nodes
  return Array.isArray(list) ? list.filter((node) => node && typeof node === 'object') : []
}

/** GitHub counts the checks by state; a state that is not a conclusion is of a check that has not finished. */
const UNFINISHED = new Set(['IN_PROGRESS', 'PENDING', 'QUEUED', 'REQUESTED', 'WAITING'])

export function checkCounts(rollup: unknown): ListedPullRequest['checkCounts'] {
  const contexts = object(object(rollup).contexts)
  const items = (counts: unknown, item: (state: string) => Fields) => (Array.isArray(counts) ? counts : [])
    .flatMap((entry) => Array.from({ length: count(object(entry).count) }, () => item(upper(object(entry).state))))
  return summarizeCheckRollup([
    ...items(contexts.checkRunCountsByState, (state) => (UNFINISHED.has(state) ? { status: state } : { status: 'COMPLETED', conclusion: state })),
    ...items(contexts.statusContextCountsByState, (state) => ({ state }))
  ]).checkCounts
}

function listedRow(kind: RepositoryListKind, node: Fields): ListedRow[] {
  const state = upper(node.state).toLowerCase()
  const page = {
    number: count(node.number),
    title: text(node.title),
    url: text(node.url),
    author: text(object(node.author).login) || 'ghost',
    photo: text(object(node.author).avatarUrl) || null,
    labels: gitHubLabels(nodes(node.labels))
  }
  if (!page.number || !page.url || (state !== 'open' && state !== 'closed' && state !== 'merged')) return []
  if (kind === 'pulls') {
    return [{
      ...page,
      kind: 'pull',
      state,
      isDraft: node.isDraft === true,
      headRefName: text(node.headRefName),
      updatedAt: text(node.updatedAt),
      mergedAt: text(node.mergedAt) || null,
      reviewDecision: parseReviewDecision(node.reviewDecision),
      mergeState: parseMergeState(node.mergeable, node.mergeStateStatus),
      checkCounts: checkCounts(node.statusCheckRollup)
    }]
  }
  return state === 'merged' ? [] : [{
    ...page,
    kind: 'issue',
    state,
    stateReason: ISSUE_REASONS[upper(node.stateReason)] ?? null,
    createdAt: text(node.createdAt),
    closedAt: text(node.closedAt) || null,
    pullRequests: nodes(node.closedByPullRequestsReferences).flatMap((reference): HostReference[] => {
      const repository = text(object(reference.repository).nameWithOwner)
      return repository && text(reference.url) ? [{ number: count(reference.number), url: text(reference.url), repository }] : []
    })
  }]
}

const endedAt = (row: ListedRow): string => (row.kind === 'pull' ? row.mergedAt : row.closedAt) ?? ''

/** What GitHub answered; null when it is not a list. */
export function parseRepositoryList(repository: RepositoryIdentity, kind: RepositoryListKind, parts: readonly RepositoryListPart[], stdout: string): RepositoryListRead | null {
  let data: Fields
  try {
    data = object(object(JSON.parse(stdout)).data)
  } catch {
    return null
  }
  const viewer = text(object(data.viewer).login)
  if (!viewer || !data.repository) return null
  const open = object(data.repository)
  const read = (part: RepositoryListPart): RepositoryListPartRead => {
    const found = object(data[part])
    const page = object(found.pageInfo)
    const rows = nodes(found).flatMap((node) => listedRow(kind, node))
    // GitHub cannot search in the order things ended.
    if (part === 'recent') rows.sort((a, b) => Date.parse(endedAt(b)) - Date.parse(endedAt(a)))
    return { total: count(found.issueCount), rows, after: page.hasNextPage === true ? text(page.endCursor) || null : null }
  }
  return {
    repository,
    viewer,
    open: { pulls: count(object(open.pullRequests).totalCount), issues: count(object(open.issues).totalCount) },
    parts: Object.fromEntries(parts.map((part) => [part, read(part)]))
  }
}

export async function readGitHubList(run: ExecutableRunner, repository: RepositoryIdentity, request: RepositoryListRequest, now: number): Promise<RepositoryListRead> {
  const searches = listSearches(request, now)
  const [owner, name] = repository.nameWithOwner.split('/')
  const { stdout } = await run('gh', [
    'api', 'graphql', '--hostname', repository.host, '-f', `query=${listQuery(request.kind, searches)}`, '-f', `owner=${owner}`, '-f', `name=${name}`,
    ...(request.more?.after ? ['-f', `after=${request.more.after}`] : []),
    ...searches.flatMap(({ part, words }) => ['-f', `${part}=repo:${repository.nameWithOwner} is:${request.kind === 'pulls' ? 'pr' : 'issue'} ${words}`])
  ], { maxOutput: 4 * 1024 * 1024 })
  const read = parseRepositoryList(repository, request.kind, searches.map(({ part }) => part), stdout)
  if (!read) throw new Error('GitHub CLI returned an unexpected list.')
  return read
}
