import { rethrowGitPolicyError, type UserAction } from './gitPolicy'
import { branchOfHeadRef } from './repositoryFacts'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  pullRequestIdentityKey,
  withStanding,
  type CreatePullRequestInput,
  type GitPullRequestInfo,
  type GitPullRequestLookup,
  type LineCommentRead,
  type PullRequestBaseBranches,
  type PullRequestCheck,
  type PullRequestCheckLog,
  type PullRequestComment,
  type PullRequestDetail,
  type PullRequestIdentity,
  type PullRequestListItem,
  type PullRequestMergeMethod,
  type PullRequestReview,
  type PullRequestReviewVerdict,
  type PullRequestStanding,
  type RepositoryIdentity
} from '../../shared/pullRequests'
import type { HostReference, IssueDetail } from '../../shared/issues'
import type { PullRequestChange, PullRequestChanged, PullRequestChoiceKind, PullRequestChoices } from '../../shared/pullRequestChanges'
import { UNCHECKED_ASSOCIATION } from '../../shared/pullRequestSeed'
import { GITHUB_CAMO_ORIGIN, GITHUB_SIGNED_ORIGIN, attachmentAddress, htmlImageAttribute, safeWebUrl } from '../../shared/pullRequestText'
import { COMMIT_SHA, type PullRequestCommits, type PullRequestFileContent, type PullRequestFiles } from '../../shared/pullRequestFiles'
import type { RepositoryListRead, RepositoryListRequest } from '../../shared/repositoryLists'
import type { CodeHost, FoundPullRequest, LinkSubject, LinkSubjectQuery, PushedBranch } from './CodeHost'
import { applyGitHubChange, gitHubLabels, gitHubReviewRequests, PullRequestChangeError, readGitHubChoices } from './githubChanges'
import { actionsJob, ranForCommit, readGitHubCheckLog } from './githubChecks'
import type { FileDiffText } from './pullRequestGuide'
import { followGitHubPullRequests } from './githubFollow'
import { readGitHubList } from './githubLists'
import { checkItemState, ISSUE_REASONS, parseMergeState, parseReviewDecision, summarizeCheckRollup, upper } from './githubStates'
import { readPageActivity, REMARK_CODE_JQ, remarkCode, RemarkSends } from './githubRemarks'
import {
  listGitHubCommitFiles,
  listGitHubPullRequestCommits,
  listGitHubPullRequestFiles,
  readGitHubPullRequestFile,
  readGitHubPullRequestPatches,
  saysNotFound,
  type ListedFiles
} from './githubPullRequestFiles'
import {
  classifyGhFailure,
  ghFailureText,
  gitHubRunner,
  isMissingExecutable,
  processMessage,
  removeTempFolder,
  type ExecutableRunner,
  type GhFailureKind
} from './ghRunner'

/** The `code` of the error a create fails with when the branch already has a pull request (another client was first). */
export const PULL_REQUEST_EXISTS = 'pull_request_exists'

const PULL_REQUEST_FIELDS = 'number,title,url,state,isDraft,statusCheckRollup,isCrossRepository,headRefName,baseRefName'
/** Enough to find this repository's own pull request among forks with a branch of the same name. */
const PULL_REQUEST_CANDIDATES = 10

/**
 * Every pull request of this repository in `gh pr list --json …` output (a fork's branch can share the name), in
 * gh's order (newest first); null when unreadable.
 */
export function parseOwnPullRequests(stdout: string): GitPullRequestInfo[] | null {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!Array.isArray(data)) return null
  const own = data.filter((item) => item && typeof item === 'object' && (item as { isCrossRepository?: unknown }).isCrossRepository !== true)
  const parsed = own.map(parsePullRequest)
  return parsed.every((item): item is GitPullRequestInfo => item !== null) ? parsed : null
}

/** Parses one pull request from gh's JSON (`number,title,url,state,isDraft,statusCheckRollup`). */
export function parsePullRequestJson(stdout: string): GitPullRequestInfo | null {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return null
  }
  return parsePullRequest(data)
}

function parsePullRequest(data: unknown): GitPullRequestInfo | null {
  if (!data || typeof data !== 'object') return null
  const value = data as Record<string, unknown>
  const state = upper(value.state).toLowerCase()
  if (typeof value.number !== 'number' || typeof value.url !== 'string') return null
  if (state !== 'open' && state !== 'closed' && state !== 'merged') return null
  return {
    number: value.number,
    title: typeof value.title === 'string' ? value.title : '',
    url: value.url,
    state,
    isDraft: value.isDraft === true,
    ...(typeof value.headRefName === 'string' && value.headRefName ? { headRefName: value.headRefName } : {}),
    ...(typeof value.baseRefName === 'string' && value.baseRefName ? { baseRefName: value.baseRefName } : {}),
    ...summarizeCheckRollup(value.statusCheckRollup)
  }
}

const PULL_REQUEST_LIST_FIELDS = 'number,title,url,state,isDraft,author,headRefName,headRepositoryOwner,isCrossRepository,updatedAt'
const PULL_REQUEST_LIST_LIMIT = 50
const PULL_REQUEST_LIST_LIMIT_MAX = 200

/** Parses `gh pr list --json …` into list rows, most recently updated first; null when the output is not a list. */
export function parsePullRequestListItems(stdout: string): PullRequestListItem[] | null {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!Array.isArray(data)) return null
  const items: PullRequestListItem[] = []
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue
    const value = entry as Record<string, unknown>
    if (!Number.isSafeInteger(value.number) || (value.number as number) < 1 || typeof value.url !== 'string' || !value.url) continue
    if (upper(value.state) !== 'OPEN') continue
    items.push({
      number: value.number as number,
      title: text(value.title),
      url: value.url,
      isDraft: value.isDraft === true,
      author: login(value.author),
      headRefName: text(value.headRefName),
      isCrossRepository: value.isCrossRepository === true,
      updatedAt: text(value.updatedAt)
    })
  }
  return items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || b.number - a.number)
}

/** Classifies a failed `gh pr view` by its error text; rate limits and missing pull requests are plain errors here. */
export function classifyPullRequestFailure(message: string): 'none' | 'not-github' | 'unauthenticated' | 'error' {
  const kind = classifyGhFailure(message)
  return kind === 'rate-limited' || kind === 'not-found' ? 'error' : kind
}

/**
 * Projects a page of issue (conversation) comments to just their node id and timestamps, so edited
 * conversation comments can be matched back to `gh pr view --json comments` without transferring bodies.
 */
export const CONVERSATION_COMMENT_EDITS_JQ = '[.[] | {id: .node_id, created_at, updated_at}]'
const CONVERSATION_EDIT_MAX_PAGES = 5

export interface PullRequestDetailMetadata {
  authorAssociation?: string
  reviewRequests?: string[] | null
  commitCount?: number | null
  commentEdits?: ReadonlyMap<string, string>
  reviewEdits?: ReadonlyMap<string, string>
}

/** Returns the node ids of conversation comments in `gh pr view` JSON that GitHub marked as edited. */
function editedConversationCommentIds(viewJson: string): Set<string> {
  const ids = new Set<string>()
  try {
    const parsed = JSON.parse(viewJson) as { comments?: unknown }
    if (!Array.isArray(parsed?.comments)) return ids
    for (const entry of parsed.comments) {
      if (!entry || typeof entry !== 'object') continue
      const item = entry as Record<string, unknown>
      const id = text(item.id)
      if (id && item.includesCreatedEdit === true) ids.add(id)
    }
  } catch {
    return ids
  }
  return ids
}

/** Parses one page of `CONVERSATION_COMMENT_EDITS_JQ` output; null when it is not a list. */
export function parseConversationCommentEditsPage(stdout: string): Array<{ id: string; editedAt: string | null }> | null {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!Array.isArray(data)) return null
  const entries: Array<{ id: string; editedAt: string | null }> = []
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const id = text(item.id)
    if (!id) continue
    const created = text(item.created_at)
    const updated = text(item.updated_at)
    const edited = Boolean(created && updated && Number.isFinite(Date.parse(created)) && Number.isFinite(Date.parse(updated)) && Date.parse(updated) > Date.parse(created))
    entries.push({ id, editedAt: edited ? updated : null })
  }
  return entries
}

/**
 * What `gh pr view` reads for a pull request in full. The author's association is not among them: gh 2.98 and later
 * refuse `authorAssociation` there ("Unknown JSON field"), so it is read from the REST API beside the view
 * (`PULL_REQUEST_FACTS_JQ`), with what would make the view slow (every commit) or fail (teams, for a token that may not
 * read the organization). Edit timestamps for edited conversation comments are also read from the REST issue-comments
 * endpoint when needed.
 */
const PULL_REQUEST_DETAIL_FIELDS = [
  'number', 'title', 'url', 'state', 'isDraft', 'body', 'author', 'baseRefName', 'headRefName', 'headRefOid',
  'headRepository', 'headRepositoryOwner', 'isCrossRepository', 'reviewDecision', 'reviews', 'comments',
  'statusCheckRollup', 'createdAt', 'updatedAt', 'mergedAt', 'closedAt', 'mergeable', 'mergeStateStatus',
  'labels', 'assignees', 'additions', 'deletions', 'changedFiles'
].join(',')
/** The issues a merge closes; an older gh refuses the field ("Unknown JSON field"). */
const CLOSING_ISSUES_FIELD = 'closingIssuesReferences'
/** What the REST read of a pull request adds to the view. */
export const PULL_REQUEST_FACTS_JQ = '{association: .author_association, commits, reviewers: [.requested_reviewers[]?.login], teams: [.requested_teams[]?.slug]}'

/**
 * Conversation comments and reviews are kept whole while their texts together are at most this many bytes. That is far
 * below the runner's 1 MiB because gh prints each `<`, `>` and `&` as six bytes, and bots write a lot of HTML.
 */
const VIEW_BODIES_BYTES = 400_000
/** The length each of them is cut at when they don't; the full text stays on the host. */
const VIEW_BODY_CHARS = 4_000
/** Longest pull request description kept. */
const PULL_REQUEST_BODY_CHARS = 20_000
/** Longest line comment body kept. */
const LINE_COMMENT_BODY_CHARS = 2_000
const LINE_COMMENT_PAGE_SIZE = 100
/** Pages of line comments read, newest first: at most this many times a page of 100. */
const LINE_COMMENT_MAX_PAGES = 5

/** The jq that cuts the bodies in `lists` when they are too much together. */
function cutBodiesJq(lists: readonly string[]): string {
  return [
    `(([${lists.map((list) => `.${list}[]`).join(', ')} | .body | utf8bytelength] | add // 0) > ${VIEW_BODIES_BYTES}) as $cut`,
    ...lists.map((list) => `.${list} |= map(.bodyTruncated = ($cut and (.body | length) > ${VIEW_BODY_CHARS}) | if .bodyTruncated then .body |= .[:${VIEW_BODY_CHARS}] else . end)`)
  ].join(' | ')
}

/**
 * Caps the bodies of `gh pr view` with gh's own `--jq`, so a busy pull request cannot outgrow the runner's
 * output limit whatever its authors wrote. A cut body is flagged `bodyTruncated`.
 */
export const PULL_REQUEST_VIEW_JQ = [
  `.bodyTruncated = ((.body | length) > ${PULL_REQUEST_BODY_CHARS}) | .body |= .[:${PULL_REQUEST_BODY_CHARS}]`,
  cutBodiesJq(['comments', 'reviews'])
].join(' | ')

