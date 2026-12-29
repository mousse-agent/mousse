import type { IssueDetail } from '../../shared/issues'
import { REMARK_CODE_LINE_CHARS, type PageActivity, type PageEvent, type RemarkCode, type RemarkThread } from '../../shared/pullRequestRemarks'
import type { PullRequestComment, PullRequestDetail, PullRequestReview } from '../../shared/pullRequests'
import { commentText, groupPullRequestComments, type PullRequestFileGroup, type PullRequestLineThread } from './pullRequestPanelLogic'

/**
 * What happened on a pull request or issue, as one list in the order it happened: comments, reviews with their threads
 * under them, pushes, and changes of labels and state. No React or store imports, so tests can load it.
 */

export type HostDetail = PullRequestDetail | IssueDetail

/** What the list shows. Bots start hidden. */
export interface ActivityFilter {
  remarks: boolean
  commits: boolean
  resolved: boolean
  bots: boolean
}

export const DEFAULT_FILTER: ActivityFilter = { remarks: true, commits: true, resolved: true, bots: false }

export interface ActivityThread extends PullRequestLineThread {
  /** What the host says of it; null when that could not be read, and then nothing can be done with it but reply. */
  host: RemarkThread | null
}

type CommitEvent = Extract<PageEvent, { type: 'commit' }>
type LabelEvent = Extract<PageEvent, { type: 'label' }>
type OtherEvent = Exclude<PageEvent, CommitEvent | LabelEvent>

export type ActivityEntry = { key: string; at: string } & (
  | { type: 'comment'; comment: PullRequestComment }
  | { type: 'review'; review: PullRequestReview; threads: ActivityThread[] }
  | { type: 'thread'; thread: ActivityThread }
  | { type: 'event'; event: PageEvent }
)

export type ActivityRow =
  | Exclude<ActivityEntry, { type: 'event' }>
  /** A run of comments of a conversation that went on since. */
  | { type: 'comments'; key: string; at: string; comments: PullRequestComment[]; people: number }
  | { type: 'commits'; key: string; at: string; commits: CommitEvent[]; actors: string[] }
  | { type: 'labels'; key: string; at: string; actor: string; events: LabelEvent[] }
  | { type: 'event'; key: string; at: string; event: OtherEvent }

const time = (at: string): number => {
  const parsed = Date.parse(at)
  return Number.isNaN(parsed) ? Infinity : parsed
}

const lower = (names: readonly string[]): Set<string> => new Set(names.map((name) => name.toLowerCase()))

/** The host's REST API adds `[bot]` to the login of an app, and its other one doesn't. */
export const shownName = (login: string): string => login.replace(/\[bot\]$/, '')

export function botTest(activity: Pick<PageActivity, 'bots'> | undefined): (login: string) => boolean {
  const bots = lower(activity?.bots ?? [])
  return (login) => login.endsWith('[bot]') || bots.has(login.toLowerCase())
}

/** Whether a review says something itself, besides the comments it carries on lines. */
export function reviewSpeaks(review: PullRequestReview): boolean {
  return review.state !== 'commented' || commentText(review.body) !== ''
}

export interface ActivityFile extends PullRequestFileGroup {
  threads: ActivityThread[]
}

/** The threads on lines of the diff by their file, with what the host says of each. */
export function pageThreads(page: Pick<HostDetail, 'comments' | 'activity'>): ActivityFile[] {
  return groupPullRequestComments(page).files.map((file) => ({
    ...file,
    threads: file.threads.map((thread): ActivityThread => {
      const host = page.activity?.threads[thread.key] ?? null
      return { ...thread, host, outdated: host ? host.outdated : thread.outdated }
    })
  }))
}

/** Whether a remark is one of a thread's. */
export const threadHolds = (thread: PullRequestLineThread, id: string): boolean => thread.root.id === id || thread.replies.some((reply) => reply.id === id)

