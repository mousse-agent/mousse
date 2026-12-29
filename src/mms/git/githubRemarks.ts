import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PullRequestChange, PullRequestChanged } from '../../shared/pullRequestChanges'
import {
  REACTIONS, REMARK_CODE_LINE_CHARS, type PageActivity, type PageEvent, type Reaction, type ReactionCount, type RemarkChange, type RemarkCode, type RemarkSend, type RemarkThread, type ReviewVerdict
} from '../../shared/pullRequestRemarks'
import type { PullRequestComment, PullRequestIdentity } from '../../shared/pullRequests'
import { ghFailureText, removeTempFolder, type ExecutableRunner } from './ghRunner'
import { rethrowGitPolicyError, type UserAction } from './gitPolicy'

/**
 * Comments and reviews on GitHub: what a page shows around them, read in one GraphQL request, and what a person writes.
 * New words go through the REST API, whose address names the repository; a change of what is there goes by the remark's
 * own id, once GitHub said that it belongs to the page. Words travel in a file, never on a command line.
 */

type Fields = Record<string, unknown>

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const list = (value: unknown): Fields[] => (Array.isArray(value) ? value : []).filter((entry): entry is Fields => Boolean(entry) && typeof entry === 'object')
const object = (value: unknown): Fields => (value && typeof value === 'object' ? value as Fields : {})
/** An id of the REST API, a number there and in GraphQL a text of digits. */
const idText = (value: unknown): string => (typeof value === 'number' || typeof value === 'string' ? String(value) : '')

// ---------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------

const PERSON = 'login avatarUrl(size:48)'
const REMARK_FIELDS = `id author{__typename ${PERSON}} reactionGroups{content viewerHasReacted reactors{totalCount}}`
const EVENT_ACTOR = 'id createdAt actor{__typename login}'
const SHARED_EVENTS = [
  `...on LabeledEvent{${EVENT_ACTOR} label{name color}}`,
  `...on UnlabeledEvent{${EVENT_ACTOR} label{name color}}`,
  `...on ClosedEvent{${EVENT_ACTOR} stateReason}`,
  `...on ReopenedEvent{${EVENT_ACTOR}}`
]
const PULL_EVENTS = [
  '...on PullRequestCommit{commit{oid messageHeadline committedDate author{name user{login}}}}',
  `...on HeadRefForcePushedEvent{${EVENT_ACTOR} afterCommit{oid}}`,
  `...on MergedEvent{${EVENT_ACTOR}}`,
  `...on ReadyForReviewEvent{${EVENT_ACTOR}}`,
  `...on ConvertToDraftEvent{${EVENT_ACTOR}}`
]

function activityQuery(kind: 'pull' | 'issue'): string {
  const types = ['LABELED_EVENT', 'UNLABELED_EVENT', 'CLOSED_EVENT', 'REOPENED_EVENT', ...(kind === 'pull' ? ['PULL_REQUEST_COMMIT', 'HEAD_REF_FORCE_PUSHED_EVENT', 'MERGED_EVENT', 'READY_FOR_REVIEW_EVENT', 'CONVERT_TO_DRAFT_EVENT'] : [])]
  const events = [...SHARED_EVENTS, ...(kind === 'pull' ? PULL_EVENTS : [])].join(' ')
  const reviews = kind === 'pull'
    ? ` reviews(last:100){nodes{${REMARK_FIELDS}}} reviewThreads(last:100){nodes{id isResolved isOutdated viewerCanResolve viewerCanUnresolve viewerCanReply resolvedBy{login} comments(first:50){nodes{fullDatabaseId pullRequestReview{id} ${REMARK_FIELDS}}}}}`
    : ''
  const runs = kind === 'pull' ? ' commits(last:1){nodes{commit{checkSuites(first:50){nodes{conclusion workflowRun{databaseId workflow{name}}}}}}}' : ''
  const behind = kind === 'pull' ? ' baseRef{compare(headRef:$head){behindBy}}' : ''
  const people = ` author{${PERSON}} assignees(first:20){nodes{${PERSON}}}${kind === 'pull' ? ` reviewRequests(first:20){nodes{requestedReviewer{...on User{${PERSON}} ...on Bot{${PERSON}}}}}` : ''}`
  return `query($owner:String!,$name:String!,$number:Int!${behind && ',$head:String!'}){viewer{${PERSON}} repository(owner:$owner,name:$name){viewerPermission page:${kind === 'pull' ? 'pullRequest' : 'issue'}(number:$number){timelineItems(last:100,itemTypes:[${types.join(',')}]){pageInfo{hasPreviousPage} nodes{__typename ${events}}} comments(last:100){nodes{${REMARK_FIELDS}}}${reviews}${runs}${behind}${people}}}}`
}

