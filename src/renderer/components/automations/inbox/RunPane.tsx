// The mailbox's right side: one automation at one of its runs. What came of it first, then its steps with what it said
// and made under the last one, then its other runs. Its files open as tabs beside the run.
import { useEffect, useState, type ReactNode } from 'react'
import { isLiveRunState, type InboxRun } from '../../../../shared/automationInbox'
import { Check, History, Loader2, MessageQuestion, MessageSquare, Paperclip, Play, Repeat, X } from '../../../lib/icons'
import type { HandedFileTarget } from '../../../stores/filesStore'
import { useAppStore } from '../../../stores/appStore'
import { HandedFileTab } from '../../handedFiles/HandedFileViewer'
import { RowMenu, type RowMenuItem } from '../../integrations/RowMenu'
import { rowSentence } from '../DraftCard'
import { answersOf, asks, clock, markOf, nextText, reached, runLine, runTime, shownSteps, type MailRow, type ShownStep } from './inboxModel'
import { answerRun, calibrateRun, closeQuestion, openAutomation, openEdit, runNow, togglePause, useInboxStore } from './inboxStore'
import { fileIcon, RunAnswer } from './RunAnswer'
import { AutomationIcon, Mark } from './RunParts'
import { continueRun, runBotName } from './runThread'

/** How many of its runs show at first, and how many more each press shows. */
const RUNS_SHOWN = 6
const RUNS_MORE = 20

export function RunPane({ row, run }: { row: MailRow; run: InboxRun | undefined }) {
  const [files, setFiles] = useState<HandedFileTarget[]>([])
  const [fileId, setFileId] = useState<string | null>(null)
  const file = files.find((entry) => entry.fileId === fileId)
  const openFile = (target: HandedFileTarget) => {
    setFiles((open) => (open.some((entry) => entry.fileId === target.fileId) ? open : [...open, target]))
    setFileId(target.fileId)
  }
  const closeFile = (id: string) => {
    setFiles((open) => open.filter((entry) => entry.fileId !== id))
    if (id === fileId) setFileId(null)
  }
  // Another run of it in front: the run shows, its files stay a tab away.
  useEffect(() => { setFileId(null) }, [run?.id])
  // Esc goes from a file back to the run, before it closes the page. The pane stays mounted while the page is closed.
  useEffect(() => {
    if (!fileId) return
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !useAppStore.getState().scheduledOpen || document.querySelector('[role="dialog"], [role="menu"]')) return
      event.preventDefault()
      event.stopPropagation()
      setFileId(null)
    }
    window.addEventListener('keydown', key, true)
    return () => window.removeEventListener('keydown', key, true)
  }, [fileId])

  return (
    <>
      <PaneBar row={row} run={run} tabs={files.length ? (
        <div className="mail-tabs" role="tablist" aria-label={row.name}>
          <button type="button" role="tab" className="mail-tab" aria-selected={!file} onClick={() => setFileId(null)}><AutomationIcon item={row.item} name={row.name} size={14} />Run</button>
          {files.map((entry) => {
            const Icon = fileIcon(entry.path)
            return (
              <span key={entry.fileId} className="mail-tab" data-selected={entry === file || undefined}>
                <button type="button" role="tab" aria-selected={entry === file} title={entry.path} onClick={() => setFileId(entry.fileId)}><Icon size={14} aria-hidden="true" /><span>{entry.name}</span></button>
                <button type="button" className="mail-tab-close" title="Close" aria-label={`Close ${entry.name}`} onClick={() => closeFile(entry.fileId)}><X size={12} aria-hidden="true" /></button>
              </span>
            )
          })}
        </div>
      ) : undefined} />
      {file ? <div className="mail-file-view" data-testid="mail-file-view"><HandedFileTab key={file.fileId} file={file} /></div> : (
        <div className="mail-scroll">
          <article className="mail-read" data-testid="mail-run" data-run-id={run?.id}>
            <Head row={row} run={run} />
            {run ? <RunBody key={run.id} row={row} run={run} onFile={openFile} /> : null}
          </article>
        </div>
      )}
    </>
  )
}

