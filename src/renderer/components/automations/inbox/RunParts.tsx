// Small pieces the mailbox shares: a run's mark, an automation's icon, and a pull request's checks.
import { useEffect, useState } from 'react'
import type { AutomationItem } from '../../../../shared/automations'
import type { InboxRun } from '../../../../shared/automationInbox'
import {
  Activity, Automations, BookOpen, ChartHistogram, Check, Clean, ClipboardList, Clock, Cpu, Edit, GitPullRequest, HardDrive, Loader2, Mail,
  MessageQuestion, MessageSquare, Webhook, X, type IconComponent
} from '../../../lib/icons'
import type { RunMark } from './inboxModel'

const MARKS: Record<RunMark, { icon: IconComponent; title: string }> = {
  ask: { icon: MessageQuestion, title: 'Asks you' },
  run: { icon: Loader2, title: 'Running' },
  wait: { icon: Clock, title: 'Waiting' },
  bad: { icon: X, title: 'Went wrong' },
  ok: { icon: Check, title: 'Finished' }
}

export function Mark({ mark, size = 13 }: { mark: RunMark; size?: number }) {
  const { icon: Icon, title } = MARKS[mark]
  return <span className="mail-mark" data-mark={mark} title={title} role="img" aria-label={title}><Icon size={size} className={mark === 'run' ? 'spin' : undefined} aria-hidden="true" /></span>
}

/** What an automation's name says it is about, for its icon: the first that fits. */
const ABOUT: ReadonlyArray<[RegExp, IconComponent]> = [
  [/\b(clean|cleanup|tidy|prune|sweep)/i, Clean],
  [/\b(disk|storage|space|backups?)\b/i, HardDrive],
  [/\b(e?mails?|gmail|inbox)\b/i, Mail],
  [/\b(prs?|pull requests?|merges?|reviews?|deps|dependencies)\b/i, GitPullRequest],
  [/\b(whatsapp|messages?|repl(y|ies)|chats?)\b/i, MessageSquare],
  [/\b(reports?|usage|stats|metrics|numbers|sales|analytics)\b/i, ChartHistogram],
  [/\b(cpu|memory|gpu|chip)\b/i, Cpu],
  [/\b(lessons?|learn|read|digest|news|summary|brief(ing)?)\b/i, BookOpen],
  [/\b(issues?|triage|todos?|tasks?|items?|follow[- ]?ups?)\b/i, ClipboardList],
  [/\b(checks?|tests?|ci|health|monitor|watch|status)\b/i, Activity]
]

export function AutomationIcon({ item, name, size = 16 }: { item: AutomationItem | undefined; name: string; size?: number }) {
  const Icon = item?.draft ? Edit
    : item?.trigger === 'thread_event' ? GitPullRequest
      : item?.trigger === 'request' ? Webhook
        : ABOUT.find(([words]) => words.test(name))?.[1] ?? Automations
  return <Icon size={size} aria-hidden="true" />
}

export type PrChecks = 'pass' | 'fail' | 'pending' | 'merged' | 'closed' | 'unknown'

export const PR_CHECKS: Record<PrChecks, string> = {
  pass: 'checks passed', fail: 'checks failed', pending: 'checks running', merged: 'merged', closed: 'closed', unknown: ''
}

/** What a pull request's checks and state are, read once per window session and kept a short while. */
const prCache = new Map<string, { at: number; checks: PrChecks; headSha?: string }>()
const PR_FRESH_MS = 120_000

export function usePrChecks(threadId: string | undefined, pr: InboxRun['pr']): PrChecks {
  const number = pr?.number
  const url = pr?.url.toLowerCase()
  const key = threadId && number ? `${threadId}#${url}` : ''
  const [checks, setChecks] = useState<PrChecks>(() => (key ? prCache.get(key)?.checks ?? 'unknown' : 'unknown'))
  useEffect(() => {
    if (!key || !threadId || !number) return
    const cached = prCache.get(key)
    if (cached) setChecks(cached.checks)
    if (cached && Date.now() - cached.at < PR_FRESH_MS) return
    let live = true
    void window.mousse.pullRequests.detail({ threadId }, number).then((detail) => {
      // The folder's repository can have another pull request of that number: its checks say nothing about this one.
      if (detail.url.toLowerCase() !== url) return
      const next: PrChecks = detail.state === 'merged' ? 'merged' : detail.state === 'closed' ? 'closed'
        : detail.checks === 'passing' ? 'pass' : detail.checks === 'failing' ? 'fail' : detail.checks === 'pending' ? 'pending' : 'unknown'
      prCache.set(key, { at: Date.now(), checks: next, headSha: detail.headSha })
      if (live) setChecks(next)
    }, () => {
      // Signed out, or no host: the chip shows the number alone.
    })
    return () => { live = false }
  }, [key, threadId, number, url])
  return checks
}
