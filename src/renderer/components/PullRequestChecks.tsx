import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PullRequestCheckLog, PullRequestDetail } from '../../shared/pullRequests'
import { ipcErrorLine } from '../lib/errorText'
import { ChevronDown, ChevronRight, CircleCheck, CircleMinus, CircleX, Clock, ExternalLink, RefreshCw } from '../lib/icons'
import { checkLog } from '../lib/pullRequestAsks'
import { AskMenu } from './PullRequestAsk'
import { openExternalUrl } from './PullRequestMarkdown'
import { LimitedList, Section } from './PullRequestPanelParts'
import type { PageActions } from './PullRequestPickers'
import { useKept } from './pullRequestPanelMemory'
import { checkNeedsAttention, checkStateText, checkSummary, logPieces } from './pullRequestPanelLogic'
import { pullRequestCheckRows, type PullRequestCheckRow, type PullRequestCheckRowTone } from './sideCard/gitSectionLogic'
import { Spinner } from './ui/Spinner'

/** The checks of a pull request: the end of a failed one's log in place, and what can be done about it. */

const CHECK_ICONS = { failing: CircleX, waiting: Clock, passing: CircleCheck, skipped: CircleMinus }

function CheckIcon({ tone }: { tone: PullRequestCheckRowTone }) {
  if (tone === 'pending') return <Spinner size={14} className="pr-check-icon" />
  const Icon = CHECK_ICONS[tone]
  return <Icon size={14} strokeWidth={1.8} aria-hidden="true" className="pr-check-icon" data-tone={tone} />
}

/** The last lines of the log, read when they are first shown. */
function CheckLog({ row, actions }: { row: PullRequestCheckRow; actions: PageActions }) {
  const [log, setLog] = useState<PullRequestCheckLog | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tries, setTries] = useState(0)
  const box = useRef<HTMLPreElement>(null)
  const { target } = actions
  const job = row.check.job!
  const at = JSON.stringify([target.host, target.nameWithOwner, target.threadId, target.projectId])
  useEffect(() => {
    let current = true
    setError(null)
    checkLog(target, job).then((read) => { if (current) setLog(read) }, (reason: unknown) => { if (current) setError(ipcErrorLine(reason) || 'The log could not be read.') })
    return () => { current = false }
  }, [at, job, tries])
  // Why it failed is at the end.
  useLayoutEffect(() => { if (box.current) box.current.scrollTop = box.current.scrollHeight }, [log])
  const why = error ?? log?.none
  return (
    <div className="pr-check-log">
      <div className="pr-check-log-head">
        <span className="pr-check-log-step">{log?.step ?? (log || error ? 'Log' : 'Reading the log…')}</span>
        {why && <button type="button" className="pr-panel-action" onClick={() => { setLog(null); setTries(tries + 1) }}>Try again</button>}
        {row.url && (
          <button type="button" className="pr-remark-tool" title="Open the whole log on GitHub" aria-label="Open the whole log on GitHub" onClick={() => openExternalUrl(row.url!)}>
            <ExternalLink size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        )}
      </div>
      {why && <p className="pr-check-log-none" role="status">{why}</p>}
      {log && log.lines.length > 0 && (
        <pre ref={box} className="scrollbar-ultra-thin" tabIndex={0} aria-label={`The end of the log of ${row.name}`}>
          {log.truncated && <span className="pr-check-log-cut">Earlier lines are on GitHub{'\n'}</span>}
          {log.lines.map((line, index) => (
            <span key={index}>{logPieces(line).map((piece, at) => (piece.bad ? <span key={at} className="pr-check-log-bad">{piece.text}</span> : piece.text))}{'\n'}</span>
          ))}
        </pre>
      )}
    </div>
  )
}