export function activityEntries(page: Pick<HostDetail, 'comments' | 'activity'> & { reviews?: PullRequestReview[] }): ActivityEntry[] {
  const byReview = new Map<string, ActivityThread[]>()
  const reviews = page.reviews ?? []
  // One without words is only what line comments, or a reply, came in: those say who and when themselves.
  const speaking = reviews.filter(reviewSpeaks)
  const known = new Set(speaking.map(({ id }) => id))
  const entries: ActivityEntry[] = groupPullRequestComments(page).conversation.map((comment) => ({ key: comment.id, at: comment.createdAt, type: 'comment', comment }))
  for (const thread of pageThreads(page).flatMap(({ threads }) => threads)) {
    const reviewId = thread.host?.reviewId
    if (reviewId && known.has(reviewId)) byReview.set(reviewId, [...(byReview.get(reviewId) ?? []), thread])
    else entries.push({ key: thread.key, at: thread.root.createdAt, type: 'thread', thread })
  }
  for (const review of speaking) entries.push({ key: review.id, at: review.submittedAt ?? '', type: 'review', review, threads: byReview.get(review.id) ?? [] })
  for (const event of page.activity?.events ?? []) entries.push({ key: event.id, at: event.at, type: 'event', event })
  return entries.map((entry, index) => ({ entry, index, at: time(entry.at) })).sort((a, b) => (a.at === b.at ? a.index - b.index : a.at < b.at ? -1 : 1)).map(({ entry }) => entry)
}

/** How many things an entry is: a review counts with each of its threads. */
const weight = (entry: ActivityEntry): number => (entry.type === 'review' ? 1 + entry.threads.length : 1)

export interface FilteredActivity {
  entries: ActivityEntry[]
  /** What `entries` holds, each thread counted. */
  count: number
  /** Left out by the filter. */
  hidden: number
  /** From bots only, hidden or not. */
  bots: number
  resolved: number
}

const threadAuthors = (thread: ActivityThread): string[] => [thread.root.author, ...thread.replies.map(({ author }) => author)]

/** The remarks a row holds, for finding one of them. */
export function holdsRemark(entry: ActivityEntry | ActivityRow, id: string | null): boolean {
  if (id === null) return false
  const inThread = (thread: ActivityThread) => threadHolds(thread, id)
  switch (entry.type) {
    case 'comment': return entry.comment.id === id
    case 'comments': return entry.comments.some((comment) => comment.id === id)
    case 'thread': return inThread(entry.thread)
    case 'review': return entry.review.id === id || entry.threads.some(inThread)
    default: return false
  }
}

/**
 * What the filter leaves. A bot's thread that a person answered in stays. `keep` is a remark a link leads to: it shows
 * whatever the filter says.
 */
export function filterActivity(entries: readonly ActivityEntry[], filter: ActivityFilter, isBot: (login: string) => boolean, keep: string | null = null): FilteredActivity {
  const result: FilteredActivity = { entries: [], count: 0, hidden: 0, bots: 0, resolved: 0 }
  const push = (entry: ActivityEntry) => {
    result.entries.push(entry)
    result.count += weight(entry)
  }
  const shows = (thread: ActivityThread): boolean => {
    const bot = threadAuthors(thread).every(isBot)
    const resolved = thread.host?.resolved === true
    if (bot) result.bots += 1
    if (resolved) result.resolved += 1
    return holdsRemark({ type: 'thread', key: '', at: '', thread }, keep) || (filter.remarks && (filter.bots || !bot) && (filter.resolved || !resolved))
  }
  for (const entry of entries) {
    if (entry.type === 'event') {
      const { event } = entry
      const bot = event.type === 'label' && isBot(event.actor)
      if (bot) result.bots += 1
      if (event.type === 'commit' || event.type === 'force-push' ? filter.commits : filter.bots || !bot) push(entry)
      else result.hidden += 1
    } else if (entry.type === 'thread') {
      if (shows(entry.thread)) push(entry)
      else result.hidden += 1
    } else if (entry.type === 'comment') {
      const bot = isBot(entry.comment.author)
      if (bot) result.bots += 1
      if (entry.key === keep || (filter.remarks && (filter.bots || !bot))) push(entry)
      else result.hidden += 1
    } else {
      const bot = isBot(entry.review.author)
      if (bot) result.bots += 1
      const threads = entry.threads.filter(shows)
      result.hidden += entry.threads.length - threads.length
      if (entry.key === keep || (filter.remarks && (filter.bots || !bot))) push({ ...entry, threads })
      else {
        result.hidden += 1
        for (const thread of threads) push({ key: thread.key, at: thread.root.createdAt, type: 'thread', thread })
      }
    }
  }
  return result
}