/** Leaves out the reactions nobody gave, which are most of the answer. */
export const PAGE_ACTIVITY_JQ = [
  'def reactions: [.reactionGroups[]? | select(.reactors.totalCount > 0) | {content, count: .reactors.totalCount, mine: .viewerHasReacted}]',
  'def remark($id): {id: $id, reactions: reactions}',
  '.data.viewer as $viewer | .data.repository.viewerPermission as $permission | .data.repository.page | {viewer: $viewer.login, permission: $permission, behind: .baseRef.compare.behindBy'
    + ', runs: [.commits.nodes[]?.commit.checkSuites.nodes[]? | select(.conclusion == "ACTION_REQUIRED" and .workflowRun != null) | {id: .workflowRun.databaseId, name: .workflowRun.workflow.name}]'
    + ', photos: ([$viewer, (.. | objects)] | map(select(.avatarUrl? != null) | {(.login): .avatarUrl}) | add)'
    + ', bots: ([.. | objects | select(.__typename? == "Bot") | .login] | unique), events: .timelineItems.nodes, truncated: .timelineItems.pageInfo.hasPreviousPage'
    + ', remarks: [(.comments.nodes[], .reviews.nodes[]?) | remark(.id) | select(.reactions != [])]'
    + ', threads: [.reviewThreads.nodes[]? | {id, isResolved, isOutdated, viewerCanResolve, viewerCanUnresolve, viewerCanReply, resolvedBy: .resolvedBy.login, reviewId: .comments.nodes[0].pullRequestReview.id, comments: [.comments.nodes[] | remark(.fullDatabaseId)]}]}'
].join('; ')

function reactionCounts(value: unknown): ReactionCount[] {
  return list(value).flatMap(({ content, count, mine }) =>
    REACTIONS.includes(content as Reaction) && typeof count === 'number' && count > 0 ? [{ content: content as Reaction, count, mine: mine === true }] : [])
}

const STATE_EVENTS: Record<string, Extract<PageEvent, { type: 'state' }>['to']> = {
  MergedEvent: 'merged', ClosedEvent: 'closed', ReopenedEvent: 'reopened', ReadyForReviewEvent: 'ready', ConvertToDraftEvent: 'draft'
}

function pageEvent(node: Fields): PageEvent | null {
  const type = text(node.__typename)
  if (type === 'PullRequestCommit') {
    const commit = object(node.commit)
    const author = object(commit.author)
    const sha = text(commit.oid)
    return sha ? { id: sha, at: text(commit.committedDate), actor: text(object(author.user).login) || text(author.name), type: 'commit', sha, title: text(commit.messageHeadline) } : null
  }
  const event = { id: text(node.id), at: text(node.createdAt), actor: text(object(node.actor).login) }
  if (!event.id) return null
  if (type === 'HeadRefForcePushedEvent') return { ...event, type: 'force-push', sha: text(object(node.afterCommit).oid) }
  if (type === 'LabeledEvent' || type === 'UnlabeledEvent') {
    const label = object(node.label)
    const color = text(label.color)
    return text(label.name) ? { ...event, type: 'label', added: type === 'LabeledEvent', name: text(label.name), color: /^[0-9a-f]{6}$/i.test(color) ? color : '' } : null
  }
  const to = STATE_EVENTS[type]
  if (!to) return null
  const reason = text(node.stateReason).toLowerCase()
  return { ...event, type: 'state', to, ...(to === 'closed' && (reason === 'not_planned' || reason === 'duplicate') ? { reason } : {}) }
}

const photosOf = (value: Fields): Record<string, string> => Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))