const ISSUE_FIELDS = 'number,title,url,state,stateReason,author,labels,assignees,milestone,body,comments,createdAt,updatedAt,closedAt'
/** The pull requests that close an issue; an older gh refuses the field ("Unknown JSON field"). */
const ISSUE_PULL_REQUESTS_FIELD = 'closedByPullRequestsReferences'
/** Caps the bodies of `gh issue view`, as `PULL_REQUEST_VIEW_JQ` does. */
export const ISSUE_VIEW_JQ = [
  `.bodyTruncated = ((.body | length) > ${PULL_REQUEST_BODY_CHARS}) | .body |= .[:${PULL_REQUEST_BODY_CHARS}]`,
  cutBodiesJq(['comments'])
].join(' | ')

/** A page of line comments larger than this has its long bodies cut, and if that is not enough no code. */
const LINE_COMMENT_PAGE_BYTES = 700_000
/** Room for such a page as gh prints it: `<`, `>` and `&` as six bytes each. */
const LINE_COMMENT_OUTPUT = 6 * LINE_COMMENT_PAGE_BYTES

/**
 * Projects a page of line comments to what Mousse shows, with gh's own `--jq`: whole bodies, and the end of the diff each
 * thread is on. Bodies are cut at 2,000 characters only on a page that would be too large with them.
 */
export const LINE_COMMENT_JQ = [
  `def fits: (tojson | utf8bytelength) <= ${LINE_COMMENT_PAGE_BYTES}`,
  `[.[] | {id, node_id, path, line, start_line, side, created_at, updated_at, in_reply_to_id, html_url, author_association, user: {login: .user.login}, body, made: {commit: .original_commit_id, line: .original_line, start: .original_start_line}, code: (${REMARK_CODE_JQ})}]`
    + ` | if fits then . else map(.body_truncated = ((.body | length) > ${LINE_COMMENT_BODY_CHARS}) | .body |= .[:${LINE_COMMENT_BODY_CHARS}]) end`
    + ' | if fits then . else map(del(.code)) end'
].join('; ')

/** Reads `fields` and `newer`, and again without `newer` when this gh is too old to know it. */
async function withoutUnknownField<T>(read: (fields: string) => Promise<T>, fields: string, newer: string): Promise<T> {
  return read(`${fields},${newer}`).catch((error: unknown) => {
    if (/unknown json field/i.test(processMessage(error))) return read(fields)
    throw error
  })
}

const IMAGE_PROXY_LIMIT = 300
const IMAGE_MEDIA_HEADER = 'Accept: application/vnd.github.full+json'
/** The images and videos of a page's remarks that GitHub serves from its proxy, or from a signed address. */
const IMAGE_TAGS_JQ = `[limit(${IMAGE_PROXY_LIMIT}; (if type == "array" then .[] else . end) | .body_html? // empty | strings | scan("<(?:img|source|video) [^>]*>") | select((contains("data-canonical-src=") and contains("${GITHUB_CAMO_ORIGIN}/")) or contains("${GITHUB_SIGNED_ORIGIN}/")) | select(utf8bytelength <= 4096))] | if (tojson | utf8bytelength) > 1000000 then [] else . end`
/** Of a page of conversation comments, its images and when its comments were edited, so one request answers both. */
const COMMENT_IMAGES_AND_EDITS_JQ = `{images: (${IMAGE_TAGS_JQ}), edits: ${CONVERSATION_COMMENT_EDITS_JQ}}`

/** The line comments of a pull request as the host's pages, and the images of each page. */
interface LineCommentPages {
  pages: string[]
  images: unknown[]
  truncated: boolean
  error?: string
}

function unescapeAttribute(value: string | null): string | null {
  return value?.replace(/&(amp|quot|apos|#39|lt|gt);/g, (_, name: string) => ({ amp: '&', quot: '"', apos: "'", '#39': "'", lt: '<', gt: '>' })[name] ?? '') ?? null
}

function addImageProxies(proxies: Map<string, string>, tags: unknown): void {
  if (!Array.isArray(tags)) return
  for (const tag of tags) {
    if (proxies.size >= IMAGE_PROXY_LIMIT) break
    if (typeof tag !== 'string') continue
    const proxy = safeWebUrl(unescapeAttribute(htmlImageAttribute(tag, 'src') ?? htmlImageAttribute(tag, 'srcset')))
    if (!proxy) continue
    const origin = new URL(proxy).origin
    const original = origin === GITHUB_SIGNED_ORIGIN
      ? attachmentAddress(proxy)
      : origin === GITHUB_CAMO_ORIGIN ? safeWebUrl(unescapeAttribute(htmlImageAttribute(tag, 'data-canonical-src'))) : null
    if (original && !proxies.has(original)) proxies.set(original, proxy)
  }
}

function imageProxies(pages: readonly unknown[]): Record<string, string> {
  const proxies = new Map<string, string>()
  for (const tags of pages) addImageProxies(proxies, tags)
  return Object.fromEntries(proxies)
}

/** Why a pull request read failed; `message` is the host's own, with the folder, host and account added where they explain it. */
export class PullRequestReadError extends Error {
  constructor(
    message: string,
    readonly kind: Exclude<GhFailureKind, 'none'> | 'gh-missing',
    /** When a rate limit ends (ISO), when the host says so. */
    readonly resetAt?: string
  ) {
    super(message)
    this.name = 'PullRequestReadError'
  }
}

/** When the limits that are used up are all free again, in seconds since 1970; nothing when none is (a secondary limit). */
const RATE_LIMIT_RESET_JQ = '[.resources.core, .resources.graphql | select(.remaining == 0) | .reset] | max // empty'

/** A timestamp as the host writes them (`2026-10-27T09:00:00Z`, with optional fraction), the only shape a `since` filter takes. */
function requireTimestamp(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) throw new PullRequestReadError('Unsupported timestamp.', 'error')
  return value
}

/** The latest `updated_at` of one page of projected line comments, as written; null when there is none. */
function newestUpdate(stdout: string): string | null {
  let newest: string | null = null
  try {
    for (const entry of JSON.parse(stdout) as unknown[]) {
      const updated = entry && typeof entry === 'object' ? (entry as { updated_at?: unknown }).updated_at : undefined
      if (typeof updated === 'string') newest = laterTimestamp(newest, updated)
    }
  } catch {
    return null
  }
  return newest
}

function laterTimestamp(a: string | null, b: string | null): string | null {
  if (a === null || Number.isNaN(Date.parse(a))) return b !== null && !Number.isNaN(Date.parse(b)) ? b : null
  if (b === null || Number.isNaN(Date.parse(b))) return a
  return Date.parse(b) > Date.parse(a) ? b : a
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function login(value: unknown): string {
  return value && typeof value === 'object' && typeof (value as { login?: unknown }).login === 'string' && (value as { login: string }).login
    ? (value as { login: string }).login
    : 'ghost'
}

/** Each check of gh's statusCheckRollup (check runs and status contexts) with its state and link, and its ids when it is a job of this repository. */
export function parseCheckRuns(rollup: unknown, repository: Pick<PullRequestIdentity, 'host' | 'nameWithOwner'>): PullRequestCheck[] {
  const checks: PullRequestCheck[] = []
  for (const entry of Array.isArray(rollup) ? rollup : []) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const name = text(item.name) || text(item.context) || 'Check'
    const url = text(item.detailsUrl) || text(item.targetUrl)
    const workflowName = text(item.workflowName)
    // gh writes the year 1 for a time that has not come.
    const time = (value: unknown) => (text(value).startsWith('0001-') ? '' : text(value))
    const startedAt = time(item.startedAt)
    const completedAt = time(item.completedAt)
    checks.push({
      name,
      state: checkItemState(item),
      url: url || null,
      ...(workflowName ? { workflowName } : {}),
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
      ...actionsJob(url, repository)
    })
  }
  return checks
}

function reviewVerdict(value: unknown): PullRequestReviewVerdict {
  const state = upper(value)
  if (state === 'APPROVED') return 'approved'
  if (state === 'CHANGES_REQUESTED') return 'changes_requested'
  if (state === 'DISMISSED') return 'dismissed'
  if (state === 'PENDING') return 'pending'
  return 'commented'
}

function parseReviews(value: unknown, pullRequestUrl: string, headSha: string, edits?: ReadonlyMap<string, string>): PullRequestReview[] {
  const reviews: PullRequestReview[] = []
  for (const entry of Array.isArray(value) ? value : []) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const id = text(item.id)
    if (!id) continue
    const editedAt = edits?.get(id) ?? (text(item.lastEditedAt) || null)
    const commit = text((item.commit as { oid?: unknown } | null | undefined)?.oid)
    reviews.push({
      id,
      author: login(item.author),
      authorAssociation: text(item.authorAssociation) || 'NONE',
      state: reviewVerdict(item.state),
      body: text(item.body),
      bodyTruncated: item.bodyTruncated === true,
      submittedAt: text(item.submittedAt) || null,
      outdated: Boolean(commit && headSha && commit !== headSha),
      edited: item.includesCreatedEdit === true || Boolean(editedAt),
      ...(editedAt ? { editedAt } : {}),
      url: text(item.url) || pullRequestUrl
    })
  }
  return reviews
}

function parseConversationComments(value: unknown, pullRequestUrl: string, edits?: ReadonlyMap<string, string>): PullRequestComment[] {
  const comments: PullRequestComment[] = []
  for (const entry of Array.isArray(value) ? value : []) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const id = text(item.id)
    if (!id) continue
    const editedAt = edits?.get(id) ?? (text(item.lastEditedAt) || null)
    comments.push({
      id,
      author: login(item.author),
      authorAssociation: text(item.authorAssociation) || 'NONE',
      body: text(item.body),
      bodyTruncated: item.bodyTruncated === true,
      createdAt: text(item.createdAt),
      edited: item.includesCreatedEdit === true || Boolean(editedAt),
      ...(editedAt ? { editedAt } : {}),
      url: text(item.url) || pullRequestUrl,
      path: null,
      line: null,
      startLine: null,
      side: null,
      inReplyTo: null
    })
  }
  return comments
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Parses one page of `gh api …/pulls/<n>/comments --jq <LINE_COMMENT_JQ>`; null when it is not a list. */
export function parseLineCommentPage(stdout: string, pullRequestUrl = ''): PullRequestComment[] | null {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!Array.isArray(data)) return null
  const comments: PullRequestComment[] = []
  for (const entry of data) {
    if (!entry || typeof entry !== 'object') continue
    const item = entry as Record<string, unknown>
    const rawId = typeof item.id === 'number' || typeof item.id === 'string' ? String(item.id) : ''
    if (!rawId) continue
    const created = text(item.created_at)
    const updated = text(item.updated_at)
    const edited = Boolean(created && updated && Date.parse(updated) > Date.parse(created))
    const parent = typeof item.in_reply_to_id === 'number' || typeof item.in_reply_to_id === 'string' ? String(item.in_reply_to_id) : null
    const code = remarkCode(item.code)
    const made = (item.made && typeof item.made === 'object' ? item.made : {}) as Record<string, unknown>
    comments.push({
      id: rawId,
      author: login(item.user),
      authorAssociation: text(item.author_association) || 'NONE',
      body: text(item.body),
      bodyTruncated: item.body_truncated === true,
      createdAt: created,
      edited,
      ...(edited ? { editedAt: updated } : {}),
      url: text(item.html_url) || pullRequestUrl,
      path: text(item.path) || null,
      line: numberOrNull(item.line),
      startLine: numberOrNull(item.start_line),
      side: item.side === 'LEFT' || item.side === 'RIGHT' ? item.side : null,
      inReplyTo: parent,
      ...(text(item.node_id) ? { nodeId: text(item.node_id) } : {}),
      ...(code ? { code } : {}),
      ...(COMMIT_SHA.test(text(made.commit)) && numberOrNull(made.line) !== null
        ? { made: { commit: text(made.commit), line: numberOrNull(made.line)!, startLine: numberOrNull(made.start) } }
        : {})
    })
  }
  return comments
}