/** Comments in a row that fold into one, and how many of the newest ones of the conversation always show. */
export const COMMENT_RUN = { folds: 4, open: 5 } as const
/** Label changes of one person this close together are one line. */
const LABEL_RUN_MS = 60_000

type Run = { at: number; end: number }

/** Where `entries` holds runs of the same kind next to each other. */
function runs(entries: readonly ActivityEntry[], same: (entry: ActivityEntry) => boolean): Run[] {
  const found: Run[] = []
  for (let at = 0; at < entries.length; at++) {
    if (!same(entries[at])) continue
    let end = at + 1
    while (end < entries.length && same(entries[end])) end++
    found.push({ at, end })
    at = end
  }
  return found
}

/**
 * The rows of the list, oldest first: pushes in a row are one, label changes made together are one, and comments in a row
 * fold into one where the page went on after them. The newest comments always show.
 */
export function foldActivity(entries: readonly ActivityEntry[]): ActivityRow[] {
  const commentRuns = runs(entries, ({ type }) => type === 'comment')
  const folded = new Map<number, number>()
  commentRuns.forEach(({ at, end }, index) => {
    const until = index === commentRuns.length - 1 ? end - COMMENT_RUN.open : end
    if (until - at >= COMMENT_RUN.folds) folded.set(at, until)
  })
  const rows: ActivityRow[] = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    const until = folded.get(index)
    if (until !== undefined) {
      const comments = entries.slice(index, until).flatMap((other) => (other.type === 'comment' ? other.comment : []))
      rows.push({ type: 'comments', key: `run:${entry.key}`, at: comments[comments.length - 1].createdAt, comments, people: lower(comments.map(({ author }) => author)).size })
      index = until - 1
    } else if (entry.type !== 'event') {
      rows.push(entry)
    } else {
      const { event } = entry
      const last = rows[rows.length - 1]
      if (event.type === 'commit') {
        if (last?.type === 'commits') {
          last.commits.push(event)
          last.at = event.at
          if (!last.actors.includes(event.actor)) last.actors.push(event.actor)
        } else rows.push({ type: 'commits', key: `push:${entry.key}`, at: event.at, commits: [event], actors: [event.actor] })
      } else if (event.type === 'label') {
        if (last?.type === 'labels' && last.actor === event.actor && time(event.at) - time(last.at) <= LABEL_RUN_MS) last.events.push(event)
        else rows.push({ type: 'labels', key: `labels:${entry.key}`, at: event.at, actor: event.actor, events: [event] })
      } else rows.push({ type: 'event', key: entry.key, at: entry.at, event })
    }
  }
  return rows
}

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------

const ROLES: Record<string, string> = {
  OWNER: 'Owner', MEMBER: 'Member', COLLABORATOR: 'Collaborator', CONTRIBUTOR: 'Contributor', FIRST_TIME_CONTRIBUTOR: 'First contribution', FIRST_TIMER: 'First contribution'
}

/** Who wrote a remark, beside their name: of the page itself first, then of the repository. */
export function authorRole(remark: { author: string; authorAssociation: string }, page: { author: string }, isBot: (login: string) => boolean): string | null {
  if (isBot(remark.author)) return 'Bot'
  if (page.author && remark.author.toLowerCase() === page.author.toLowerCase()) return 'Author'
  return ROLES[remark.authorAssociation] ?? null
}

export function fullDate(at: string | null | undefined): string | undefined {
  const date = at ? new Date(at) : null
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleString([], { dateStyle: 'full', timeStyle: 'short' }) : undefined
}

/** A line of nothing but marks in bold or italics between dots or bars, as review bots begin with ("Minor · Quick win"). */
const MARKS_LINE = /^(?:(\*\*|__|\*|_)[^*_|·]+\1\s*[|·]?\s*){2,}$/

