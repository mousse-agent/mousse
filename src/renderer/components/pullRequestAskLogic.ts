import { GITHUB_MAX_QUOTES, GITHUB_QUOTE_MAX_CHARS, type ChatReference, type GitHubQuote } from '../../shared/chatReferences'
import { flatten, isTrustedAssociation, quotable, stripHtmlComments } from '../../shared/pullRequestSeed'
import type { GuideCode, GuideStep, PullRequestGuide } from '../../shared/pullRequestGuide'
import type { PullRequestCheck, PullRequestCheckLog, PullRequestComment, PullRequestDetail, PullRequestReview } from '../../shared/pullRequests'
import { activityEntries, codeLines, shownCode, shownName, threadPlace, type ActivityThread, type HostDetail } from './pullRequestActivityLogic'
import { summarizeReviewers } from './pullRequestPanelLogic'

/**
 * What the agent gets from a pull request or issue: a short task in the person's words, and what it is about as quotes
 * that say who wrote them (`ChatReference` of kind `github`). No React or store imports, so tests can load it.
 */

/** `BotSwitchStore.ts:88-96`: the lines a guide shows, with the file as `name`. */
export function codePlace(code: GuideCode, name = code.path.slice(code.path.lastIndexOf('/') + 1)): string {
  const { from, to } = codeRange(code)
  return `${name}:${from}${to > from ? `-${to}` : ''}`
}

/** Its lines in the new file, or in the old one when it only shows what went. */
export function codeRange(code: GuideCode): { side: 'additions' | 'deletions'; from: number; to: number } {
  const lines = codeLines(code)
  const added = lines.flatMap(({ newLine }) => newLine ?? [])
  const numbers = added.length > 0 ? added : lines.flatMap(({ oldLine }) => oldLine ?? [])
  return { side: added.length > 0 ? 'additions' : 'deletions', from: numbers[0] ?? 1, to: numbers[numbers.length - 1] ?? 1 }
}

export type AskSubject =
  | { type: 'check'; check: PullRequestCheck }
  | { type: 'thread'; thread: ActivityThread }
  | { type: 'remark'; remark: PullRequestComment | PullRequestReview }
  /** Everything that is open: failed checks, reviews that ask for changes and threads nobody resolved. */
  | { type: 'open' }
  | { type: 'conflicts' }
  /** The whole pull request or issue. */
  | { type: 'page' }
  /** The guide of a pull request, and one of its steps. */
  | { type: 'guide'; guide: PullRequestGuide }
  | { type: 'step'; step: GuideStep }

export type AskAction = 'fix' | 'explain' | 'ask'

export interface Ask {
  text: string
  reference: ChatReference
  /**
   * Everyone quoted is an owner, member or collaborator of the repository, the rule a seed follows (`pullRequestSeedTrust`):
   * only then does it go to the agent by itself. A check counts as the pull request author's, whose code wrote its log.
   */
  trusted: boolean
}

interface Quoted extends GitHubQuote {
  associations: string[]
}

/** Room for one quote: alone, or as one of many. */
const ALONE = { log: { lines: 80, chars: 7_500 }, words: 6_000 }
const AMONG = { log: { lines: 40, chars: 2_000 }, words: 1_500 }
type Room = typeof ALONE
/** All quotes of one message together. */
const MAX_CHARS = 24_000
/** Logs read for one message; the other failed checks go without theirs. */
export const MAX_LOGS = 5

/** The end of a log that fits, with the line that says so. */
function logEnd({ lines, truncated }: PullRequestCheckLog, room: Room['log']): string {
  let from = Math.max(0, lines.length - room.lines)
  let chars = lines.slice(from).reduce((sum, line) => sum + line.length + 1, 0)
  while (chars > room.chars && from < lines.length - 1) chars -= lines[from++].length + 1
  return [...(truncated || from > 0 ? ['…'] : []), ...lines.slice(from)].join('\n')
}

const words = (body: string, room: number): string => {
  const text = quotable(stripHtmlComments(body)).trim()
  return text.length > room ? `${text.slice(0, room).trimEnd()}…` : text
}

const paragraphs = (...parts: Array<string | null | undefined>): string => parts.filter(Boolean).join('\n\n').slice(0, GITHUB_QUOTE_MAX_CHARS)

function checkQuote(page: PullRequestDetail, check: PullRequestCheck, log: PullRequestCheckLog | null, room: Room): Quoted {
  const name = flatten(check.workflowName && check.workflowName !== check.name ? `${check.workflowName} / ${check.name}` : check.name, 300)
  return {
    what: 'check',
    title: flatten(check.name, 200) || 'Check',
    text: paragraphs([name, check.url].filter(Boolean).join('\n'), log && log.lines.length > 0 ? `${log.step ? `Failed step: ${flatten(log.step, 200)}\n` : ''}${logEnd(log, room.log)}` : null),
    associations: [page.authorAssociation]
  }
}

const MARKS = { same: ' ', added: '+', removed: '-' } as const