function repositoryOf(owner: unknown, repository: unknown): string | null {
  const ownerName = owner && typeof owner === 'object' ? text((owner as { login?: unknown }).login) : ''
  const name = repository && typeof repository === 'object' ? text((repository as { name?: unknown }).name) : ''
  return ownerName && name ? `${ownerName}/${name}` : null
}

/**
 * Parses `gh pr view --json <detail fields>` and the line comment pages read newest first (each as
 * `parseLineCommentPage` reads them). `commentsTruncated` says the last page was full, so older line
 * comments exist. `authorAssociation` is the author's association read beside the view; without it the
 * view's own field is used (older gh), else none. Null when the view is not a pull request.
 */
export function parsePullRequestDetail(
  identity: PullRequestIdentity,
  viewJson: string,
  commentPages: readonly string[],
  commentsTruncated = false,
  metadata?: string | PullRequestDetailMetadata
): PullRequestDetail | null {
  const info = parsePullRequestJson(viewJson)
  if (!info) return null
  const value = JSON.parse(viewJson) as Record<string, unknown>
  const meta: PullRequestDetailMetadata = typeof metadata === 'string' ? { authorAssociation: metadata } : (metadata ?? {})
  const line: PullRequestComment[] = []
  for (const page of commentPages) {
    const parsed = parseLineCommentPage(page, info.url)
    if (!parsed) return null
    line.push(...parsed)
  }
  // Pages come newest first; display is oldest first, with conversation comments in between by their time.
  line.reverse()
  const comments = [...parseConversationComments(value.comments, info.url, meta.commentEdits), ...line]
    .map((comment, index) => {
      const at = Date.parse(comment.createdAt)
      return { comment, index, at: Number.isNaN(at) ? Infinity : at }
    })
    .sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1))
    .map(({ comment }) => comment)
  return {
    ...info,
    headRefName: info.headRefName ?? '',
    baseRefName: info.baseRefName ?? '',
    identity,
    body: text(value.body),
    ...(value.bodyTruncated === true ? { bodyTruncated: true } : {}),
    author: login(value.author),
    authorAssociation: meta.authorAssociation || text(value.authorAssociation) || 'NONE',
    headSha: text(value.headRefOid),
    headRepository: repositoryOf(value.headRepositoryOwner, value.headRepository),
    baseRepository: identity.nameWithOwner,
    isCrossRepository: value.isCrossRepository === true,
    reviewDecision: parseReviewDecision(value.reviewDecision),
    reviews: parseReviews(value.reviews, info.url, text(value.headRefOid), meta.reviewEdits),
    reviewRequests: meta.reviewRequests ?? null,
    assignees: logins(value.assignees),
    labels: gitHubLabels(value.labels),
    additions: numberOrNull(value.additions) ?? 0,
    deletions: numberOrNull(value.deletions) ?? 0,
    changedFiles: numberOrNull(value.changedFiles) ?? 0,
    commitCount: meta.commitCount ?? null,
    closingIssues: hostReferences(value[CLOSING_ISSUES_FIELD]),
    comments,
    commentsTruncated,
    checkRuns: parseCheckRuns(value.statusCheckRollup, identity),
    createdAt: text(value.createdAt),
    updatedAt: text(value.updatedAt),
    mergedAt: text(value.mergedAt) || null,
    closedAt: text(value.closedAt) || null,
    mergeState: parseMergeState(value.mergeable, value.mergeStateStatus),
    imageProxies: {}
  }
}

function objects(value: unknown): Array<Record<string, unknown>> {
  return (Array.isArray(value) ? value : []).filter((entry) => entry && typeof entry === 'object')
}

function logins(value: unknown): string[] {
  return objects(value).map((person) => text(person.login)).filter(Boolean)
}

/** The issues or pull requests in one of gh's `…References` fields. */
function hostReferences(value: unknown): HostReference[] {
  return objects(value).flatMap((entry): HostReference[] => {
    const repository = entry.repository as { name?: unknown; owner?: unknown } | null | undefined
    const name = repositoryOf(repository?.owner, repository)
    return typeof entry.number === 'number' && text(entry.url) && name ? [{ number: entry.number, url: text(entry.url), repository: name }] : []
  })
}

/**
 * Parses `gh issue view --json <issue fields>`: `pull-request` when the number is one (gh answers for it too, with its
 * own address), null when the output is not an issue.
 */
export function parseIssueDetail(identity: PullRequestIdentity, viewJson: string): IssueDetail | 'pull-request' | null {
  let value: Record<string, unknown>
  try {
    const parsed = JSON.parse(viewJson) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    value = parsed as Record<string, unknown>
  } catch {
    return null
  }
  const url = text(value.url)
  if (typeof value.number !== 'number' || !url) return null
  if (/\/pull\/\d+$/.test(url)) return 'pull-request'
  const state = upper(value.state)
  if (state !== 'OPEN' && state !== 'CLOSED') return null
  return {
    identity,
    number: value.number,
    title: text(value.title),
    url,
    state: state === 'OPEN' ? 'open' : 'closed',
    stateReason: ISSUE_REASONS[upper(value.stateReason)] ?? null,
    author: login(value.author),
    labels: gitHubLabels(value.labels),
    assignees: logins(value.assignees),
    milestone: value.milestone && typeof value.milestone === 'object' ? text((value.milestone as { title?: unknown }).title) || null : null,
    body: text(value.body),
    ...(value.bodyTruncated === true ? { bodyTruncated: true } : {}),
    comments: parseConversationComments(value.comments, url),
    pullRequests: hostReferences(value[ISSUE_PULL_REQUESTS_FIELD]),
    createdAt: text(value.createdAt),
    updatedAt: text(value.updatedAt),
    closedAt: text(value.closedAt) || null
  }
}

const MERGE_METHODS: Record<string, PullRequestMergeMethod> = { MERGE: 'merge', SQUASH: 'squash', REBASE: 'rebase' }

/**
 * The merge method GitHub's own merge button would offer from `gh repo view --json viewerDefaultMergeMethod,…Allowed`:
 * the account's default when the repository allows it, else squash, merge commit and rebase in that order of what is
 * allowed. Null when the answer is unreadable.
 */
export function parseDefaultMergeMethod(stdout: string): PullRequestMergeMethod | null {
  let value: Record<string, unknown>
  try {
    const parsed = JSON.parse(stdout) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    value = parsed as Record<string, unknown>
  } catch {
    return null
  }
  const allowed: Record<PullRequestMergeMethod, boolean> = {
    merge: value.mergeCommitAllowed !== false,
    squash: value.squashMergeAllowed !== false,
    rebase: value.rebaseMergeAllowed !== false
  }
  const preferred = MERGE_METHODS[upper(value.viewerDefaultMergeMethod)]
  if (preferred && allowed[preferred]) return preferred
  return (['squash', 'merge', 'rebase'] as const).find((method) => allowed[method]) ?? null
}

/** Parses `gh repo view --json nameWithOwner,url`; the host is the host of the repository's web URL. */
export function parseRepositoryIdentity(stdout: string): RepositoryIdentity | null {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const { nameWithOwner, url } = data as Record<string, unknown>
  if (typeof nameWithOwner !== 'string' || !/^[^/\s]+\/[^/\s]+$/.test(nameWithOwner) || typeof url !== 'string') return null
  try {
    const host = new URL(url).host
    return host ? { host, nameWithOwner } : null
  } catch {
    return null
  }
}

export interface GitRemote {
  name: string
  url: string
}

/** The fetch URLs of `git remote -v`, in the order Git lists the remotes. */
export function parseRemotes(output: string): GitRemote[] {
  const remotes: GitRemote[] = []
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim())
    if (match && !remotes.some((remote) => remote.name === match[1])) remotes.push({ name: match[1], url: match[2] })
  }
  return remotes
}

/** The push URLs of `git remote -v` by remote name: `pushurl` and URL rewrites applied, one entry per URL. */
export function parsePushUrls(output: string): Map<string, string[]> {
  const urls = new Map<string, string[]>()
  for (const line of output.split(/\r?\n/)) {
    const match = /^(\S+)\s+(\S+)\s+\(push\)$/.exec(line.trim())
    if (match) urls.set(match[1], [...(urls.get(match[1]) ?? []), match[2]])
  }
  return urls
}

function hostWithoutPort(host: string): string {
  return host.toLowerCase().replace(/:\d+$/, '')
}

/** Reads host and `owner/repo` from an ssh, scp-style or https remote URL. */
export function parseRemoteUrl(url: string): RepositoryIdentity | null {
  const text = url.trim()
  let host: string
  let path: string
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const parsed = new URL(text)
      host = parsed.hostname
      path = parsed.pathname
    } catch {
      return null
    }
  } else {
    const scp = /^(?:[^@\s/]+@)?([^:\s/]+):([^\s]+)$/.exec(text)
    if (!scp) return null
    host = scp[1]
    path = scp[2]
  }
  const segments = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '').split('/')
  if (!host || segments.length !== 2 || segments.some((segment) => !segment || segment.includes('\\'))) return null
  return { host, nameWithOwner: segments.join('/') }
}

/** The remote whose URL is the repository: same host and `owner/repo`, ignoring case, scheme and `.git`. */
export function remoteForIdentity(remotes: readonly GitRemote[], identity: RepositoryIdentity, pushUrls?: ReadonlyMap<string, readonly string[]>): string | null {
  const isRepository = (url: string): boolean => {
    const parsed = parseRemoteUrl(url)
    return parsed !== null
      && hostWithoutPort(parsed.host) === hostWithoutPort(identity.host)
      && parsed.nameWithOwner.toLowerCase() === identity.nameWithOwner.toLowerCase()
  }
  // With `pushUrls` the remote must also push to the repository: every push URL it has (a `pushurl` can name another one).
  const matches = remotes.filter((remote) => {
    if (!isRepository(remote.url)) return false
    if (!pushUrls) return true
    const pushes = pushUrls.get(remote.name) ?? []
    return pushes.length > 0 && pushes.every(isRepository)
  })
  return (matches.find((remote) => remote.name === 'origin') ?? matches[0])?.name ?? null
}

const FETCH_TIMEOUT_MS = 5 * 60_000

/** Git's own words for a failed fetch, with a hint for the two failures a bare message does not explain. */
function fetchFailureText(error: unknown): string {
  const message = processMessage(error)
  const stopped = Boolean(error && typeof error === 'object' && ((error as { killed?: unknown }).killed === true || (error as { code?: unknown }).code === 'ETIMEDOUT'))
  if (stopped) return `The fetch did not finish in ${FETCH_TIMEOUT_MS / 60_000} minutes and was stopped. ${message}`
  if (/fsck|badObject|bad object|invalid (?:tree|commit|tag|object)|malformed|zeroPadded|badTimezone|object .* is corrupt/i.test(message)) {
    return `Git rejected objects in this pull request as malformed (its checks run on every fetched object). ${message}`
  }
  return message
}