function CheckRow({ row, actions, canRerun }: { row: PullRequestCheckRow; actions: PageActions | null; canRerun: boolean }) {
  const { check, name, tone, url, workflow } = row
  const title = workflow ? `${workflow} / ${name}` : name
  const [open, setOpen] = useKept(`check:${workflow ?? ''}/${name}`, false)
  const readable = tone === 'failing' && check.job !== undefined && actions !== null
  const inner = (
    <>
      <CheckIcon tone={tone} />
      <span className="pr-panel-check-name">{name}</span>
      <span className="pr-panel-check-state">{checkStateText(check, row.label)}</span>
    </>
  )
  const Chevron = open ? ChevronDown : ChevronRight
  return (
    <li className="pr-panel-check" data-tone={tone}>
      <div className="pr-check-line">
        {readable ? (
          <button type="button" className="pr-panel-check-open" title={title} aria-expanded={open} onClick={() => setOpen(!open)}>
            {inner}
          </button>
        ) : url ? (
          <button type="button" className="pr-panel-check-open" title={`Open ${title}`} onClick={() => openExternalUrl(url)}>{inner}</button>
        ) : (
          <span className="pr-panel-check-open" data-static="true" title={title}>{inner}</span>
        )}
        {tone === 'failing' && (
          <span className="pr-check-tools">
            <AskMenu subject={{ type: 'check', check }} />
            {canRerun && check.job && (
              <button type="button" className="pr-remark-tool" title="Run this check again" aria-label={`Run ${name} again`} onClick={() => void actions?.change({ type: 'rerun', what: 'job', ids: [check.job!] })}>
                <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            {/* The row opens it too; this is where one looks for it. */}
            {readable && <button type="button" className="pr-remark-tool" tabIndex={-1} aria-hidden="true" onClick={() => setOpen(!open)}><Chevron size={14} strokeWidth={2} /></button>}
          </span>
        )}
      </div>
      {readable && open && <CheckLog key={check.job} row={row} actions={actions} />}
    </li>
  )
}

/** Runs that GitHub holds back, as the change comes from someone new to the repository; a person who may lets them start. */
function WaitingRuns({ runs, actions }: { runs: ReadonlyArray<{ id: string; name: string }>; actions: PageActions | null }) {
  const names = runs.map(({ name }) => name).filter(Boolean).join(', ')
  return (
    <li className="pr-panel-check" data-tone="waiting" data-mousse-decision={actions ? '' : undefined}>
      <div className="pr-check-line">
        <span className="pr-panel-check-open" data-static="true" title={names}>
          <CheckIcon tone="waiting" />
          <span className="pr-panel-check-name">{names || (runs.length === 1 ? 'A workflow' : `${runs.length} workflows`)}</span>
          <span className="pr-panel-check-state">{runs.length === 1 ? 'waits' : 'wait'} for approval to run</span>
        </span>
        {actions && (
          <span className="pr-check-tools">
            <button type="button" className="pr-panel-action" onClick={() => void actions.change({ type: 'approve-runs', ids: runs.map(({ id }) => id) })}>Approve and run</button>
          </span>
        )}
      </div>
    </li>
  )
}

/** Checks: how many failed, wait, run and passed in the title; under it the ones that need a look, then one line for the rest. */
export function ChecksSection({ detail, actions }: { detail: PullRequestDetail; actions: PageActions | null }) {
  const rows = useMemo(() => pullRequestCheckRows(detail.checkRuns), [detail.checkRuns])
  const [quietShown, setQuietShown] = useKept('checks', false)
  const waiting = detail.activity?.waitingRuns ?? []
  if (rows.length === 0 && waiting.length === 0) return <section className="pr-panel-section" aria-label="Checks"><h3 className="pr-panel-section-title">No checks</h3></section>
  const canWrite = detail.state === 'open' && detail.activity?.canWrite === true
  const attention = rows.filter((row) => checkNeedsAttention(row.tone))
  const quiet = rows.filter((row) => !checkNeedsAttention(row.tone))
  const failedRuns = [...new Set(attention.flatMap(({ tone, check }) => (tone === 'failing' && check.run ? check.run : [])))]
  const list = (name: string, items: typeof rows) => (
    <LimitedList
      name={name}
      items={items}
      noun={{ one: 'check', many: 'checks' }}
      className="pr-panel-checks"
      label="Checks"
      render={(row) => <CheckRow key={`${row.workflow ?? ''}\u0000${row.name}`} row={row} actions={actions} canRerun={canWrite} />}
    />
  )
  const Chevron = quietShown ? ChevronDown : ChevronRight
  return (
    <Section
      title="Checks"
      fold="checks"
      count={<CheckSummary rows={rows} />}
      tools={actions && canWrite && failedRuns.length > 0 && (
        <button type="button" className="pr-remark-do pr-checks-rerun" onClick={() => void actions.change({ type: 'rerun', what: 'failed-jobs', ids: failedRuns })}>
          <RefreshCw size={14} strokeWidth={1.8} aria-hidden="true" />Re-run failed
        </button>
      )}
    >
      {waiting.length > 0 && <ul className="pr-panel-checks" aria-label="Waiting for approval"><WaitingRuns runs={waiting} actions={canWrite ? actions : null} /></ul>}
      {attention.length > 0 && list('checks', attention)}
      {quiet.length > 0 && (
        <button type="button" className="pr-panel-check-open pr-panel-check-rest" aria-expanded={quietShown} onClick={() => setQuietShown(!quietShown)}>
          <CheckIcon tone={quiet.some((row) => row.tone === 'passing') ? 'passing' : 'skipped'} />
          <span className="pr-panel-check-name">{checkSummary(quiet).map((part) => part.text).join(', ')}</span>
          <Chevron size={14} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
      {quietShown && quiet.length > 0 && list('checks:quiet', quiet)}
    </Section>
  )
}

function CheckSummary({ rows }: { rows: readonly PullRequestCheckRow[] }) {
  return (
    <span className="pr-panel-check-summary">
      {checkSummary(rows).map((part) => (
        <span key={part.tone} className="pr-panel-check-count" data-tone={part.tone}>{part.text}</span>
      ))}
    </span>
  )
}