/** Parses what `PAGE_ACTIVITY_JQ` printed; undefined when it is not that. */
export function parsePageActivity(stdout: string): PageActivity | undefined {
  let value: Fields
  try {
    value = object(JSON.parse(stdout))
  } catch {
    return undefined
  }
  const viewer = text(value.viewer)
  if (!viewer) return undefined
  const reactions: Record<string, ReactionCount[]> = {}
  const addReactions = (remark: Fields) => {
    const counts = reactionCounts(remark.reactions)
    if (counts.length > 0) reactions[idText(remark.id)] = counts
  }
  list(value.remarks).forEach(addReactions)
  const threads: Record<string, RemarkThread> = {}
  for (const thread of list(value.threads)) {
    const comments = list(thread.comments)
    comments.forEach(addReactions)
    const first = idText(comments[0]?.id)
    if (!first || !text(thread.id)) continue
    const resolved = thread.isResolved === true
    threads[first] = {
      id: text(thread.id),
      reviewId: text(thread.reviewId) || null,
      resolved,
      resolvedBy: text(thread.resolvedBy) || null,
      outdated: thread.isOutdated === true,
      canResolve: (resolved ? thread.viewerCanUnresolve : thread.viewerCanResolve) === true,
      canReply: thread.viewerCanReply === true
    }
  }
  const events = list(value.events).flatMap((node) => pageEvent(node) ?? [])
  const merged = events.find((event) => event.type === 'state' && event.to === 'merged')
  return {
    viewer,
    canWrite: ['WRITE', 'MAINTAIN', 'ADMIN'].includes(text(value.permission)),
    behind: typeof value.behind === 'number' ? value.behind : null,
    waitingRuns: list(value.runs).flatMap((run) => (idText(run.id) ? [{ id: idText(run.id), name: text(run.name) }] : [])),
    photos: photosOf(object(value.photos)),
    bots: (Array.isArray(value.bots) ? value.bots : []).map(text).filter(Boolean),
    // GitHub closes what it merges; one line says it.
    events: events.filter((event) => !(merged && event.type === 'state' && event.to === 'closed' && Math.abs(Date.parse(event.at) - Date.parse(merged.at)) <= 5_000)),
    eventsTruncated: value.truncated === true,
    threads,
    reactions
  }
}

/** Longest the page waits for what is around its remarks; without it the page shows as it did before there was any. */
const ACTIVITY_TIMEOUT_MS = 10_000

/** Never fails for a reason of GitHub's: the page must open without it. */
export async function readPageActivity(run: ExecutableRunner, page: PullRequestIdentity, kind: 'pull' | 'issue', cwd?: string): Promise<PageActivity | undefined> {
  const [owner, name] = page.nameWithOwner.split('/')
  try {
    const { stdout } = await run('gh', [
      'api', 'graphql', '--hostname', page.host, '-f', `query=${activityQuery(kind)}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${page.number}`,
      // Its own ref on the host, also for a branch of a fork.
      ...(kind === 'pull' ? ['-f', `head=refs/pull/${page.number}/head`] : []), '--jq', PAGE_ACTIVITY_JQ
    ], { ...(cwd ? { cwd } : {}), timeoutMs: ACTIVITY_TIMEOUT_MS })
    return parsePageActivity(stdout)
  } catch (error) {
    rethrowGitPolicyError(error)
    return undefined
  }
}

/** The lines of the diff kept over a line comment: all it is about and some before, at most this many. */
const CODE_LINES = 12
const CODE_LINES_MAX = 40

/**
 * The jq of the end of a comment's diff: its header, how many old and new lines come before what is kept, and the kept
 * ones. Only the first comment of a thread has it.
 */
export const REMARK_CODE_JQ = [
  'if .in_reply_to_id != null or (.diff_hunk // "") == "" then null else (.diff_hunk | split("\\n")) as $all | $all[1:] as $lines',
  '| ((.original_line // 0) - (.original_start_line // .original_line // 0) + 4) as $about',
  `| ([([$about, ${CODE_LINES}] | max), ${CODE_LINES_MAX}] | min) as $keep`,
  '| ([($lines | length) - $keep, 0] | max) as $skip',
  '| {head: $all[0][:200], old: ([$lines[:$skip][] | select((startswith("+") or startswith("\\\\")) | not)] | length), new: ([$lines[:$skip][] | select((startswith("-") or startswith("\\\\")) | not)] | length)',
  `, lines: [$lines[$skip:][] | .[:${REMARK_CODE_LINE_CHARS}]]} end`
].join(' ')