function threadQuote(thread: ActivityThread, room: Room): Quoted {
  const remarks = [thread.root, ...thread.replies]
  const each = Math.max(300, Math.floor(room.words / remarks.length))
  return {
    what: 'thread',
    title: flatten(threadPlace(thread, true), 300),
    text: paragraphs(
      [`${flatten(threadPlace(thread, true), 300)}${thread.outdated ? ' (the code changed since)' : ''}`, thread.root.url].filter(Boolean).join('\n'),
      shownCode(thread).slice(-20).map(({ kind, text }) => `${MARKS[kind]}${text}`).join('\n'),
      ...remarks.map((remark) => `@${shownName(remark.author)}: ${words(remark.body, each)}`)
    ),
    associations: remarks.map(({ authorAssociation }) => authorAssociation)
  }
}

function remarkQuote(remark: PullRequestComment | PullRequestReview, room: Room): Quoted {
  const review = 'submittedAt' in remark
  const verdict = review && remark.state === 'changes_requested' ? ' asked for changes' : review && remark.state === 'approved' ? ' approved' : ''
  return {
    what: review ? 'review' : 'comment',
    title: `@${flatten(shownName(remark.author), 80) || 'ghost'}`,
    text: paragraphs([`@${shownName(remark.author)}${verdict}`, remark.url].filter(Boolean).join('\n'), words(remark.body, room.words)),
    associations: [remark.authorAssociation]
  }
}

function pageQuotes(page: HostDetail): Quoted[] {
  // The host doesn't say who wrote an issue, so its words are nobody's to trust.
  const associations = 'authorAssociation' in page ? [page.authorAssociation] : ['NONE']
  const title = flatten(page.title, 200) || `#${page.number}`
  return [
    { what: 'description', title, text: paragraphs(title, words(page.body, ALONE.words)), associations },
    ...('headRefName' in page ? [branchesQuote(page)] : [])
  ]
}

function branchesQuote(page: PullRequestDetail): Quoted {
  const head = page.isCrossRepository && page.headRepository ? `${page.headRepository}:${page.headRefName}` : page.headRefName
  return { what: 'branches', title: flatten(`${head} into ${page.baseRefName}`, 300), text: `Base branch: ${flatten(page.baseRefName, 300)}\nBranch: ${flatten(head, 300)}`, associations: [page.authorAssociation] }
}

const stepWords = ({ title, text, look, files }: GuideStep, name = title): string =>
  paragraphs(name, text, look && `Look closely: ${look}`, `Files:\n${files.slice(0, 40).join('\n')}${files.length > 40 ? `\n… and ${files.length - 40} more` : ''}`)

/** Words an agent wrote from the diff: as much to be trusted as whoever wrote that. */
const guideQuote = (page: PullRequestDetail, title: string, text: string): Quoted => ({ what: 'guide', title, text, associations: [page.authorAssociation] })

/** A step of the guide, and the diff it shows. */
function stepQuotes(page: PullRequestDetail, step: GuideStep): Quoted[] {
  return [
    guideQuote(page, step.title, stepWords(step)),
    ...step.code.map((part): Quoted => ({
      what: 'code',
      title: codePlace(part),
      text: paragraphs(codePlace(part, part.path), codeLines(part).map(({ kind, text }) => `${MARKS[kind]}${text}`).join('\n')),
      associations: [page.authorAssociation]
    }))
  ]
}

export interface OpenItems {
  checks: PullRequestCheck[]
  reviews: PullRequestReview[]
  threads: ActivityThread[]
}

/** What is still to do on a pull request. */
export function openItems(page: PullRequestDetail): OpenItems {
  return {
    checks: page.checkRuns.filter(({ state }) => state === 'failing'),
    // The words of a review on lines are in its threads.
    reviews: summarizeReviewers(page.reviews).filter(({ verdict }) => verdict === 'changes_requested').map(({ decidedBy }) => decidedBy).filter(({ body }) => stripHtmlComments(body).trim() !== ''),
    threads: activityEntries(page)
      .flatMap((entry) => (entry.type === 'review' ? entry.threads : entry.type === 'thread' ? [entry.thread] : []))
      // Where the host did not say what is resolved, a thread whose code is gone is taken as done.
      .filter((thread) => (thread.host ? !thread.host.resolved : !thread.outdated))
  }
}

/** The checks whose log a message about `subject` has. */
export function checksToRead(page: HostDetail, subject: AskSubject): PullRequestCheck[] {
  const checks = subject.type === 'check' ? [subject.check] : subject.type === 'open' && 'checkRuns' in page ? openItems(page).checks : []
  return checks.filter(({ job, state }) => job !== undefined && state === 'failing').slice(0, MAX_LOGS)
}

/** Asked again about the same thing, the newer words take the older ones' place. */
function subjectKey(subject: AskSubject): string {
  switch (subject.type) {
    case 'check': return `check:${subject.check.job ?? subject.check.name}`
    case 'thread': return `thread:${subject.thread.key}`
    case 'remark': return `remark:${subject.remark.id}`
    case 'step': return `step:${subject.step.title}`
    default: return subject.type
  }
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`
const sentence = (parts: readonly string[]): string => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`)