const LOOKUP_TTL_MS = 30_000
const IDENTITY_TTL_MS = 10 * 60_000
const AVAILABILITY_TTL_MS = 60_000
/** How long a failure that will not fix itself (not on GitHub, signed out, rate limited) is remembered. */
const NEGATIVE_TTL_MS = 30_000
/** A client's `force` cannot reach the host more often than this for one entry. */
const FORCE_MIN_AGE_MS = 5_000

/** The daemon lives as long as the app, so every cache keeps at most this many entries, oldest first out. */
const MAX_CACHE_ENTRIES = 500

function remember<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next()
    if (oldest.done) break
    map.delete(oldest.value)
  }
}

/** Failures worth remembering briefly: asking again at once only repeats them. */
function isLastingFailure(message: string): boolean {
  const kind = classifyGhFailure(message)
  return kind === 'not-github' || kind === 'unauthenticated' || kind === 'rate-limited'
}

function isLastingReadError(error: unknown): boolean {
  return error instanceof PullRequestReadError && (error.kind === 'unauthenticated' || error.kind === 'not-github' || error.kind === 'rate-limited')
}

/**
 * Reads shared between callers. A fresh value answers without a command; concurrent callers
 * join one read, `force` included, which only skips a fresh value. Failures are never kept.
 * `notBefore` asks for what the host shows from that time on: a value whose read started before
 * it is not reused, nor a read in flight that started before it.
 */
class ReadCache<T> {
  /** `from`: when the read that gave the value started. */
  private readonly values = new Map<string, { at: number; from: number; ttlMs: number; result: { value: T } | { error: unknown } }>()
  private readonly flights = new Map<string, { promise: Promise<T>; from: number }>()

  /** `heard` gets each value the host answered with, once, with when the read that gave it started; the value it returns is the answer. */
  constructor(private readonly ttlMs: number, private readonly clock: () => number, private readonly heard: (value: T, askedAt: number) => T = (value) => value) {}

  /**
   * `cacheable` decides whether a value is kept; `shortLived` keeps one only briefly (a failure
   * that will not fix itself, such as a folder that is not on GitHub); `cacheError` does the same
   * for a thrown error. `force` skips a stored value only once it is `FORCE_MIN_AGE_MS` old.
   */
  read(
    key: string,
    load: () => Promise<T>,
    options: {
      force?: boolean
      cacheable?: (value: T) => boolean
      shortLived?: (value: T) => boolean
      cacheError?: (error: unknown) => boolean
      /** A stored "nothing there" answer: a forced read never reuses one, since what it asks for may exist by now. Joining a read in flight is unchanged. */
      negative?: (value: T) => boolean
      /** Only a read started at or after this time (by the cache's clock) answers. */
      notBefore?: number
    } = {}
  ): Promise<T> {
    const before = (from: number) => options.notBefore !== undefined && from < options.notBefore
    const hit = this.values.get(key)
    const staleNegative = options.force === true && hit !== undefined && 'value' in hit.result && options.negative?.(hit.result.value) === true
    if (hit && !staleNegative && !before(hit.from)) {
      const age = this.clock() - hit.at
      if (age < (options.force ? Math.min(hit.ttlMs, FORCE_MIN_AGE_MS) : hit.ttlMs)) {
        return 'error' in hit.result ? Promise.reject(hit.result.error) : Promise.resolve(hit.result.value)
      }
    }
    const joined = this.flights.get(key)
    if (joined && !before(joined.from)) return joined.promise
    const from = this.clock()
    // A read that was invalidated, or overtaken by a later one, while it ran describes the state before it.
    const current = () => this.flights.get(key)?.promise === started
    const started: Promise<T> = load().then(
      (answer) => {
        const value = this.heard(answer, from)
        if (current()) {
          this.flights.delete(key)
          if (!options.cacheable || options.cacheable(value)) {
            remember(this.values, key, { at: this.clock(), from, ttlMs: options.shortLived?.(value) ? NEGATIVE_TTL_MS : this.ttlMs, result: { value } })
          }
        }
        return value
      },
      (error: unknown) => {
        if (current()) {
          this.flights.delete(key)
          if (options.cacheError?.(error)) remember(this.values, key, { at: this.clock(), from, ttlMs: NEGATIVE_TTL_MS, result: { error } })
        }
        throw error
      }
    )
    this.flights.set(key, { promise: started, from })
    return started
  }

  invalidatePrefix(prefix: string): void {
    for (const key of [...this.values.keys()]) if (key.startsWith(prefix)) this.values.delete(key)
    for (const key of [...this.flights.keys()]) if (key.startsWith(prefix)) this.flights.delete(key)
  }
}

function repositoryPrefix(identity: RepositoryIdentity): string {
  return `${identity.host.toLowerCase()}\u0000${identity.nameWithOwner.toLowerCase()}\u0000`
}

/** The key of a pull request's files, or of one of its commits'. */
function filesKey(identity: PullRequestIdentity, commit: string | undefined): string {
  return `${pullRequestIdentityKey(identity)}\u0000${commit ?? ''}`
}

type GhProbe = { ok: true } | { ok: false; reason: 'gh-missing' | 'error'; message: string }

/** GitHub (github.com or an Enterprise Server) through the `gh` CLI. */
export class GitHubCodeHost implements CodeHost {
  private probe: { at: number; result: GhProbe } | null = null
  private readonly defaultBranches = new Map<string, string>()
  private readonly identities: ReadCache<RepositoryIdentity>
  private readonly lookups: ReadCache<GitPullRequestLookup>
  private readonly details: ReadCache<PullRequestDetail>
  private readonly remarkSends = new RemarkSends()
  private readonly issues: ReadCache<IssueDetail | null>
  private readonly choices: ReadCache<PullRequestChoices>
  private readonly fileLists: ReadCache<ListedFiles>
  private readonly commitPages: ReadCache<PullRequestCommits>
  /** The last list of each pull request and commit, which its files are read from however old it is. */
  private readonly shownFiles = new Map<string, ListedFiles>()
  /** Commits a pull request was seen to have. */
  private readonly seenCommits = new Map<string, Set<string>>()
  private readonly lists: ReadCache<PullRequestListItem[]>
  private readonly tabLists: ReadCache<RepositoryListRead>
  private readonly viewers: ReadCache<string>
  private readonly linkSubjects: ReadCache<LinkSubject | null>
  private readonly pullRequestListeners = new Set<(standings: readonly PullRequestStanding[]) => void>()
  /** The newest the host said of a pull request, by address. */
  private readonly standings = new Map<string, PullRequestStanding>()

  constructor(
    private readonly runExecutable: ExecutableRunner = gitHubRunner,
    private readonly clock: () => number = Date.now
  ) {
    this.identities = new ReadCache(IDENTITY_TTL_MS, clock)
    this.lookups = new ReadCache(LOOKUP_TTL_MS, clock, (lookup, askedAt) => {
      if (lookup.state !== 'found') return lookup
      const [pullRequest, ...others] = this.heard([lookup.pullRequest, ...(lookup.others ?? [])], askedAt)
      return { ...lookup, pullRequest, ...(lookup.others ? { others } : {}) }
    })
    this.details = new ReadCache(LOOKUP_TTL_MS, clock, (detail, askedAt) => this.heard([detail], askedAt)[0])
    this.issues = new ReadCache(LOOKUP_TTL_MS, clock)
    this.choices = new ReadCache(LOOKUP_TTL_MS, clock)
    this.fileLists = new ReadCache(LOOKUP_TTL_MS, clock)
    this.commitPages = new ReadCache(LOOKUP_TTL_MS, clock)
    this.lists = new ReadCache(LOOKUP_TTL_MS, clock)
    this.tabLists = new ReadCache(LOOKUP_TTL_MS, clock, (list, askedAt) => {
      this.heard(Object.values(list.parts).flatMap(({ rows }) => rows.filter((row) => row.kind === 'pull')), askedAt)
      return list
    })
    this.viewers = new ReadCache(IDENTITY_TTL_MS, clock)
    this.linkSubjects = new ReadCache(LOOKUP_TTL_MS, clock)
  }

  onPullRequests(listener: (standings: readonly PullRequestStanding[]) => void): () => void {
    this.pullRequestListeners.add(listener)
    return () => { this.pullRequestListeners.delete(listener) }
  }

  /** Tells what the host answered to a question asked at `askedAt`, and gives it back; each as the newest heard of it. */
  private heard<T extends PullRequestStanding>(answers: readonly T[], askedAt: number): T[] {
    const pullRequests = answers.map((answer) => {
      const { url, title, state, isDraft, checkCounts } = answer
      const key = url.toLowerCase()
      if (askedAt >= (this.standings.get(key)?.askedAt ?? 0)) remember(this.standings, key, { url, title, state, isDraft, checkCounts, askedAt })
      return this.newest({ ...answer, askedAt })
    })
    if (pullRequests.length) for (const listener of this.pullRequestListeners) listener(pullRequests)
    return pullRequests
  }

  /** A pull request as it was read, standing as the newest answer of the host says. */
  private newest<T extends PullRequestStanding>(pullRequest: T): T {
    const known = this.standings.get(pullRequest.url.toLowerCase())
    return known && (known.askedAt ?? 0) > (pullRequest.askedAt ?? 0) ? withStanding(pullRequest, known) : pullRequest
  }

  async followPullRequests(host: string, pushes: readonly PushedBranch[], urls: readonly string[]): Promise<Array<FoundPullRequest[] | null>> {
    const probe = await this.probeGh()
    if (!probe.ok) throw new PullRequestReadError(probe.message, probe.reason)
    const askedAt = this.clock()
    try {
      const { found, listed } = await followGitHubPullRequests(this.runExecutable, host, pushes, urls)
      const newest = new Map(this.heard([...found.flatMap((pulls) => pulls ?? []), ...listed], askedAt).map((pull) => [pull.url, pull]))
      return found.map((pulls) => pulls && pulls.map(({ url }) => newest.get(url)!))
    } catch (error) {
      rethrowGitPolicyError(error)
      throw await this.detailFailure(undefined, null, 0, error)
    }
  }

  /**
   * Reads the title and body of a GitHub pull request or issue by explicit repository identity.
   * Bounded by `timeoutMs`, cached for 30 seconds per link, and returns null on any failure or missing `gh`.
   */
  async readLinkSubject(link: LinkSubjectQuery, options: { cwd?: string; timeoutMs?: number } = {}): Promise<LinkSubject | null> {
    if (!Number.isSafeInteger(link.number) || link.number < 1) return null
    const host = link.host.trim().toLowerCase()
    const nameWithOwner = link.nameWithOwner.trim()
    const parts = nameWithOwner.split('/')
    if (
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i.test(host)
      || parts.length !== 2
      || parts.some((part) => !part || part.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(part))
    ) {
      return null
    }
    const probe = await this.probeGh()
    if (!probe.ok) return null
    const key = `${host}\u0000${nameWithOwner.toLowerCase()}\u0000${link.kind}\u0000${link.number}`
    try {
      return await this.linkSubjects.read(key, async () => {
        const subcommand = link.kind === 'pull' ? 'pr' : 'issue'
        const { stdout } = await this.runExecutable(
          'gh',
          [subcommand, 'view', String(link.number), '--repo', `${host}/${nameWithOwner}`, '--json', 'title,body'],
          { ...(options.cwd ? { cwd: options.cwd } : {}), timeoutMs: options.timeoutMs ?? 3_000 }
        )
        const parsed = JSON.parse(stdout) as { title?: unknown; body?: unknown }
        const title = typeof parsed?.title === 'string' ? parsed.title.trim() : ''
        if (!title) return null
        const body = typeof parsed?.body === 'string' ? parsed.body : ''
        const segment = link.kind === 'pull' ? 'pull' : 'issues'
        return {
          url: `https://${host}/${nameWithOwner}/${segment}/${link.number}`,
          kind: link.kind,
          number: link.number,
          title,
          body
        }
      }, { cacheError: (error) => isLastingFailure(processMessage(error)) })
    } catch {
      return null
    }
  }