/** What `REMARK_CODE_JQ` gave as the lines and the numbers they start at. */
export function remarkCode(value: unknown): RemarkCode | undefined {
  const diff = object(value)
  const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text(diff.head))
  const lines = (Array.isArray(diff.lines) ? diff.lines : []).filter((line): line is string => typeof line === 'string')
  if (!head || lines.length === 0) return undefined
  return { lines, oldStart: Number(head[1]) + (Number(diff.old) || 0), newStart: Number(head[2]) + (Number(diff.new) || 0) }
}

// ---------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------

/** A refusal of GitHub's that says something else than "you may not" or "something failed". */
export class RemarkRefusal extends Error {
  constructor(message: string, readonly kind: 'text-changed' | 'unanswered') {
    super(message)
    this.name = 'RemarkRefusal'
  }
}

const REVIEW_EVENTS: Record<ReviewVerdict, string> = { comment: 'COMMENT', approve: 'APPROVE', request_changes: 'REQUEST_CHANGES' }
const REVIEW_STATES: Record<ReviewVerdict, string> = { comment: 'COMMENTED', approve: 'APPROVED', request_changes: 'CHANGES_REQUESTED' }

const COMMENT_JQ = '{id: .node_id, author: .user.login, authorAssociation: .author_association, body, createdAt: .created_at, url: .html_url}'

/** Clocks differ; words sent this long before the first try still count as it. */
const CLOCK_SLACK_MS = 5 * 60_000

const sameWords = (a: string, b: unknown): boolean => a.replace(/\r\n?/g, '\n').trim() === text(b).replace(/\r\n?/g, '\n').trim()

/** Words that must not land twice. */
type Sent = Extract<RemarkChange, { send: RemarkSend }>

export interface RemarkWriter {
  run: ExecutableRunner
  page: PullRequestIdentity
  userRequested: UserAction
  /** The login GitHub answers to; null when it can't be read. */
  viewer: () => Promise<string | null>
  /** Reads a comment on the diff as the page does, from the REST API's answer and with its projection. */
  lineComment: { jq: string; maxOutput: number; parse: (stdout: string) => PullRequestComment[] | null }
}

/** The most the host gives in one read, and how many of those an earlier try is looked for in. */
const PAGE = 100
const MAX_PAGES = 20
const TOO_MANY = 'So much was written there since that Mousse can’t tell whether it arrived. Look on GitHub before you send it again.'