/** The pane's bar: on to the run's thread, Run now and the rest in the menu. With a file open it holds the tabs. */
export function PaneBar({ row, run, tabs, go }: { row: MailRow; run?: InboxRun; tabs?: ReactNode; go?: { label: string; open: () => void } }) {
  const { item } = row
  // A thread the run started for itself carries the automation's own name: it is "its thread".
  const threadName = useAppStore((state) => (run?.threadId ? state.threads.find((thread) => thread.id === run.threadId)?.name : undefined))?.replace(/^Scheduled: .*/, '')
  const tuning = useInboxStore((state) => state.inbox?.tuning)
  const place = go ?? (run && (run.threadId || run.botId) ? { label: `Continue in ${runBotName(run, item) ?? (threadName || 'its thread')}`, open: () => void continueRun(run) } : undefined)
  const offline = Boolean(item?.computer.offline)
  const why = offline ? { title: `${item!.computer.name} is offline` } : {}
  const live = row.runs.some((entry) => isLiveRunState(entry.state))
  const noted = (kind: 'noisy' | 'missed') => Boolean(run && tuning?.some((note) => note.runId === run.id && note.kind === kind))
  const tell = (kind: 'noisy' | 'missed', label: string): RowMenuItem => ({
    label, testId: `mail-${kind}`, onSelect: () => void calibrateRun(run!.id, kind), ...(noted(kind) ? { detail: 'Noted. Press to take it back' } : {})
  })
  const start = item && !item.draft ? { disabled: offline || live, ...why, onSelect: () => void runNow(item.id) } : undefined
  const menu: RowMenuItem[] = [
    ...(start && tabs ? [{ label: 'Run now', testId: 'mail-menu-run', ...start }] : []),
    ...(run && asks(run) && run.endedAt ? [{ label: 'Mark as answered', testId: 'mail-close-question', onSelect: () => void closeQuestion(run.id) }] : []),
    ...(item && !item.draft ? [
      { label: 'Edit', testId: 'mail-edit', disabled: offline, ...why, onSelect: () => openEdit(item.id) },
      { label: item.paused ? 'Resume' : 'Pause', testId: 'mail-pause', disabled: offline, ...why, onSelect: () => void togglePause(item) }
    ] : []),
    ...(run?.endedAt ? [tell('noisy', 'Tell me less'), tell('missed', 'Tell me more')] : [])
  ]
  return (
    <div className="mail-bar">
      {tabs}
      {place ? tabs
        ? <button type="button" className="mail-icon-btn" title={place.label} aria-label={place.label} onClick={place.open}><MessageSquare size={15} aria-hidden="true" /></button>
        : <button type="button" className="mail-btn mail-go" data-testid="mail-continue" title={place.label} onClick={place.open}><MessageSquare size={15} aria-hidden="true" /><span>{place.label}</span></button>
        : null}
      <span className="mail-spacer" />
      {start && !tabs ? <button type="button" className="mail-icon-btn" data-testid="mail-run-now" title={why.title ?? (live ? 'It is running' : 'Run now')} aria-label={`Run ${row.name} now`} disabled={start.disabled} onClick={start.onSelect}><Play size={15} aria-hidden="true" /></button> : null}
      {menu.length ? <RowMenu label={`More for ${row.name}`} buttonClassName="mail-icon-btn" iconSize={15} items={menu} /> : null}
    </div>
  )
}

function Head({ row, run }: { row: MailRow; run: InboxRun | undefined }) {
  const now = new Date()
  const { item } = row
  const next = item && nextText(item, now)
  const about = item ? [item.paused ? `Paused${item.pausedReason ? `: ${item.pausedReason}` : ''}` : '', rowSentence(item, now), run?.computer ? `on ${run.computer.name}` : ''].filter(Boolean).join(', ') : 'Won’t run again'
  return (
    <header className="mail-from">
      <span className="mail-from-icon"><AutomationIcon item={item} name={row.name} size={20} /></span>
      <div>
        <h2>{row.name}</h2>
        <span className="mail-about" title={next && `Next ${next}`}>{about}{!run && next ? `. Next ${next}` : ''}</span>
      </div>
      {run ? <time dateTime={run.startedAt}>{run.endedAt ? runTime(run.startedAt, now, 'Today') : 'Now'}</time> : null}
    </header>
  )
}