function taskOf(action: AskAction, subject: AskSubject, name: string, open: OpenItems | null): string {
  switch (subject.type) {
    case 'check':
      if (action === 'fix') return `Fix the failing check below, from ${name}. Reproduce the failure first, then fix what causes it.`
      if (action === 'explain') return `Explain why the check below fails on ${name} and what would fix it. Don’t change anything.`
      return `Why does the check below fail on ${name}?`
    case 'thread':
    case 'remark': {
      const what = subject.type === 'thread' ? 'review thread' : 'submittedAt' in subject.remark ? 'review' : 'comment'
      if (action === 'fix') return `Look at the ${what} below, from ${name}, and fix what it points out.`
      if (action === 'explain') return `Explain the ${what} below, from ${name}: what it asks for, whether it is right and what it would take. Don’t change anything.`
      return `What does the ${what} below, from ${name}, ask for, and is it right?`
    }
    case 'open': {
      const { checks, reviews, threads } = open ?? { checks: [], reviews: [], threads: [] }
      const parts = [
        ...(checks.length > 0 ? [plural(checks.length, 'failing check', 'failing checks')] : []),
        ...(reviews.length > 0 ? [plural(reviews.length, 'review that asks for changes', 'reviews that ask for changes')] : []),
        ...(threads.length > 0 ? [plural(threads.length, 'open review thread', 'open review threads')] : [])
      ]
      return `Fix what is open on ${name}: ${sentence(parts)}, listed below.${checks.length > 0 ? ' Reproduce each failing check before you fix it.' : ''}`
    }
    case 'conflicts':
      return `${name[0].toUpperCase()}${name.slice(1)} conflicts with its base branch, named below. Merge the newest base branch into this one, resolve the conflicts so that both sides keep working, and test what they touch.`
    case 'guide':
      if (action === 'explain') return `Explain ${name}, step by step as in its guide below. Don’t change anything.`
      return `Look at ${name} and the guide to it below. What should I know before I read it?`
    case 'step':
      if (action === 'explain') return `Explain the part of ${name} below: what it changes, how it does it and what to look at closely. Don’t change anything.`
      return `What does the part of ${name} below change, and is it right?`
    case 'page':
      if (action === 'fix') return `Work on ${name}, quoted below: find what it takes and make the change.`
      if (action === 'explain') return `Explain ${name}: what it is about, how it does it and what to look at closely. Don’t change anything.`
      return `What is ${name} about, and what should I look at first?`
  }
}

/** `logs`: the logs that were read, by the check's job. */
export function buildAsk(page: HostDetail, action: AskAction, subject: AskSubject, logs: ReadonlyMap<string, PullRequestCheckLog> = new Map()): Ask {
  const pull = 'checkRuns' in page ? page : null
  const open = subject.type === 'open' && pull ? openItems(pull) : null
  const logOf = (check: PullRequestCheck) => (check.job ? logs.get(check.job) ?? null : null)
  const all: Quoted[] = subject.type === 'check' ? [checkQuote(page as PullRequestDetail, subject.check, logOf(subject.check), ALONE)]
    : subject.type === 'thread' ? [threadQuote(subject.thread, ALONE)]
      : subject.type === 'remark' ? [remarkQuote(subject.remark, ALONE)]
        : subject.type === 'conflicts' && pull ? [branchesQuote(pull)]
          : open && pull ? [...open.checks.map((check) => checkQuote(pull, check, logOf(check), AMONG)), ...open.reviews.map((review) => remarkQuote(review, AMONG)), ...open.threads.map((thread) => threadQuote(thread, AMONG))]
            : subject.type === 'step' && pull ? stepQuotes(pull, subject.step)
              : subject.type === 'guide' && pull ? [...pageQuotes(pull), guideQuote(pull, 'Guide', subject.guide.steps.map((step, index) => stepWords(step, `${index + 1}. ${step.title}`)).join('\n\n'))]
                : pageQuotes(page)
  let chars = 0
  let count = 0
  while (count < all.length && count < GITHUB_MAX_QUOTES && (count === 0 || chars + all[count].text.length <= MAX_CHARS)) chars += all[count++].text.length
  const quotes = all.slice(0, count)
  return {
    text: taskOf(action, subject, `${pull ? 'pull request' : 'issue'} #${page.number}`, open),
    reference: {
      id: `github:${page.identity.nameWithOwner}#${page.number}:${action}:${subjectKey(subject)}`.slice(0, 256),
      kind: 'github',
      title: quotes.length > 1 && open ? `${quotes.length} from #${page.number}` : quotes[0].title,
      url: page.url,
      quotes: quotes.map(({ what, title, text }) => ({ what, title, text })),
      ...(all.length > count ? { leftOut: all.length - count } : {})
    },
    trusted: quotes.every(({ associations }) => associations.every(isTrustedAssociation))
  }
}