  repositoryIdentity(cwd: string): Promise<RepositoryIdentity> {
    return this.identities.read(cwd, async () => {
      const { stdout } = await this.runExecutable('gh', ['repo', 'view', '--json', 'nameWithOwner,url'], { cwd })
      const identity = parseRepositoryIdentity(stdout)
      if (!identity) throw new Error('GitHub CLI returned an unexpected repository response.')
      return identity
    }, { cacheError: (error) => isLastingFailure(processMessage(error)) })
  }

  /**
   * Looks up the pull request for a branch, by default the folder's current one. Naming
   * the branch keeps a slow lookup from answering for a branch checked out meanwhile.
   * Shared by every folder of the repository for 30 seconds.
   */
  async lookupPullRequest(cwd: string, requestedBranch?: string, options: { force?: boolean } = {}): Promise<GitPullRequestLookup> {
    const branch = requestedBranch?.trim() || await this.runExecutable('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd })
      .then((result) => branchOfHeadRef(result.stdout), () => undefined)
    if (!branch) return { state: 'unavailable', reason: 'no-branch', message: 'There is no branch checked out.' }
    // Git refuses branch names that start with a dash; never let one read as a gh flag.
    if (branch.startsWith('-')) return { state: 'unavailable', reason: 'error', message: 'Unsupported branch name.' }

    const probe = await this.probeGh()
    if (!probe.ok) return { state: 'unavailable', reason: probe.reason, message: probe.message }

    let identity: RepositoryIdentity
    try {
      identity = await this.repositoryIdentity(cwd)
    } catch (error) {
      return this.lookupFailure(cwd, branch, error)
    }
    const lookup = await this.lookups.read(
      `${repositoryPrefix(identity)}${branch}`,
      () => this.readLookup(cwd, branch, identity.host),
      {
        force: options.force,
        // An unavailable lookup is kept only when asking again would fail the same way.
        cacheable: (lookup) => lookup.state !== 'unavailable' || isLastingFailure(lookup.message),
        shortLived: (lookup) => lookup.state === 'unavailable',
        // A forced lookup is asked because a pull request may have appeared (a push, a create, a duplicate check).
        negative: (lookup) => lookup.state === 'none'
      }
    )
    if (lookup.state !== 'found') return lookup
    return { ...lookup, pullRequest: this.newest(lookup.pullRequest), ...(lookup.others ? { others: lookup.others.map((other) => this.newest(other)) } : {}) }
  }

  private async readLookup(cwd: string, branch: string, host: string): Promise<GitPullRequestLookup> {
    try {
      // `pr list --head` matches branch names only; `pr view <branch>` reads an all-digit branch as a PR number.
      // One read of every state lists the branch's pull requests; an open one wins over a newer closed one, as `pr view` would choose.
      const list = (state: 'open' | 'all') => this.runExecutable(
        'gh',
        ['pr', 'list', '--head', branch, '--state', state, '--limit', String(PULL_REQUEST_CANDIDATES), '--json', PULL_REQUEST_FIELDS],
        { cwd }
      ).then((result) => parseOwnPullRequests(result.stdout))
      const all = await list('all')
      if (!all) return { state: 'unavailable', reason: 'error', message: 'GitHub CLI returned an unexpected pull request response.' }
      let open = all.find((pullRequest) => pullRequest.state === 'open')
      // A full page may have left an open one out behind newer closed ones.
      if (!open && all.length >= PULL_REQUEST_CANDIDATES) open = (await list('open'))?.[0]
      const pullRequest = open ?? all[0]
      if (!pullRequest) return { state: 'none', isDefaultBranch: await this.isDefaultBranch(cwd, branch) }
      const others = all.filter((other) => other.number !== pullRequest.number).sort((a, b) => b.number - a.number)
      return others.length > 0 ? { state: 'found', pullRequest, others } : { state: 'found', pullRequest }
    } catch (error) {
      return this.lookupFailure(cwd, branch, error, host)
    }
  }

  private async lookupFailure(cwd: string, branch: string, error: unknown, host?: string): Promise<GitPullRequestLookup> {
    const message = processMessage(error)
    if (classifyGhFailure(message) === 'rate-limited') {
      const resetAt = await this.rateLimitReset(host, cwd)
      return { state: 'unavailable', reason: 'rate-limited', message, ...(resetAt ? { resetAt } : {}) }
    }
    const kind = classifyPullRequestFailure(message)
    if (kind === 'none') return { state: 'none', isDefaultBranch: await this.isDefaultBranch(cwd, branch) }
    if (kind === 'not-github') return { state: 'unavailable', reason: 'not-github', message }
    if (kind === 'unauthenticated') return { state: 'unavailable', reason: 'unauthenticated', message }
    return { state: 'unavailable', reason: 'error', message }
  }

  /** When the host answers again after a rate limit (ISO). GitHub answers this question for free; undefined when it does not say. */
  private async rateLimitReset(host: string | undefined, cwd: string | undefined): Promise<string | undefined> {
    if (!host) return undefined
    try {
      const { stdout } = await this.runExecutable('gh', ['api', '--hostname', host, 'rate_limit', '--jq', RATE_LIMIT_RESET_JQ], { ...(cwd ? { cwd } : {}), timeoutMs: 5_000 })
      const seconds = stdout.trim()
      return /^\d{9,11}$/.test(seconds) ? new Date(Number(seconds) * 1000).toISOString() : undefined
    } catch (error) {
      rethrowGitPolicyError(error)
      return undefined
    }
  }

  /**
   * One pull request with its reviews, comments and checks. The line comments are read newest first, at most
   * five pages of 100, so a busy pull request shows its latest ones; every read of them is projected and capped
   * by gh itself. When a page of them fails the rest is still returned, with why (`lineCommentsError`), and is not
   * kept, so asking again reads them. Shared by every folder of the repository for 30 seconds; `force` only skips a value younger than that.
   * `notBefore`: only a read started at or after that time answers (a wake's last read at its deadline).
   */
  async getPullRequestDetail(cwd: string, number: number, options: { force?: boolean; lineComments?: boolean; notBefore?: number } = {}): Promise<PullRequestDetail> {
    if (!Number.isSafeInteger(number) || number < 1) throw new PullRequestReadError('Unsupported pull request number.', 'error')
    const probe = await this.probeGh()
    if (!probe.ok) throw new PullRequestReadError(probe.message, probe.reason)

    let identity: RepositoryIdentity
    try {
      identity = await this.repositoryIdentity(cwd)
    } catch (error) {
      throw await this.detailFailure(cwd, null, number, error)
    }
    const pullRequest: PullRequestIdentity = { ...identity, number }
    // Without line comments (a watch reads those itself, a page at a time) the read is its own cache entry: one `gh pr view`.
    const withLines = options.lineComments !== false
    return this.newest(await this.details.read(
      withLines ? pullRequestIdentityKey(pullRequest) : `${pullRequestIdentityKey(pullRequest)}\u0000view`,
      () => this.readDetail(cwd, pullRequest, withLines).catch(async (error: unknown) => {
        throw error instanceof PullRequestReadError ? error : await this.detailFailure(cwd, identity, number, error)
      }),
      // A failure that asking again would only repeat is kept briefly, so a signed-out or limited host is not hammered.
      { force: options.force, notBefore: options.notBefore, cacheable: (detail) => !detail.lineCommentsError, cacheError: isLastingReadError }
    ))
  }

  async getPullRequestDetailByIdentity(
    identity: PullRequestIdentity,
    options: { force?: boolean; lineComments?: boolean } = {}
  ): Promise<PullRequestDetail> {
    const pullRequest = await this.readableIdentity(identity)
    const withLines = options.lineComments !== false
    return this.newest(await this.details.read(
      withLines ? pullRequestIdentityKey(pullRequest) : `${pullRequestIdentityKey(pullRequest)}\u0000view`,
      () => this.readDetail(undefined, pullRequest, withLines, true).catch(async (error: unknown) => {
        throw error instanceof PullRequestReadError ? error : await this.detailFailure(undefined, pullRequest, pullRequest.number, error)
      }),
      { force: options.force, cacheable: (detail) => !detail.lineCommentsError, cacheError: isLastingReadError }
    ))
  }

  /** The identity as gh's arguments take it, once it can only name a repository there and gh runs. */
  private async readableIdentity(identity: PullRequestIdentity): Promise<PullRequestIdentity> {
    if (!Number.isSafeInteger(identity.number) || identity.number < 1) throw new PullRequestReadError('Unsupported pull request number.', 'error')
    const host = identity.host.trim().toLowerCase()
    const nameWithOwner = identity.nameWithOwner.trim()
    const parts = nameWithOwner.split('/')
    if (
      !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/i.test(host)
      || parts.length !== 2
      || parts.some((part) => !part || part.startsWith('-') || !/^[A-Za-z0-9._-]+$/.test(part))
    ) {
      throw new PullRequestReadError('Unsupported pull request repository.', 'error')
    }
    const probe = await this.probeGh()
    if (!probe.ok) throw new PullRequestReadError(probe.message, probe.reason)
    return { host, nameWithOwner, number: identity.number }
  }

  async getIssueByIdentity(identity: PullRequestIdentity, options: { force?: boolean } = {}): Promise<IssueDetail | null> {
    const issue = await this.readableIdentity(identity)
    return this.issues.read(
      pullRequestIdentityKey(issue),
      () => this.readIssue(issue).catch(async (error: unknown) => {
        rethrowGitPolicyError(error)
        throw await this.detailFailure(undefined, issue, issue.number, error, 'issue')
      }),
      { force: options.force, cacheError: isLastingReadError }
    )
  }

  async listChoices(identity: PullRequestIdentity, what: PullRequestChoiceKind): Promise<PullRequestChoices> {
    const page = await this.readableIdentity(identity)
    return this.choices.read(`${repositoryPrefix(page)}${what}`, () => readGitHubChoices(this.runExecutable, page, what).catch(async (error: unknown) => {
      rethrowGitPolicyError(error)
      throw await this.detailFailure(undefined, page, page.number, error)
    }), { cacheError: isLastingReadError })
  }

  async checkLog(identity: PullRequestIdentity, job: string): Promise<PullRequestCheckLog> {
    return readGitHubCheckLog(this.runExecutable, await this.readableIdentity(identity), job)
  }

  async ranForCommit(identity: PullRequestIdentity, commit: string, of: 'job' | 'run', ids: readonly string[]): Promise<boolean> {
    return ranForCommit(this.runExecutable, await this.readableIdentity(identity), commit, of, ids)
  }

  async listPullRequestFiles(identity: PullRequestIdentity, options: { commit?: string; force?: boolean } = {}): Promise<PullRequestFiles> {
    return (await this.listedFiles(await this.readableIdentity(identity), options.commit, options.force)).list
  }

  async readPullRequestFile(identity: PullRequestIdentity, file: { path: string; headSha: string; commit?: string }): Promise<PullRequestFileContent> {
    const page = await this.readableIdentity(identity)
    const listed = await this.listedAt(page, file.headSha, file.commit)
    const entry = listed.byPath.get(file.path)
    if (!entry) throw new PullRequestReadError(`${file.path} is not changed there.`, 'error')
    return readGitHubPullRequestFile(this.runExecutable, page, listed, entry).catch(async (error: unknown) => {
      if (saysNotFound(error)) throw new PullRequestReadError(`GitHub has no ${file.path} at that commit.`, 'not-found')
      throw await this.detailFailure(undefined, page, page.number, error)
    })
  }

  async readPullRequestDiff(identity: PullRequestIdentity, headSha: string, max: number): Promise<FileDiffText[]> {
    const page = await this.readableIdentity(identity)
    const listed = await this.listedAt(page, headSha)
    const patches = await readGitHubPullRequestPatches(this.runExecutable, page, listed, max).catch(async (error: unknown) => {
      rethrowGitPolicyError(error)
      throw await this.detailFailure(undefined, page, page.number, error)
    })
    return listed.list.files.map((file) => ({ ...file, patch: patches.get(file.path) || null }))
  }

  /** The list as it was shown, at the commit it was shown at. */
  private async listedAt(page: PullRequestIdentity, headSha: string, commit?: string): Promise<ListedFiles> {
    const shown = this.shownFiles.get(filesKey(page, commit))
    const listed = shown?.list.headSha === headSha ? shown : await this.listedFiles(page, commit, true)
    if (listed.list.headSha !== headSha) throw new PullRequestReadError('The pull request has new commits. Refresh it to see them.', 'error')
    return listed
  }

  async listPullRequestCommits(identity: PullRequestIdentity, options: { before?: string; force?: boolean } = {}): Promise<PullRequestCommits> {
    const page = await this.readableIdentity(identity)
    const key = pullRequestIdentityKey(page)
    const read = await this.commitPages.read(`${key}\u0000${options.before ?? ''}`, () => (
      listGitHubPullRequestCommits(this.runExecutable, page, options.before ?? null).catch(async (error: unknown) => {
        rethrowGitPolicyError(error)
        throw await this.detailFailure(undefined, page, page.number, error)
      })
    ), { force: options.force, cacheError: isLastingReadError })
    remember(this.seenCommits, key, new Set([...this.seenCommits.get(key) ?? [], ...read.commits.map((commit) => commit.sha)]))
    return read
  }

  private listedFiles(page: PullRequestIdentity, commit: string | undefined, force: boolean | undefined): Promise<ListedFiles> {
    const key = filesKey(page, commit)
    return this.fileLists.read(key, async () => {
      try {
        if (commit !== undefined) await this.requireCommit(page, commit)
        const listed = await (commit === undefined
          ? listGitHubPullRequestFiles(this.runExecutable, page)
          : listGitHubCommitFiles(this.runExecutable, page, commit))
        remember(this.shownFiles, key, listed)
        return listed
      } catch (error) {
        rethrowGitPolicyError(error)
        throw await this.detailFailure(undefined, page, page.number, error)
      }
    }, { force, cacheError: isLastingReadError })
  }

  /** Refuses a commit that is not the pull request's: a caller that may read only this one must not read the repository through it. */
  private async requireCommit(page: PullRequestIdentity, commit: string): Promise<void> {
    if (!COMMIT_SHA.test(commit)) throw new PullRequestReadError('Unsupported commit.', 'error')
    const seen = () => this.seenCommits.get(pullRequestIdentityKey(page))?.has(commit) === true
    let before: string | undefined
    while (!seen()) {
      const read = await this.listPullRequestCommits(page, { before })
      if (seen()) return
      if (!read.before) throw new PullRequestReadError(`Commit ${commit.slice(0, 7)} is not in #${page.number}.`, 'not-found')
      before = read.before
    }
  }

  async changeByIdentity(identity: PullRequestIdentity, kind: 'pull' | 'issue', change: PullRequestChange, userRequested: UserAction): Promise<PullRequestChanged> {
    const page = await this.readableIdentity(identity)
    try {
      return await this.remarkSends.once(change, () => applyGitHubChange(this.runExecutable, page, kind, change, userRequested, {
        viewer: () => this.viewerLoginForHost(page.host),
        lineComment: { jq: LINE_COMMENT_JQ, maxOutput: LINE_COMMENT_OUTPUT, parse: parseLineCommentPage }
      }))
    } catch (error) {
      if (error instanceof PullRequestChangeError && error.kind === 'access') {
        const viewer = await this.viewerLoginForHost(page.host)
        if (viewer) throw new PullRequestChangeError(`${error.message} You are signed in as ${viewer}.`, 'access')
      }
      throw error
    } finally {
      this.forgetReads(page)
    }
  }

  /** After a change, whatever its outcome: what was read before it may no longer be so. */
  private forgetReads(identity: RepositoryIdentity): void {
    const prefix = repositoryPrefix(identity)
    for (const cache of [this.lookups, this.lists, this.tabLists, this.details, this.issues, this.fileLists, this.commitPages]) cache.invalidatePrefix(prefix)
  }

  private async readIssue(issue: PullRequestIdentity): Promise<IssueDetail | null> {
    const [owner, repository] = issue.nameWithOwner.split('/')
    const endpoint = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/issues/${issue.number}`
    const readImages = (of: string) => this.readRendered(undefined, issue.host, of, IMAGE_TAGS_JQ)
    const commentImages = (page: number) => readImages(`${endpoint}/comments?per_page=100&page=${page}`)
    const [{ stdout }, activity, described, firstPage] = await Promise.all([
      withoutUnknownField((fields) => this.runExecutable(
        'gh',
        ['issue', 'view', String(issue.number), '--repo', `${issue.host}/${issue.nameWithOwner}`, '--json', fields, '--jq', ISSUE_VIEW_JQ]
      ), ISSUE_FIELDS, ISSUE_PULL_REQUESTS_FIELD),
      readPageActivity(this.runExecutable, issue, 'issue'),
      readImages(endpoint),
      commentImages(1)
    ])
    const detail = parseIssueDetail(issue, stdout)
    if (!detail) throw new PullRequestReadError('GitHub CLI returned an unexpected issue response.', 'error')
    if (detail === 'pull-request') return null
    if (activity) detail.activity = activity
    // The panel starts at the newest comments, so of a long conversation the last page's images are read as well.
    const lastPage = Math.ceil(detail.comments.length / 100)
    detail.imageProxies = imageProxies([described, firstPage, lastPage > 1 ? await commentImages(lastPage) : null])
    return detail
  }

  private async readDetail(cwd: string | undefined, pullRequest: PullRequestIdentity, withLines = true, explicitRepo = false): Promise<PullRequestDetail> {
    const [owner, repository] = pullRequest.nameWithOwner.split('/')
    const repo = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`
    const pull = `${repo}/pulls/${pullRequest.number}`
    const execOptions = cwd ? { cwd } : {}
    const readView = (fields: string) => this.runExecutable('gh', [
      'pr', 'view', String(pullRequest.number),
      ...(explicitRepo ? ['--repo', `${pullRequest.host}/${pullRequest.nameWithOwner}`] : []),
      '--json', fields, '--jq', PULL_REQUEST_VIEW_JQ
    ], execOptions)
    // Read beside the rest, and awaited last, so the page takes no longer for it.
    const around = withLines ? readPageActivity(this.runExecutable, pullRequest, 'pull', cwd) : Promise.resolve(undefined)
    // A page that can't be read fails on its own; this one is then nobody's.
    around.catch(() => undefined)
    const readImages = (endpoint: string) => this.readRendered(cwd, pullRequest.host, endpoint, IMAGE_TAGS_JQ)
    // All at once, as one after another they take seconds. The images start last, so they don't take the end of a quota from the rest.
    const [{ stdout: view }, facts, lines, described, conversation, reviewed] = await Promise.all([
      withoutUnknownField(readView, PULL_REQUEST_DETAIL_FIELDS, CLOSING_ISSUES_FIELD),
      this.readPullRequestFacts(cwd, pullRequest, pull),
      withLines ? this.readLineComments(cwd, pullRequest.host, pull) : undefined,
      withLines ? readImages(pull) : undefined,
      withLines ? this.readRendered(cwd, pullRequest.host, `${repo}/issues/${pullRequest.number}/comments?per_page=${LINE_COMMENT_PAGE_SIZE}`, COMMENT_IMAGES_AND_EDITS_JQ) : undefined,
      withLines ? readImages(`${pull}/reviews?per_page=100`) : undefined
    ])
    const comments = conversation as { images?: unknown; edits?: unknown } | null | undefined
    const editedConversationIds = editedConversationCommentIds(view)
    const commentEdits = editedConversationIds.size > 0
      ? await this.readConversationCommentEdits(cwd, pullRequest, editedConversationIds, comments?.edits)
      : new Map<string, string>()
    const detail = parsePullRequestDetail(pullRequest, view, lines?.pages ?? [], lines?.truncated, { ...facts, commentEdits })
    if (!detail) throw new PullRequestReadError('GitHub CLI returned an unexpected pull request response.', 'error')
    if (lines?.error) detail.lineCommentsError = lines.error
    const activity = await around
    if (activity) detail.activity = activity
    if (lines) detail.imageProxies = imageProxies([described, comments?.images, reviewed, ...lines.images])
    return detail
  }

  /** The line comments, newest first, each page's images beside the next page. A page that fails ends them, with why. */
  private async readLineComments(cwd: string | undefined, host: string, pull: string): Promise<LineCommentPages> {
    const pages: string[] = []
    const images: Array<Promise<unknown>> = []
    let lastCount = 0
    let error: string | undefined
    for (let page = 1; page <= LINE_COMMENT_MAX_PAGES; page++) {
      const endpoint = `${pull}/comments?sort=created&direction=desc&per_page=${LINE_COMMENT_PAGE_SIZE}&page=${page}`
      let stdout: string
      try {
        ({ stdout } = await this.runExecutable('gh', ['api', '--hostname', host, endpoint, '--jq', LINE_COMMENT_JQ], { ...(cwd ? { cwd } : {}), maxOutput: LINE_COMMENT_OUTPUT }))
      } catch (failure) {
        rethrowGitPolicyError(failure)
        error = ghFailureText(failure)
        break
      }
      const parsed = parseLineCommentPage(stdout)
      if (!parsed) {
        error = 'GitHub CLI returned an unexpected comments response.'
        break
      }
      pages.push(stdout)
      lastCount = parsed.length
      if (lastCount > 0) images.push(this.readRendered(cwd, host, endpoint, IMAGE_TAGS_JQ))
      if (lastCount < LINE_COMMENT_PAGE_SIZE) break
    }
    const truncated = pages.length === LINE_COMMENT_MAX_PAGES && lastCount === LINE_COMMENT_PAGE_SIZE
    return { pages, images: await Promise.all(images), truncated, error }
  }

  /** What `jq` keeps of an answer with its remarks as HTML; null when it can't be read, as a page opens without its images. */
  private async readRendered(cwd: string | undefined, host: string, endpoint: string, jq: string): Promise<unknown> {
    try {
      const { stdout } = await this.runExecutable(
        'gh',
        ['api', '--hostname', host, endpoint, '-H', IMAGE_MEDIA_HEADER, '--jq', jq],
        { ...(cwd ? { cwd } : {}), timeoutMs: 5_000 }
      )
      return JSON.parse(stdout)
    } catch {
      return null
    }
  }

  /**
   * What `gh pr view` leaves out, from the REST API: how the author relates to the repository (`OWNER`, `MEMBER`,
   * `CONTRIBUTOR`…), who is asked to review and how many commits there are. A failed or unreadable answer (often
   * GitHub's rate limit) leaves the last two unknown and the association `UNCHECKED`: never trusted, as `NONE` is, but
   * not reported as the person being a stranger. A pull request must still open when it cannot be read.
   */
  private async readPullRequestFacts(cwd: string | undefined, pullRequest: PullRequestIdentity, pull: string): Promise<Required<Pick<PullRequestDetailMetadata, 'authorAssociation' | 'reviewRequests' | 'commitCount'>>> {
    try {
      const { stdout } = await this.runExecutable('gh', ['api', '--hostname', pullRequest.host, pull, '--jq', PULL_REQUEST_FACTS_JQ], cwd ? { cwd } : {})
      const facts = JSON.parse(stdout) as Record<string, unknown>
      const association = upper(facts.association)
      return {
        authorAssociation: /^[A-Z_]{1,40}$/.test(association) ? association : UNCHECKED_ASSOCIATION,
        reviewRequests: gitHubReviewRequests(facts, pullRequest.nameWithOwner),
        commitCount: numberOrNull(facts.commits)
      }
    } catch (error) {
      rethrowGitPolicyError(error)
      return { authorAssociation: UNCHECKED_ASSOCIATION, reviewRequests: null, commitCount: null }
    }
  }

  /**
   * Reads `updated_at` timestamps for edited conversation comments through the REST issue-comments endpoint (pure GET),
   * since `gh pr view --json comments` only exposes `includesCreatedEdit` and omits edit times. Stops as soon as every
   * edited id has been matched or a page comes back short; a failure leaves edit times absent so the PR still opens.
   * `firstPage` is the first page when it was read already.
   */
  private async readConversationCommentEdits(
    cwd: string | undefined,
    pullRequest: PullRequestIdentity,
    wantedIds: ReadonlySet<string>,
    firstPage?: unknown
  ): Promise<Map<string, string>> {
    const edits = new Map<string, string>()
    const [owner, repository] = pullRequest.nameWithOwner.split('/')
    const endpoint = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/issues/${pullRequest.number}/comments`
    const execOptions = cwd ? { cwd } : {}
    const remaining = new Set(wantedIds)
    try {
      for (let page = 1; page <= CONVERSATION_EDIT_MAX_PAGES && remaining.size > 0; page++) {
        const { stdout } = page === 1 && Array.isArray(firstPage) ? { stdout: JSON.stringify(firstPage) } : await this.runExecutable(
          'gh',
          [
            'api', '--hostname', pullRequest.host,
            `${endpoint}?per_page=${LINE_COMMENT_PAGE_SIZE}&page=${page}`,
            '--jq', CONVERSATION_COMMENT_EDITS_JQ
          ],
          execOptions
        )
        const parsed = parseConversationCommentEditsPage(stdout)
        if (!parsed) break
        for (const entry of parsed) {
          if (entry.editedAt) edits.set(entry.id, entry.editedAt)
          remaining.delete(entry.id)
        }
        if (parsed.length < LINE_COMMENT_PAGE_SIZE) break
      }
    } catch (error) {
      rethrowGitPolicyError(error)
    }
    return edits
  }

  /** A failed detail read with the host's own message, plus where and as whom it failed when that explains it. */
  private async detailFailure(cwd: string | undefined, identity: RepositoryIdentity | null, number: number, error: unknown, what: 'pull request' | 'issue' = 'pull request'): Promise<PullRequestReadError> {
    if (error instanceof PullRequestReadError) return error
    if (isMissingExecutable(error)) return new PullRequestReadError('GitHub CLI (gh) was not found. Install it to see pull requests.', 'gh-missing')
    const message = processMessage(error)
    const kind = classifyGhFailure(message)
    const first = message.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? message
    if (kind === 'not-found') {
      const viewer = identity ? await this.viewerLoginForHost(identity.host, cwd) : null
      const host = identity && hostWithoutPort(identity.host) !== 'github.com' ? ` on ${identity.host}` : ''
      const where = identity ? `${identity.nameWithOwner}${host}` : (cwd ?? 'this repository')
      const account = viewer ? `your GitHub account (${viewer})` : 'your GitHub account'
      return new PullRequestReadError(`Couldn't find ${what} #${number} in ${where}. It may not exist, or ${account} may not have access to it.`, 'not-found')
    }
    if (kind === 'unauthenticated') {
      const where = identity ? ` to ${identity.host}` : ''
      const scope = cwd ? ` for ${cwd}` : ''
      return new PullRequestReadError(`${first} — not signed in${where}${scope}.`, 'unauthenticated')
    }
    if (kind === 'not-github') return new PullRequestReadError(`${first} — ${cwd ?? identity?.nameWithOwner ?? 'this repository'} is not a GitHub repository.`, 'not-github')
    if (kind === 'rate-limited') return new PullRequestReadError(message, kind, await this.rateLimitReset(identity?.host, cwd))
    return new PullRequestReadError(message, kind === 'none' ? 'error' : kind)
  }