function RunBody({ row, run, onFile }: { row: MailRow; run: InboxRun; onFile: (file: HandedFileTarget) => void }) {
  const mark = markOf(run)
  // The step it is on stands in the checklist.
  const line = mark === 'run' ? 'Working' : runLine(run)
  const steps = shownSteps(run)
  const at = reached(steps)
  const answer = <RunAnswer run={run} onFile={onFile} />
  return (
    <>
      <div className="mail-result" data-mark={mark} data-testid="mail-result" role="status"><Mark mark={mark} size={16} /><span title={line}>{line}</span></div>
      {mark === 'ask' ? <Question run={run} /> : null}
      {mark === 'bad' && run.id === row.runs[0]?.id && row.item ? (
        <div className="mail-acts"><button type="button" className="mail-btn" disabled={row.item.computer.offline} onClick={() => void runNow(row.id)}><Repeat size={14} aria-hidden="true" />Run again</button></div>
      ) : null}
      {steps.length ? (
        <ol className="mail-steps" aria-label="Steps" data-testid="mail-steps">
          {steps.map((step, index) => (
            <li key={index} data-state={step.state}>
              <StepDot state={step.state} />
              <span className="mail-step-text">{step.text}</span>
              {step.at ? <time dateTime={step.at}>{clock(step.at)}</time> : null}
              {index === at ? answer : null}
            </li>
          ))}
        </ol>
      ) : <div className="mail-said">{answer}</div>}
      <Runs row={row} run={run} />
    </>
  )
}

const STEP_WORDS: Record<ShownStep['state'], string> = { todo: 'To do', doing: 'Doing it now', done: 'Done', failed: 'Went wrong', ask: 'Waiting for you' }

function StepDot({ state }: { state: ShownStep['state'] }) {
  return (
    <span className="mail-dot" role="img" aria-label={STEP_WORDS[state]}>
      {state === 'done' ? <Check size={12} strokeWidth={2.6} aria-hidden="true" />
        : state === 'failed' ? <X size={12} strokeWidth={2.6} aria-hidden="true" />
          : state === 'doing' ? <Loader2 size={18} className="spin" aria-hidden="true" />
            : state === 'ask' ? <b aria-hidden="true">?</b> : null}
    </span>
  )
}

/** The answers it suggests, each sent to its thread as the person's message; without any, the way there. */
function Question({ run }: { run: InboxRun }) {
  const runs = useInboxStore((state) => state.inbox?.runs)
  const [sent, setSent] = useState<string | null>(null)
  if (!run.threadId) return null
  const answers = answersOf(run, runs ?? [])
  if (!answers.length) {
    return <div className="mail-acts"><button type="button" className="mail-btn mail-main" data-testid="mail-answer-there" onClick={() => void continueRun(run)}><MessageQuestion size={14} aria-hidden="true" />Answer</button></div>
  }
  return (
    <div className="mail-acts" role="group" aria-label="Answer">
      {answers.map((option, index) => (
        <button key={option} type="button" className={`mail-btn ${index ? 'mail-plain' : 'mail-main'}`} data-testid="mail-option" disabled={sent !== null} aria-busy={sent === option || undefined}
          onClick={() => { setSent(option); void answerRun(run, option).finally(() => setSent(null)) }}>
          {option}
        </button>
      ))}
    </div>
  )
}

/** Its runs, newest first: when, and what came of it. One shows in place of the run above; one going on that is above already is left out. */
function Runs({ row, run }: { row: MailRow; run: InboxRun }) {
  const [limit, setLimit] = useState(RUNS_SHOWN)
  if (row.runs.length < 2) return null
  const now = new Date()
  const runs = row.runs.filter((entry) => entry.endedAt || entry.id !== run.id)
  return (
    <section className="mail-runs" aria-label="Runs">
      <h3 className="mail-heading"><History size={15} aria-hidden="true" />Runs</h3>
      {runs.slice(0, limit).map((entry) => (
        <button key={entry.id} type="button" className="mail-run" data-testid="mail-run-row" aria-current={entry.id === run.id || undefined} onClick={() => openAutomation(row.id, entry.id)}>
          <time dateTime={entry.startedAt}>{entry.endedAt ? runTime(entry.startedAt, now) : 'Now'}</time>
          <Mark mark={markOf(entry)} />
          <span>{runLine(entry)}</span>
          {entry.files ? <Paperclip size={13} aria-label="Has files" /> : null}
        </button>
      ))}
      {runs.length > limit ? <button type="button" className="mail-link" onClick={() => setLimit(limit + RUNS_MORE)}>Show more</button> : null}
    </section>
  )
}
