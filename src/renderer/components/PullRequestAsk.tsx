import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { WORKTREE_CONFIG_NOTICE, type PullRequestCheckLog, type StartPullRequestThreadInput } from '../../shared/pullRequests'
import type { PullRequestTarget } from '../../shared/pullRequestChanges'
import { isTurnActivePhase } from '../../shared/types'
import { hasFinishedReply, reviewEligible } from '../lib/composerReview'
import { ipcErrorLine } from '../lib/errorText'
import { ChevronDown, GitBranch, Info, MessageQuestion, MessageSquare, MessageSquarePlus, Sparkles, Wrench } from '../lib/icons'
import { reviewAccountOf, reviewPickOf, useReviewModels, type ReviewPick } from '../lib/modelReviewTargets'
import { askHere, askInNewThread, askInProjectThread, checkLog, explainHere, keepAskPlace, lastAskPlace, projectOfRepository, putInComposer, type AskPlace } from '../lib/pullRequestAsks'
import { openThreadFromPullRequest } from '../lib/threadActions'
import { useAppStore } from '../stores/appStore'
import { RowMenu, type RowMenuItem } from './integrations/RowMenu'
import { isWatchOnlyThread } from './NativeHelperNotice'
import { buildAsk, checksToRead, type AskSubject } from './pullRequestAskLogic'
import type { HostDetail } from './pullRequestActivityLogic'
import { startErrorCode } from './startFromPullRequestLogic'

/**
 * What an agent can be asked from a pull request or issue: to fix something in this thread or a new one, a question for
 * the message box, or an explanation that changes nothing.
 */
export interface AskTools {
  /** The menu for `subject`: only what works from the thread on screen. */
  items: (subject: AskSubject) => RowMenuItem[]
  /** Threads from the page itself, for its More menu. */
  starts: RowMenuItem[]
}

export const AskContext = createContext<AskTools | null>(null)

/** Fix ▾ on a failed check, a comment, a thread or everything that is open; Ask ▾ where there is nothing to fix. */
export function AskMenu({ subject, label = 'Fix', ask = 'Ask', className = 'pr-panel-action', placement }: { subject: AskSubject; label?: string; ask?: string; className?: string; placement?: 'below-start' | 'below-end' }) {
  const items = useContext(AskContext)?.items(subject) ?? []
  if (items.length === 0) return null
  const fixes = items.some(({ action }) => action?.startsWith('fix'))
  const name = fixes ? label : ask
  const Icon = fixes ? Wrench : MessageQuestion
  return (
    <RowMenu
      label={name}
      buttonClassName={`${className} pr-ask`}
      placement={placement}
      trigger={<><Icon size={13} strokeWidth={1.8} aria-hidden="true" />{name}<ChevronDown size={12} strokeWidth={2} aria-hidden="true" /></>}
      items={items}
    />
  )
}

/** Start a thread ▾, an issue's main action. */
export function StartThreadMenu() {
  const items = useContext(AskContext)?.items({ type: 'page' }) ?? []
  if (!items.some(({ action }) => action?.startsWith('fix'))) return null
  return <RowMenu label="Start a thread" buttonClassName="pr-panel-action pr-start" trigger={<>Start a thread<ChevronDown size={12} strokeWidth={2} aria-hidden="true" /></>} items={items} />
}

type Explain = { pick: ReviewPick } | { reason: string }

/** The thread's own model as a read-only reviewer, or why it can't be one now; null where a thread has no such thing at all. */
function useExplain(threadId: string | null): Explain | null {
  const models = useReviewModels()
  const thread = useAppStore((state) => (threadId ? state.threads.find(({ id }) => id === threadId) : undefined))
  const hasFinishedTurn = useAppStore((state) => {
    const turn = threadId ? state.turnStates[threadId] : undefined
    return state.activeThreadId === threadId && hasFinishedReply(state.messages, { busy: turn !== undefined && isTurnActivePhase(turn.phase), turnId: turn?.turnId })
  })
  if (!thread || !reviewEligible({ threadId, newChat: false, remote: false, watchOnly: isWatchOnlyThread(thread), incognito: thread.incognito, botOwned: Boolean(thread.botOwned), hasFinishedTurn: true })) return null
  if (thread.node) return { reason: 'Only in threads of this computer' }
  if (!hasFinishedTurn) return { reason: 'After this thread’s first reply' }
  const own = thread.modelOverride
  const found = own?.instanceId ? reviewAccountOf(models, { instanceId: own.instanceId, model: own.model }) : undefined
  const match = found ?? (models[0] && { model: models[0], account: models[0].defaultAccount })
  if (!match) return { reason: 'No model is ready' }
  if (match.account.status !== 'ready') return { reason: match.account.statusText }
  if (!match.account.supportsReadOnly) return { reason: `${match.account.label} can’t be kept from making edits` }
  return { pick: reviewPickOf({ ...match, ...(found && own?.effort ? { effort: own.effort } : {}) }) }
}