  async createPullRequest(cwd: string, input: CreatePullRequestInput, userRequested: UserAction): Promise<GitPullRequestInfo> {
    const title = input.title.trim()
    if (title.length < 1 || title.length > 256) throw new Error('The title must be 1–256 characters.')
    const base = input.base.trim()
    if (!base) throw new Error('Choose a base branch.')
    const head = input.head.trim()
    if (!head) throw new Error('Name the branch the pull request is opened from.')
    // Git refuses branch names that start with a dash; never let one read as a gh flag.
    if (base.startsWith('-') || head.startsWith('-')) throw new Error('Unsupported branch name.')

    const directory = await mkdtemp(join(tmpdir(), 'mousse-pr-'))
    const bodyFile = join(directory, 'body.md')
    let stdout: string
    let stderr: string
    try {
      await writeFile(bodyFile, input.body, 'utf8')
      // `--flag=value` keeps every value, whatever it starts with, from being read as another flag.
      const args = ['pr', 'create', `--title=${title}`, `--body-file=${bodyFile}`, `--base=${base}`, `--head=${head}`]
      if (input.draft) args.push('--draft')
      try {
        ({ stdout, stderr } = await this.runExecutable('gh', args, { cwd, userRequested }))
      } catch (error) {
        if (isMissingExecutable(error)) throw new Error('GitHub CLI (gh) was not found. Install it and try again.')
        const message = processMessage(error)
        if (/already exists/i.test(message)) throw Object.assign(new Error('A pull request for this branch already exists.'), { code: PULL_REQUEST_EXISTS })
        throw new Error(message)
      }
    } finally {
      await removeTempFolder(directory)
    }

    const created = /https?:\/\/\S+\/pull\/(\d+)/.exec(stdout)
    if (!created) throw Object.assign(new Error('GitHub CLI did not report the new pull request'), { stdout, stderr })
    const url = created[0]
    const number = Number(created[1])

    // Whatever was read before the pull request existed no longer describes the branch.
    const identity = await this.repositoryIdentity(cwd).catch(() => null)
    if (identity) {
      for (const cache of [this.lookups, this.lists, this.tabLists]) cache.invalidatePrefix(repositoryPrefix(identity))
    }

    // The pull request exists even when it cannot be read back, so a failed read must not look like a failed create.
    const askedAt = this.clock()
    const readBack = await this.runExecutable('gh', ['pr', 'view', String(number), '--json', PULL_REQUEST_FIELDS], { cwd })
      .then((result) => parsePullRequestJson(result.stdout))
      .catch(() => null)
    if (readBack) return this.heard([readBack], askedAt)[0]
    return {
      number,
      title,
      url,
      state: 'open',
      isDraft: input.draft,
      headRefName: head,
      baseRefName: base,
      ...summarizeCheckRollup([])
    }
  }