/** The first words of a remark, on one line. */
export function firstWords(body: string, max = 72): string {
  const lines = commentText(body).replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/<[^>]+>/g, '').split('\n').map((part) => part.trim()).filter(Boolean)
  const plain = (part: string) => part.replace(/^[\s>#*_-]+/, '').replace(/[*_`]+/g, '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').trim()
  const line = [...lines.filter((part) => !MARKS_LINE.test(part)), ...lines].map(plain).find(Boolean) ?? ''
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

/** `BotSwitchStore.ts:88`, or with the folders in front. */
export function threadPlace(thread: Pick<ActivityThread, 'path' | 'line' | 'startLine'>, whole = false): string {
  const name = whole ? thread.path : thread.path.slice(thread.path.lastIndexOf('/') + 1)
  if (thread.line === null) return name
  return `${name}:${thread.startLine !== null && thread.startLine < thread.line ? `${thread.startLine}-` : ''}${thread.line}`
}

/** A remark as a Markdown quote. */
export function quoted(body: string): string {
  return `${commentText(body).split('\n').map((line) => (line.trim() ? `> ${line}` : '>')).join('\n')}\n\n`
}

// ---------------------------------------------------------------------------------------------
// The code of a thread
// ---------------------------------------------------------------------------------------------

export interface CodeLine {
  kind: 'same' | 'added' | 'removed'
  oldLine: number | null
  newLine: number | null
  text: string
}

export function codeLines(code: RemarkCode): CodeLine[] {
  let { oldStart, newStart } = code
  return code.lines.flatMap((line): CodeLine[] => {
    const text = line.slice(1)
    if (line.startsWith('\\')) return []
    if (line.startsWith('+')) return [{ kind: 'added', oldLine: null, newLine: newStart++, text }]
    if (line.startsWith('-')) return [{ kind: 'removed', oldLine: oldStart++, newLine: null, text }]
    return [{ kind: 'same', oldLine: oldStart++, newLine: newStart++, text }]
  })
}

/** The lines a thread is about, at the end of its code: as many as its range has. */
function threadLines(thread: Pick<ActivityThread, 'root'>, lines: readonly CodeLine[]): CodeLine[] {
  const { startLine, line, side } = thread.root
  const left = side === 'LEFT'
  const own = lines.filter(({ kind }) => kind !== (left ? 'added' : 'removed'))
  const span = line !== null && startLine !== null && startLine < line ? line - startLine + 1 : 1
  return own.slice(-span)
}

/** Lines of code shown over a thread: what it is about and a little before. */
const SHOWN_BEFORE = 3

export function shownCode(thread: Pick<ActivityThread, 'root'>): CodeLine[] {
  if (!thread.root.code) return []
  const lines = codeLines(thread.root.code)
  const first = threadLines(thread, lines)[0]
  return lines.slice(Math.max(0, (first ? lines.indexOf(first) : lines.length - 1) - SHOWN_BEFORE))
}

/** What a suggested change does to its file: the lines it takes out, the first of them line `first`, and those it puts in. */
export interface SuggestedLines {
  first: number
  from: string[]
  to: string[]
}

/** `edit` is null when what the change takes out is not known whole, or is no longer in the pull request's code. */
export type RemarkPart = { type: 'text'; text: string } | { type: 'suggestion'; lines: CodeLine[]; edit: SuggestedLines | null }

/** The lines a thread is about as they are in the newest code; null when they are not there, or were cut when read. */
function linesNow(root: ActivityThread['root'], about: readonly CodeLine[]): Omit<SuggestedLines, 'to'> | null {
  const { line, startLine, side } = root
  if (line === null || side === 'LEFT') return null
  const first = startLine !== null && startLine < line ? startLine : line
  if (about.length !== line - first + 1 || about.some(({ text }) => text.length + 1 >= REMARK_CODE_LINE_CHARS)) return null
  return { first, from: about.map(({ text }) => text.replace(/\r$/, '')) }
}

/**
 * A file's text with a suggested change made in it, with the line endings the file has; null when the file does not have
 * exactly the lines the change takes out, where it takes them out. The same text when the change is in it already.
 */
export function withSuggestedLines(text: string, { first, from, to }: SuggestedLines): string | null {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const end = (line = '') => /\r?\n$/.exec(line)?.[0] ?? ''
  const has = (wanted: readonly string[]) => wanted.length > 0 && wanted.every((words, index) => {
    const line = lines[first - 1 + index]
    return line !== undefined && line.slice(0, line.length - end(line).length) === words
  })
  if (!has(from)) return has(to) ? text : null
  const old = lines.slice(first - 1, first - 1 + from.length)
  const between = end(old[0]) || end(lines[0]) || '\n'
  const put = to.map((words, index) => words + (index < to.length - 1 ? between : end(old[old.length - 1])))
  return [...lines.slice(0, first - 1), ...put, ...lines.slice(first - 1 + from.length)].join('')
}

const SUGGESTION = /^([ \t]*)(`{3,}|~{3,})suggestion[^\n]*\n([\s\S]*?)^[ \t]*\2[ \t]*$/gm

/** A remark's words with each suggested change as the lines it would take out and put in. */
export function remarkParts(body: string, thread: Pick<ActivityThread, 'root'> | null): RemarkPart[] {
  const parts: RemarkPart[] = []
  const words = (text: string) => { if (text.trim()) parts.push({ type: 'text', text }) }
  const about = thread?.root.code ? threadLines(thread, codeLines(thread.root.code)) : []
  const now = thread && linesNow(thread.root, about)
  let from = 0
  if (about.length > 0) {
    for (const match of body.matchAll(SUGGESTION)) {
      words(body.slice(from, match.index))
      from = match.index + match[0].length
      const added = match[3] === '' ? [] : match[3].replace(/\r?\n$/, '').split(/\r?\n/)
      const first = about[0].newLine ?? about[0].oldLine ?? 1
      parts.push({
        type: 'suggestion',
        lines: [
          ...about.map((line): CodeLine => ({ kind: 'removed', oldLine: line.newLine ?? line.oldLine, newLine: null, text: line.text })),
          ...added.map((text, index): CodeLine => ({ kind: 'added', oldLine: null, newLine: first + index, text }))
        ],
        edit: now && { ...now, to: added }
      })
    }
  }
  words(body.slice(from))
  return parts
}

// ---------------------------------------------------------------------------------------------
// Links to one remark
// ---------------------------------------------------------------------------------------------

/** The comment or review whose own address ends in `#hash`; null when it is not on the page. */
export function remarkAt(page: HostDetail, hash: string): string | null {
  return [...page.comments, ...('reviews' in page ? page.reviews : [])].find(({ url }) => url.endsWith(`#${hash}`))?.id ?? null
}

/** Whether two addresses are of the same page, whatever they say after `#`. */
export function sameAddress(a: string, b: string): boolean {
  const page = (url: string) => url.replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase()
  return page(a) === page(b)
}

// ---------------------------------------------------------------------------------------------
// New commits while the page is open
// ---------------------------------------------------------------------------------------------

/**
 * The page as it is now, with the code as it was when it was opened: its head commit, checks, size and pushes. Remarks and
 * labels stay current. A merge asked from it is then for the commit that is shown.
 */
export function withShownHead(shown: PullRequestDetail, latest: PullRequestDetail): PullRequestDetail {
  const commits = new Set(shown.activity?.events.flatMap((event) => (event.type === 'commit' ? event.sha : [])))
  return {
    ...latest,
    headSha: shown.headSha,
    checks: shown.checks,
    checkCounts: shown.checkCounts,
    checkRuns: shown.checkRuns,
    mergeState: shown.mergeState,
    additions: shown.additions,
    deletions: shown.deletions,
    changedFiles: shown.changedFiles,
    commitCount: shown.commitCount,
    ...(latest.activity ? { activity: { ...latest.activity, events: latest.activity.events.filter((event) => event.type !== 'commit' || commits.has(event.sha)) } } : {})
  }
}

/** Whether the page keeps showing `shown` though the host has a newer head: only while both are open. */
export function headMoved(shown: PullRequestDetail | null, latest: PullRequestDetail | null): shown is PullRequestDetail {
  return Boolean(shown && latest && shown.headSha && latest.headSha && shown.headSha !== latest.headSha && shown.state === 'open' && latest.state === 'open')
}

/** "2 new commits since you opened this". Commits that were rewritten can't be counted. */
export function newCommitsLine(shown: PullRequestDetail, latest: PullRequestDetail): string {
  const commits = latest.activity?.events.flatMap((event) => (event.type === 'commit' ? event.sha : [])) ?? []
  const at = commits.indexOf(shown.headSha)
  const count = at < 0 ? 0 : commits.length - at - 1
  return count > 0 ? `${count} new ${count === 1 ? 'commit' : 'commits'} since you opened this` : 'The commits changed since you opened this'
}