type Run = 'here' | 'new' | 'ask' | 'explain'

/** `tools` for the page and its parts; `ofProject`: the page is of the repository the thread's project is a checkout of; `below` says what is on its way, what went wrong, and what starting a thread changes. */
export function usePageAsk({ page, target, here, projectId, composer }: {
  page: HostDetail | null
  target: PullRequestTarget | null
  /** The thread on screen works on this pull request's code, and this window may write there. */
  here: boolean
  /** The project of the thread on screen: a new thread starts there when it is a checkout of the repository. */
  projectId: string | null
  /** There is a message box this window may send from. */
  composer: boolean
}): { tools: AskTools | null; below: ReactNode; ofProject: boolean } {
  const threadId = useAppStore((state) => state.activeThreadId)
  const pull = page !== null && 'checkRuns' in page
  const open = page?.state === 'open'
  const explain = useExplain(composer ? threadId : null)
  const [place, setPlace] = useState<AskPlace>(lastAskPlace)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [consent, setConsent] = useState<{ start: () => void } | null>(null)
  const [startIn, setStartIn] = useState<string | null>(null)
  const host = page?.identity.host
  const nameWithOwner = page?.identity.nameWithOwner
  // Projects say which repository they are of a moment after the app starts.
  const origins = useAppStore((state) => state.projects.map(({ id, repositoryOrigin }) => `${id} ${repositoryOrigin ?? ''}`).join('\n'))
  useEffect(() => {
    let current = true
    setStartIn(null)
    if (host && nameWithOwner) void projectOfRepository({ host, nameWithOwner }, projectId).then((found) => { if (current) setStartIn(found) })
    return () => { current = false }
  }, [host, nameWithOwner, projectId, origins])
  // What was said is about the page and thread it was said on.
  const url = page?.url
  useEffect(() => { setError(null); setConsent(null) }, [url, threadId])

  const latest = useRef({ page, target, startIn, explain })
  latest.current = { page, target, startIn, explain }
  const running = useRef(false)

  /** One thing at a time: a second press while something is on its way does nothing. */
  const working = async (work: (say: (words: string) => void) => Promise<unknown>) => {
    if (running.current) return
    running.current = true
    setError(null)
    setConsent(null)
    try {
      await work(setBusy)
    } catch (reason) {
      setError(ipcErrorLine(reason) || 'It could not be sent.')
    } finally {
      running.current = false
      setBusy(null)
    }
  }
  /** Starts a thread; where that would change a setting of the repository, says so first and starts once the person goes on. */
  type Start = (allowed: Pick<StartPullRequestThreadInput, 'allowWorktreeConfig'>) => Promise<unknown>
  const starting = async (say: (words: string) => void, start: Start) => {
    say('Starting a thread…')
    try {
      await start({})
    } catch (reason) {
      if (startErrorCode(reason) !== 'pull_request_worktree_config_needed') throw reason
      setConsent({ start: () => void working((say) => { say('Starting a thread…'); return start({ allowWorktreeConfig: true }) }) })
    }
  }
  const run = (how: Run, subject: AskSubject) => working(async (say) => {
    const { page, target, startIn, explain } = latest.current
    if (!page || !target) return
    const from = useAppStore.getState().activeThreadId
    const logs = new Map<string, PullRequestCheckLog>()
    const wanted = checksToRead(page, subject)
    if (wanted.length > 0) {
      say(wanted.length === 1 ? 'Reading the log…' : 'Reading the logs…')
      // One that can't be read goes without: the agent has the check's address.
      await Promise.all(wanted.map(({ job }) => checkLog(target, job!).then((log) => logs.set(job!, log), () => undefined)))
    }
    const ask = buildAsk(page, how === 'ask' ? 'ask' : how === 'explain' ? 'explain' : 'fix', subject, logs)
    if (how === 'here' || how === 'new') {
      keepAskPlace(how)
      setPlace(how)
    }
    if (how === 'new') {
      if (!startIn) return
      if (!('checkRuns' in page)) return askInProjectThread(startIn, ask)
      return starting(say, (allowed) => askInNewThread({ projectId: startIn, reference: page.url, ...allowed }, ask))
    }
    // Another thread was opened while the logs were read: it waits where it was asked.
    if (how === 'ask' || useAppStore.getState().activeThreadId !== from) return putInComposer(from, ask)
    if (how === 'here') return askHere(ask)
    if (from && explain && 'pick' in explain) return explainHere(from, ask, explain.pick)
  })
  const start = (start: Start) => working((say) => starting(say, start))
  const actions = useRef({ run, start })
  actions.current = { run, start }

  const reason = explain && 'reason' in explain ? explain.reason : null
  const tools = useMemo((): AskTools | null => {
    if (!url) return null
    const row = (how: Run, subject: AskSubject, item: Omit<RowMenuItem, 'onSelect'>): RowMenuItem => ({ ...item, onSelect: () => void actions.current.run(how, subject) })
    const items = (subject: AskSubject): RowMenuItem[] => {
      const verb = subject.type === 'conflicts' ? 'Resolve' : subject.type === 'page' ? 'Start' : 'Fix'
      const issue = !pull && subject.type === 'page'
      const fixes = open && (issue || (pull && !['page', 'guide', 'step'].includes(subject.type))) ? [
        ...((issue ? composer : here) ? [row('here', subject, { label: `${verb} in this thread`, icon: MessageSquare, action: 'fix-here', chosen: place === 'here' })] : []),
        ...(startIn ? [row('new', subject, { label: `${verb} in a new thread`, icon: MessageSquarePlus, action: 'fix-new', chosen: place === 'new' })] : [])
      ] : []
      if (subject.type === 'open' || subject.type === 'conflicts' || !composer) return fixes
      return [
        ...fixes,
        row('ask', subject, { label: 'Ask about it…', icon: MessageQuestion, action: 'ask', separated: fixes.length > 0 }),
        ...(explain ? [row('explain', subject, { label: 'Explain, no edits', icon: Sparkles, action: 'explain', ...(reason ? { disabled: true, detail: reason } : {}) })] : [])
      ]
    }
    const thread = (label: string, icon: RowMenuItem['icon'], action: string, seed: boolean): RowMenuItem => ({
      label, icon, action,
      onSelect: () => void actions.current.start((allowed) => openThreadFromPullRequest({ projectId: startIn!, reference: url, allowClosed: true, allowDuplicate: true, ...allowed }, seed))
    })
    return {
      items,
      starts: pull && startIn ? [thread('Check out in a new worktree', GitBranch, 'check-out', false), thread('Start a thread from this', MessageSquarePlus, 'start-thread', true)] : []
    }
  }, [url, pull, open, here, composer, startIn, place, explain === null, reason])

  const below = (
    <>
      {busy && <p className="pr-panel-note" role="status">{busy}</p>}
      {error && <p className="pr-panel-error" role="alert">{error}</p>}
      {consent && (
        <div className="pr-head-strip pr-ask-consent" role="group" aria-label="Start a thread">
          <Info size={15} strokeWidth={1.8} aria-hidden="true" />
          <span className="pr-head-strip-text">{WORKTREE_CONFIG_NOTICE}</span>
          <button type="button" className="pr-panel-action" onClick={() => setConsent(null)}>Cancel</button>
          <button type="button" className="pr-panel-action" autoFocus onClick={consent.start}>Start</button>
        </div>
      )}
    </>
  )
  return { tools, below, ofProject: startIn !== null && startIn === projectId }
}