  async defaultMergeMethod(cwd: string): Promise<PullRequestMergeMethod | null> {
    try {
      const { stdout } = await this.runExecutable(
        'gh',
        ['repo', 'view', '--json', 'viewerDefaultMergeMethod,mergeCommitAllowed,squashMergeAllowed,rebaseMergeAllowed'],
        { cwd }
      )
      return parseDefaultMergeMethod(stdout)
    } catch {
      return null
    }
  }

  async mergePullRequest(cwd: string, number: number, options: { method: PullRequestMergeMethod; headSha?: string }, userRequested: UserAction): Promise<GitPullRequestInfo> {
    const flag = { merge: '--merge', squash: '--squash', rebase: '--rebase' }[options.method]
    // The branch is kept: a thread's worktree may still be on it.
    const args = ['pr', 'merge', String(this.requireNumber(number)), flag]
    if (options.headSha) {
      if (!/^[0-9a-f]{7,64}$/i.test(options.headSha)) throw new Error('Unsupported commit.')
      args.push(`--match-head-commit=${options.headSha}`)
    }
    return this.changePullRequest(cwd, number, args, userRequested)
  }

  async closePullRequest(cwd: string, number: number, userRequested: UserAction): Promise<GitPullRequestInfo> {
    return this.changePullRequest(cwd, number, ['pr', 'close', String(this.requireNumber(number))], userRequested)
  }

  private requireNumber(number: number): number {
    if (!Number.isSafeInteger(number) || number < 1) throw new Error('Unsupported pull request number.')
    return number
  }

  /** Runs a merge or close and reads the pull request back; every read of the repository is forgotten, whatever the outcome. */
  private async changePullRequest(cwd: string, number: number, args: string[], userRequested: UserAction): Promise<GitPullRequestInfo> {
    const identity = await this.repositoryIdentity(cwd).catch(() => null)
    try {
      await this.runExecutable('gh', args, { cwd, userRequested })
    } catch (error) {
      if (isMissingExecutable(error)) throw new Error('GitHub CLI (gh) was not found. Install it and try again.')
      throw new Error(ghFailureText(error))
    } finally {
      if (identity) this.forgetReads(identity)
    }
    const askedAt = this.clock()
    const { stdout } = await this.runExecutable('gh', ['pr', 'view', String(number), '--json', PULL_REQUEST_FIELDS], { cwd })
    const pullRequest = parsePullRequestJson(stdout)
    if (!pullRequest) throw new Error('GitHub CLI returned an unexpected pull request response.')
    return this.heard([pullRequest], askedAt)[0]
  }

  async listBaseBranches(cwd: string): Promise<PullRequestBaseBranches> {
    const defaultBranch = await this.defaultBranchName(cwd)
    const remote = await this.remoteForRepository(cwd)
    const refs = remote
      ? await this.runExecutable('git', ['for-each-ref', '--format=%(refname:lstrip=3)', `refs/remotes/${remote}`], { cwd })
        .then((result) => result.stdout.split(/\r?\n/).map((line) => line.trim()).filter((name) => name && name !== 'HEAD'))
        .catch(() => [])
      : []
    const branches = defaultBranch ? [defaultBranch, ...refs.filter((name) => name !== defaultBranch)] : refs
    return { defaultBranch, branches }
  }

  async listLineCommentsSince(cwd: string, pullRequest: PullRequestIdentity, cursor: { since: string; page: number }, maxPages = LINE_COMMENT_MAX_PAGES): Promise<LineCommentRead> {
    return this.readLineCommentPages(cwd, pullRequest, `sort=updated&direction=asc&since=${encodeURIComponent(requireTimestamp(cursor.since))}`, cursor.page, maxPages)
  }

  async listLineCommentsCreatedSince(cwd: string, pullRequest: PullRequestIdentity, createdSince: string, page: number, maxPages = LINE_COMMENT_MAX_PAGES): Promise<LineCommentRead> {
    const since = requireTimestamp(createdSince)
    return this.readLineCommentPages(cwd, pullRequest, `sort=created&direction=desc&since=${encodeURIComponent(since)}`, page, maxPages, Date.parse(since))
  }