export async function applyRemarkChange(writer: RemarkWriter, change: RemarkChange): Promise<PullRequestChanged> {
  const { run, page, userRequested } = writer
  const repository = `repos/${page.nameWithOwner.split('/').map(encodeURIComponent).join('/')}`
  const [owner, name] = page.nameWithOwner.split('/')

  const post = async (endpoint: string, body: unknown, jq: string): Promise<string> => {
    const directory = await mkdtemp(join(tmpdir(), 'mousse-pr-'))
    try {
      const input = join(directory, 'remark.json')
      await writeFile(input, JSON.stringify(body), { encoding: 'utf8', mode: 0o600 })
      return (await run('gh', ['api', '--hostname', page.host, '--method', 'POST', endpoint, '--input', input, '--jq', jq], { userRequested })).stdout
    } finally {
      await removeTempFolder(directory)
    }
  }
  const mutate = (mutation: string, input: Record<string, unknown>) =>
    post('graphql', { query: `mutation($input:${mutation[0].toUpperCase()}${mutation.slice(1)}Input!){${mutation}(input:$input){clientMutationId}}`, variables: { input } }, '.data')
  const ask = async (query: string, variables: readonly string[], jq: string): Promise<unknown> =>
    JSON.parse((await run('gh', ['api', 'graphql', '--hostname', page.host, '-f', `query=${query}`, ...variables, '--jq', jq])).stdout || 'null')

  /** The remark or thread as it is now, only when it belongs to this page: an id alone could name one anywhere on GitHub. */
  const current = async (id: string): Promise<Fields> => {
    const on = 'pullRequest{number repository{nameWithOwner}}'
    const node = object(await ask(
      `query($id:ID!){node(id:$id){__typename ...on IssueComment{body issue{number repository{nameWithOwner}}} ...on PullRequestReviewComment{body ${on}} ...on PullRequestReview{body ${on}} ...on PullRequestReviewThread{${on}}}}`,
      ['-f', `id=${id}`], '.data.node'
    ))
    const holder = object(node.issue ?? node.pullRequest)
    if (holder.number !== page.number || text(object(holder.repository).nameWithOwner).toLowerCase() !== page.nameWithOwner.toLowerCase()) throw new Error('That isn’t on this page any more. Refresh it.')
    return node
  }

  const since = (tried: string) => new Date(Date.parse(tried) - CLOCK_SLACK_MS).toISOString()

  /**
   * What is left to send of an earlier try whose answer never came: null when GitHub has none of it. A review can have
   * changed since that try, so each of its line comments is looked for.
   */
  const arrived = async (sent: Sent, tried: string): Promise<{ answer: PullRequestChanged; rest?: Sent } | null> => {
    const from = since(tried)
    const viewer = (await writer.viewer())?.toLowerCase()
    if (!viewer) throw new Error('GitHub did not say which account is signed in.')
    if (sent.type === 'review') {
      const all = list(await ask(
        'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviews(last:100){nodes{author{login} body state submittedAt comments(first:100){nodes{path body originalLine originalCommit{oid}}}}}}}}',
        ['-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${page.number}`], '.data.repository.pullRequest.reviews.nodes'
      ))
      const isSince = (review: Fields) => text(review.submittedAt) >= from.replace(/\.\d+Z$/, 'Z')
      // One that is not submitted yet has no time, so it does not show that the list goes back far enough.
      if (all.length >= PAGE && !all.some((review) => text(review.submittedAt) && !isSince(review))) throw new Error(TOO_MANY)
      const reviews = all.filter((review) => text(object(review.author).login).toLowerCase() === viewer && isSince(review))
      const held = reviews.flatMap((review) => list(object(review.comments).nodes))
      // Lines have other numbers in another commit; in the same one, the same words on another line are another comment.
      const comments = sent.comments.filter((comment) => !held.some((other) => other.path === comment.path && sameWords(comment.body, other.body)
        && (other.originalLine === comment.line || object(other.originalCommit).oid !== sent.head)))
      // A reply also makes a review without words: one that only comments says nothing by being there.
      const speaks = sent.verdict !== 'comment' || sent.body.trim() !== ''
      const spoke = speaks && reviews.some((review) => review.state === REVIEW_STATES[sent.verdict] && sameWords(sent.body, review.body))
      if (!spoke && comments.length === sent.comments.length) return null
      if (comments.length === 0 && (spoke || !speaks)) return { answer: {} }
      return { answer: {}, rest: { ...sent, comments, ...(spoke ? { verdict: 'comment', body: '' } : {}) } }
    }
    const address = sent.type === 'comment'
      ? `${repository}/issues/${page.number}/comments?since=${encodeURIComponent(from)}&per_page=${PAGE}`
      : `${repository}/pulls/${page.number}/comments?since=${encodeURIComponent(from)}&sort=created&direction=desc&per_page=${PAGE}`
    for (let at = 1; at <= MAX_PAGES; at++) {
      const { stdout } = await run('gh', ['api', '--hostname', page.host, `${address}&page=${at}`, '--jq', sent.type === 'comment' ? `[.[] | ${COMMENT_JQ}]` : writer.lineComment.jq], { maxOutput: writer.lineComment.maxOutput })
      const comments = sent.type === 'comment' ? list(JSON.parse(stdout)).map(conversationComment) : writer.lineComment.parse(stdout) ?? []
      const comment = comments.find((other) => other.author.toLowerCase() === viewer && other.createdAt >= from.replace(/\.\d+Z$/, 'Z') && (sent.type === 'comment' || other.inReplyTo === sent.to)
        && (sameWords(sent.body, other.body) || (other.bodyTruncated && sent.body.trimStart().startsWith(other.body.trimStart()))))
      if (comment) return { answer: { added: comment } }
      if (list(JSON.parse(stdout)).length < PAGE) return null
    }
    throw new Error(TOO_MANY)
  }

  const deliver = async (sent: Sent): Promise<PullRequestChanged> => {
    if (sent.type === 'comment') return { added: conversationComment(object(JSON.parse(await post(`${repository}/issues/${page.number}/comments`, { body: sent.body }, COMMENT_JQ)))) }
    if (sent.type === 'reply') {
      const comment = writer.lineComment.parse(await post(`${repository}/pulls/${page.number}/comments/${sent.to}/replies`, { body: sent.body }, `[.] | ${writer.lineComment.jq}`))?.[0]
      return comment ? { added: comment } : {}
    }
    await post(`${repository}/pulls/${page.number}/reviews`, {
      commit_id: sent.head,
      event: REVIEW_EVENTS[sent.verdict],
      ...(sent.body.trim() ? { body: sent.body } : {}),
      comments: sent.comments.map(({ path, line, startLine, side, body }) => ({ path, line, side, body, ...(startLine ? { start_line: startLine, start_side: side } : {}) }))
    }, '.id')
    return {}
  }

  const sendOnce = async (asked: Sent): Promise<PullRequestChanged> => {
    let sent = asked
    if (sent.send.tried) {
      const before = await arrived(sent, sent.send.tried)
      if (before && !before.rest) return before.answer
      sent = before?.rest ?? sent
    }
    const started = new Date().toISOString()
    try {
      return await deliver(sent)
    } catch (error) {
      rethrowGitPolicyError(error)
      // GitHub answered with a refusal, or gh never ran: nothing was written.
      if (/\(HTTP 4\d\d\)/.test(ghFailureText(error)) || (error as { code?: unknown }).code === 'ENOENT') throw error
      const after = await arrived(sent, started).catch(() => null)
      if (after && !after.rest) return after.answer
      throw new RemarkRefusal(`GitHub didn’t answer (${ghFailureText(error).slice(0, 200)}). Send it again: Mousse looks first whether it arrived, so it is never posted twice.`, 'unanswered')
    }
  }

  switch (change.type) {
    case 'comment':
    case 'reply':
    case 'review':
      return sendOnce(change)
    case 'edit': {
      const now = await current(change.remark)
      if (sameWords(change.to, now.body)) return {}
      if (!sameWords(change.from, now.body)) throw new RemarkRefusal('This changed on GitHub since you started to edit it, so it was not saved. Copy your text, refresh and edit it again.', 'text-changed')
      const kind = text(now.__typename)
      if (kind === 'IssueComment') await mutate('updateIssueComment', { id: change.remark, body: change.to })
      else if (kind === 'PullRequestReviewComment') await mutate('updatePullRequestReviewComment', { pullRequestReviewCommentId: change.remark, body: change.to })
      else if (kind === 'PullRequestReview') await mutate('updatePullRequestReview', { pullRequestReviewId: change.remark, body: change.to })
      else throw new Error('That can’t be edited.')
      return {}
    }
    case 'delete': {
      const now = await current(change.remark).catch((error: unknown) => {
        // Gone already, which is what was asked.
        if (/could not resolve to a node/i.test(ghFailureText(error))) return null
        throw error
      })
      if (!now) return {}
      const kind = text(now.__typename)
      if (kind !== 'IssueComment' && kind !== 'PullRequestReviewComment') throw new Error('That can’t be deleted.')
      await mutate(kind === 'IssueComment' ? 'deleteIssueComment' : 'deletePullRequestReviewComment', { id: change.remark })
      return {}
    }
    case 'react':
      await current(change.remark)
      await mutate(change.on ? 'addReaction' : 'removeReaction', { subjectId: change.remark, content: change.content })
      return {}
    case 'resolve':
      await current(change.thread)
      await mutate(change.resolved ? 'resolveReviewThread' : 'unresolveReviewThread', { threadId: change.thread })
      return {}
  }
}

function conversationComment(value: Fields): PullRequestComment {
  return {
    id: text(value.id) || randomUUID(),
    author: text(value.author),
    authorAssociation: text(value.authorAssociation) || 'NONE',
    body: text(value.body),
    bodyTruncated: false,
    createdAt: text(value.createdAt),
    edited: false,
    url: text(value.url),
    path: null,
    line: null,
    startLine: null,
    side: null,
    inReplyTo: null
  }
}

/** Sends by their key, so a call that comes again (the window lost its connection meanwhile) gets the first one's answer. */
export class RemarkSends {
  private readonly sends = new Map<string, Promise<PullRequestChanged>>()

  constructor(private readonly keepMs = 10 * 60_000) {}

  once(change: PullRequestChange, send: () => Promise<PullRequestChanged>): Promise<PullRequestChanged> {
    if (!('send' in change)) return send()
    const { key } = change.send
    const earlier = this.sends.get(key)
    if (earlier) return earlier
    const sent = send()
    this.sends.set(key, sent)
    const forget = () => { if (this.sends.get(key) === sent) this.sends.delete(key) }
    sent.then(() => setTimeout(forget, this.keepMs).unref(), forget)
    return sent
  }
}