  /**
   * Reads up to `maxPages` pages of 100 line comments for a query, each projected and capped by gh itself (`LINE_COMMENT_JQ`).
   * With `createdNotBefore` (a read in creation order, newest first) the read also ends at the first comment older than that.
   */
  private async readLineCommentPages(
    cwd: string,
    pullRequest: PullRequestIdentity,
    query: string,
    firstPage: number,
    maxPages: number,
    createdNotBefore?: number
  ): Promise<LineCommentRead> {
    if (!Number.isSafeInteger(pullRequest.number) || pullRequest.number < 1) throw new PullRequestReadError('Unsupported pull request number.', 'error')
    if (!Number.isSafeInteger(firstPage) || firstPage < 1) throw new PullRequestReadError('Unsupported page.', 'error')
    const pages = Math.min(Math.max(Math.trunc(maxPages) || 1, 1), LINE_COMMENT_MAX_PAGES)
    const probe = await this.probeGh()
    if (!probe.ok) throw new PullRequestReadError(probe.message, probe.reason)
    const [owner, repository] = pullRequest.nameWithOwner.split('/')
    const endpoint = `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/pulls/${pullRequest.number}/comments`
    const comments: PullRequestComment[] = []
    let newestUpdatedAt: string | null = null
    let requests = 0
    let page = firstPage
    for (let read = 0; read < pages; read++, page++) {
      let stdout: string
      try {
        ;({ stdout } = await this.runExecutable(
          'gh',
          ['api', '--hostname', pullRequest.host, `${endpoint}?${query}&per_page=${LINE_COMMENT_PAGE_SIZE}&page=${page}`, '--jq', LINE_COMMENT_JQ],
          { cwd, maxOutput: LINE_COMMENT_OUTPUT }
        ))
      } catch (error) {
        throw await this.detailFailure(cwd, pullRequest, pullRequest.number, error)
      }
      const parsed = parseLineCommentPage(stdout)
      if (!parsed) throw new PullRequestReadError('GitHub CLI returned an unexpected comments response.', 'error')
      comments.push(...parsed)
      requests++
      newestUpdatedAt = laterTimestamp(newestUpdatedAt, newestUpdate(stdout))
      const olderSeen = createdNotBefore !== undefined && parsed.some((comment) => {
        const at = Date.parse(comment.createdAt)
        return !Number.isNaN(at) && at < createdNotBefore
      })
      if (parsed.length < LINE_COMMENT_PAGE_SIZE || olderSeen) return { comments, drained: true, nextPage: 1, newestUpdatedAt, pages: requests }
    }
    return { comments, drained: false, nextPage: page, newestUpdatedAt, pages: requests }
  }

  async viewerLogin(cwd: string): Promise<string | null> {
    try {
      const { host } = await this.repositoryIdentity(cwd)
      return await this.viewerLoginForHost(host, cwd)
    } catch {
      return null
    }
  }

  private async viewerLoginForHost(host: string, cwd?: string): Promise<string | null> {
    try {
      return await this.viewers.read(hostWithoutPort(host), async () => {
        const { stdout } = await this.runExecutable('gh', ['api', '--hostname', host, 'user', '--jq', '.login'], cwd ? { cwd } : {})
        const login = stdout.trim()
        if (!login) throw new Error('GitHub CLI did not report the signed-in account.')
        return login
      }, { cacheError: (error) => isLastingFailure(processMessage(error)) })
    } catch {
      return null
    }
  }

  /**
   * The remote that points at the repository: with `repository`, only a remote whose URL is exactly it; without, this
   * folder's own repository, else `origin`, else the only remote.
   */
  async remoteForRepository(cwd: string, repository?: RepositoryIdentity, options: { push?: boolean } = {}): Promise<string | null> {
    try {
      const listing = (await this.runExecutable('git', ['remote', '-v'], { cwd })).stdout
      const remotes = parseRemotes(listing)
      if (repository) return remoteForIdentity(remotes, repository, options.push ? parsePushUrls(listing) : undefined)
      const identity = await this.repositoryIdentity(cwd).catch(() => null)
      return (identity ? remoteForIdentity(remotes, identity) : null)
        ?? remotes.find((remote) => remote.name === 'origin')?.name
        ?? (remotes.length === 1 ? remotes[0].name : null)
    } catch {
      return null
    }
  }

  /** The open pull requests of the folder's repository, most recently updated first; shared by every folder of the repository for 30 seconds. */
  async listPullRequests(cwd: string, options: { limit?: number; force?: boolean } = {}): Promise<PullRequestListItem[]> {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? PULL_REQUEST_LIST_LIMIT) || PULL_REQUEST_LIST_LIMIT, 1), PULL_REQUEST_LIST_LIMIT_MAX)
    const probe = await this.probeGh()
    if (!probe.ok) throw new PullRequestReadError(probe.message, probe.reason)
    let identity: RepositoryIdentity
    try {
      identity = await this.repositoryIdentity(cwd)
    } catch (error) {
      throw await this.listFailure(cwd, null, error)
    }
    return this.lists.read(
      `${repositoryPrefix(identity)}list\u0000${limit}`,
      async () => {
        try {
          const { stdout } = await this.runExecutable('gh', ['pr', 'list', '--state', 'open', '--limit', String(limit), '--json', PULL_REQUEST_LIST_FIELDS], { cwd })
          const items = parsePullRequestListItems(stdout)
          if (!items) throw new PullRequestReadError('GitHub CLI returned an unexpected pull request list.', 'error')
          return items
        } catch (error) {
          throw await this.listFailure(cwd, identity, error)
        }
      },
      { force: options.force, cacheError: (error) => error instanceof PullRequestReadError && (error.kind === 'unauthenticated' || error.kind === 'not-github' || error.kind === 'rate-limited') }
    )
  }

  async readRepositoryList(cwd: string, request: RepositoryListRequest, options: { force?: boolean } = {}): Promise<RepositoryListRead> {
    const probe = await this.probeGh()
    if (!probe.ok) throw new PullRequestReadError(probe.message, probe.reason)
    let identity: RepositoryIdentity
    try {
      identity = await this.repositoryIdentity(cwd)
    } catch (error) {
      throw await this.listFailure(cwd, null, error)
    }
    return this.tabLists.read(
      `${repositoryPrefix(identity)}${JSON.stringify(request)}`,
      () => readGitHubList(this.runExecutable, identity, request, this.clock()).catch(async (error: unknown) => {
        rethrowGitPolicyError(error)
        throw await this.listFailure(cwd, identity, error)
      }),
      { force: options.force, cacheError: isLastingReadError }
    )
  }

  /** A failed list read with the host's own message; the shared reasons are named as for a detail read. */
  private async listFailure(cwd: string, identity: RepositoryIdentity | null, error: unknown): Promise<PullRequestReadError> {
    if (error instanceof PullRequestReadError) return error
    const failure = await this.detailFailure(cwd, identity, 0, error)
    if (failure.kind !== 'not-found') return failure
    return new PullRequestReadError(`${identity ? identity.nameWithOwner : cwd} has no pull requests that can be listed: ${processMessage(error)}`, 'not-found')
  }

  async fetchPullRequestHead(cwd: string, pullRequest: PullRequestIdentity): Promise<string> {
    if (!Number.isSafeInteger(pullRequest.number) || pullRequest.number < 1) throw new Error('Unsupported pull request number.')
    const repository = `${pullRequest.host}/${pullRequest.nameWithOwner}`
    const remote = await this.remoteForRepository(cwd, pullRequest)
    if (!remote) {
      throw new Error(`No remote of this checkout points at ${repository}, the pull request's repository. (A remote that reaches it through an SSH host alias is not recognised; add one with its ordinary URL.)`)
    }
    // Git forbids a leading dash in a remote name; one in the configuration must not read as an option.
    if (remote.startsWith('-') || !/^[\w./-]+$/.test(remote)) throw new Error(`The remote "${remote}" has a name that cannot be used here.`)
    const source = `refs/pull/${pullRequest.number}/head`
    const destination = `refs/mousse/pull/${pullRequest.number}/head`
    try {
      // The head is read through the base repository, into a ref of Mousse's own: no remote is added, no branch or
      // tracking ref is touched (an empty refmap keeps a configured `refs/pull/*` mapping from moving one) and the
      // working tree stays as it is (FETCH_HEAD too). Objects are checked on the way in, submodules are
      // not followed, a credential prompt cannot wait for a person, and a large pull request gets five minutes.
      await this.runExecutable(
        'git',
        ['-c', 'transfer.fsckObjects=true', 'fetch', '--no-tags', '--no-prune', '--no-prune-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', '--', remote, `+${source}:${destination}`],
        { cwd, env: { GIT_TERMINAL_PROMPT: '0' }, timeoutMs: FETCH_TIMEOUT_MS }
      )
    } catch (error) {
      throw new Error(`Could not fetch ${source} from ${remote} (${repository}): ${fetchFailureText(error)}`)
    }
    const { stdout } = await this.runExecutable('git', ['rev-parse', '--verify', '--quiet', `${destination}^{commit}`], { cwd })
    const sha = stdout.trim()
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw new Error(`Fetching ${source} from ${remote} did not produce a commit.`)
    return sha
  }

  async releasePullRequestHead(cwd: string, pullRequest: PullRequestIdentity, sha: string): Promise<void> {
    if (!Number.isSafeInteger(pullRequest.number) || pullRequest.number < 1 || !/^[0-9a-f]{40,64}$/.test(sha)) return
    // Only when the ref still holds this commit: a start that fetched a newer head meanwhile keeps its own.
    await this.runExecutable('git', ['update-ref', '--no-deref', '-d', `refs/mousse/pull/${pullRequest.number}/head`, sha], { cwd }).catch(() => undefined)
  }

  /**
   * Only checks that gh is installed. Sign-in is judged from the lookup itself, because
   * `gh auth status` also fails when an unrelated host's token is stale.
   */
  private async probeGh(): Promise<GhProbe> {
    if (this.probe && this.clock() - this.probe.at < AVAILABILITY_TTL_MS) return this.probe.result
    let result: GhProbe
    try {
      await this.runExecutable('gh', ['--version'])
      result = { ok: true }
    } catch (error) {
      result = isMissingExecutable(error)
        ? { ok: false, reason: 'gh-missing', message: 'GitHub CLI (gh) was not found. Install it to see pull requests.' }
        : { ok: false, reason: 'error', message: `Could not run GitHub CLI: ${processMessage(error)}` }
    }
    this.probe = { at: this.clock(), result }
    return result
  }

  cachedDefaultBranch(cwd: string): string | undefined {
    return this.defaultBranches.get(cwd)
  }

  /** Null when the repository's default branch could not be read. */
  private async defaultBranchName(cwd: string): Promise<string | null> {
    let name = this.defaultBranches.get(cwd)
    if (!name) {
      try {
        const { stdout } = await this.runExecutable(
          'gh',
          ['repo', 'view', '--json', 'defaultBranchRef', '-q', '.defaultBranchRef.name'],
          { cwd }
        )
        name = stdout.trim()
      } catch {
        return null
      }
      if (!name) return null
      remember(this.defaultBranches, cwd, name)
    }
    return name
  }

  private async isDefaultBranch(cwd: string, branch: string): Promise<boolean | null> {
    const name = await this.defaultBranchName(cwd)
    return name === null ? null : name === branch
  }
}
