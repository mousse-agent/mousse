// The strip above a run's thread while the Automations inbox shows it: the automation's name, its level (or Resolved),
// schedule, bot and PR, primary Resolve / Done and Run now actions, a labeled Tune & manage menu, and an inline run
// switcher when the automation has multiple runs in the inbox.
import { useMemo } from 'react'
import type { AutomationItem } from '../../../../shared/automations'
import { canResolveRun, resolvedRun, type InboxRun, type TuningNote } from '../../../../shared/automationInbox'
import { Check, ExternalLink, GitMerge, Play, Undo2 } from '../../../lib/icons'
import { errorText } from '../../../lib/errorText'
import { createPersonalBotsClient } from '../../../services/personalBotsClient'
import { useAppStore } from '../../../stores/appStore'
import { clearViewedPullRequest } from '../../../stores/pullRequestStore'
import { RowMenu, type RowMenuItem } from '../../integrations/RowMenu'
import { requestPanelMerge } from '../../pullRequestPanelRequests'
import { whenColumn } from './ManageTable'
import { automationsById, runTime } from './inboxModel'
import { AssigneeChip, botNameOf, LEVEL_VIEW, PrChip, RunIcon, usePrChecks } from './RunParts'
import {
  calibrateRun, openEdit, openRun, refreshInbox, resolveRun, runAutomationNow, setInboxFilter, undoResolve, useInboxStore
} from './inboxStore'

const MAX_SWITCHER_RUNS = 8

function openPullRequestPanel(): void {
  clearViewedPullRequest()
  useAppStore.getState().openSurfaceKind('pullRequest')
}

export function RunStrip() {
  const openRunId = useInboxStore((s) => s.openRunId)
  const inbox = useInboxStore((s) => s.inbox)
  const index = useInboxStore((s) => s.index)
  const run = inbox?.runs.find((entry) => entry.id === openRunId)
  const automations = useMemo(() => automationsById(index?.items), [index])
  const jobRuns = useMemo(
    () => (run && inbox ? inbox.runs.filter((entry) => entry.jobId === run.jobId) : []),
    [run, inbox]
  )
  if (!run) return null
  return <Strip run={run} jobRuns={jobRuns} automation={automations.get(run.jobId)} tuning={inbox?.tuning ?? []} undoRunId={inbox?.undo?.runId} />
}

function Strip({ run, jobRuns, automation, tuning, undoRunId }: {
  run: InboxRun
  jobRuns: readonly InboxRun[]
  automation: AutomationItem | undefined
  tuning: readonly TuningNote[]
  undoRunId?: string
}) {
  const checks = usePrChecks(run.threadId, run.pr)
  const resolved = resolvedRun(run)
  const resolvable = canResolveRun(run)
  const ended = run.state === 'done' || run.state === 'failed'
  const level = ended ? (run.level ? LEVEL_VIEW[run.level] : run.state === 'failed' ? undefined : LEVEL_VIEW.none) : undefined
  const noisy = tuning.some((note) => note.runId === run.id && note.kind === 'noisy')
  const missed = tuning.some((note) => note.runId === run.id && note.kind === 'missed')
  const bot = botNameOf(run, automation)
  const name = automation?.name ?? run.jobName
  const now = new Date()
  const scheduleText = automation ? whenColumn(automation, now) : ''
  const offline = Boolean(automation?.computer.offline)
  const blocked = offline && automation ? `${automation.computer.name} is offline` : undefined

  const togglePause = () => {
    if (!automation || offline) return
    const work = async () => {
      if (automation.paused) {
        if (automation.pausedBy === 'bot' && automation.link.kind === 'job' && automation.link.botId) {
          await createPersonalBotsClient(window.mousse.platformRequest).resume(automation.link.botId)
        } else {
          await window.mousse.scheduled.resume(automation.id)
        }
      } else {
        await window.mousse.scheduled.pause(automation.id)
      }
    }
    void work()
      .catch((cause) => useInboxStore.setState({ actionError: errorText(cause) }))
      .finally(() => { void refreshInbox() })
  }

  const menuItems: RowMenuItem[] = []
  if (ended) {
    menuItems.push(
      {
        label: noisy ? 'Remove "Too noisy" note' : 'Too noisy',
        detail: noisy ? 'Noted in Tuning · click to take back' : 'Report runs like this lower',
        testId: 'inbox-too-noisy',
        onSelect: () => void calibrateRun(run.id, 'noisy')
      },
      {
        label: missed ? 'Remove "Should have told me" note' : 'Should have told me',
        detail: missed ? 'Noted in Tuning · click to take back' : 'Report runs like this higher',
        testId: 'inbox-should-tell',
        onSelect: () => void calibrateRun(run.id, 'missed')
      }
    )
  }
  if (automation) {
    menuItems.push(
      {
        label: 'Edit details',
        testId: 'inbox-strip-edit',
        disabled: offline,
        ...(blocked ? { title: blocked } : {}),
        onSelect: () => openEdit(automation.id)
      },
      {
        label: automation.paused ? 'Resume automation' : 'Pause automation',
        testId: 'inbox-strip-pause',
        disabled: offline,
        ...(blocked ? { title: blocked } : {}),
        onSelect: togglePause
      }
    )
  }
  if (jobRuns.length > 1) {
    menuItems.push({
      label: `All runs (${jobRuns.length})`,
      testId: 'inbox-strip-all-runs',
      onSelect: () => setInboxFilter({ automationId: run.jobId })
    })
  }

  // Show the newest runs in the inline switcher, keeping the currently open run visible if it is older.
  const switcherRuns = useMemo(() => {
    if (jobRuns.length <= 1) return []
    const head = jobRuns.slice(0, MAX_SWITCHER_RUNS)
    if (head.some((entry) => entry.id === run.id)) return head
    return [...head.slice(0, MAX_SWITCHER_RUNS - 1), run]
  }, [jobRuns, run])

  return (
    <div className="inbox-strip-wrap" data-testid="inbox-strip" data-run-id={run.id}>
      <div className="inbox-strip">
        <div className="inbox-strip-main">
          <button
            type="button"
            className="inbox-strip-name"
            title={`Show all runs of ${name}`}
            onClick={() => setInboxFilter({ automationId: run.jobId })}
          >
            {name}
          </button>
          <div className="inbox-strip-meta">
            {!ended || run.state === 'failed' ? <span className="inbox-strip-state"><RunIcon run={run} automation={automation} /></span> : null}
            {resolved ? (
              <span className="inbox-level" data-level="resolved" title="Resolved"><Check size={12} strokeWidth={2} aria-hidden="true" /><span>Resolved</span></span>
            ) : level ? (
              <span className="inbox-level" data-level={run.level ?? 'none'} data-testid="inbox-strip-level" title={run.summary ?? level.label}>{level.icon}<span>{level.label}</span></span>
            ) : null}
            {scheduleText ? <span className="inbox-strip-schedule" title={scheduleText}>{scheduleText}</span> : null}
            {automation?.paused ? <span className="inbox-chip inbox-strip-paused">Paused</span> : null}
            {bot ? <AssigneeChip name={bot} /> : null}
            {run.pr ? (
              <span className="inbox-strip-pr">
                <PrChip number={run.pr.number} checks={checks} />
                <button type="button" className="inbox-icon-btn small" data-testid="inbox-open-pr" title={`Open PR #${run.pr.number}`} aria-label={`Open PR #${run.pr.number}`} onClick={openPullRequestPanel}><ExternalLink size={13} strokeWidth={1.8} /></button>
                {checks !== 'merged' && checks !== 'closed' ? (
                  <button
                    type="button"
                    className="inbox-icon-btn small"
                    data-testid="inbox-merge-pr"
                    title={checks === 'pass' ? `Merge #${run.pr.number}…` : `Merge #${run.pr.number} · checks must pass first`}
                    aria-label={`Merge PR #${run.pr.number}`}
                    disabled={checks !== 'pass'}
                    onClick={() => {
                      if (run.threadId && run.pr) requestPanelMerge(run.threadId, run.pr.number)
                      openPullRequestPanel()
                    }}
                  ><GitMerge size={13} strokeWidth={1.8} /></button>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>
        <div className="inbox-strip-actions">
          {resolvable ? (
            <button type="button" className="inbox-resolve-btn" data-testid="inbox-resolve" title="Mark done · e" aria-label="Mark done" onClick={() => void resolveRun(run.id)}>
              <Check size={13} strokeWidth={2.2} aria-hidden="true" />
              <span>Done</span>
            </button>
          ) : resolved && undoRunId === run.id ? (
            <button type="button" className="inbox-text-btn" data-testid="inbox-undo-resolve" title="Undo resolve · u" aria-label="Undo resolve" onClick={() => void undoResolve()}>
              <Undo2 size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>Undo</span>
            </button>
          ) : null}
          {automation ? (
            <button
              type="button"
              className="inbox-icon-btn"
              data-testid="inbox-strip-run-now"
              title={blocked ?? 'Run now'}
              aria-label={`Run ${name} now`}
              disabled={offline}
              onClick={() => void runAutomationNow(automation.id)}
            >
              <Play size={13} strokeWidth={1.9} />
            </button>
          ) : null}
          {menuItems.length > 0 ? (
            <RowMenu label={`More actions for ${name}`} buttonClassName="inbox-icon-btn" items={menuItems} />
          ) : null}
        </div>
      </div>
      {switcherRuns.length > 1 ? (
        <div className="inbox-run-switcher" data-testid="inbox-run-switcher" role="navigation" aria-label="Runs of this automation">
          <span className="inbox-run-switcher-label">Runs</span>
          {switcherRuns.map((entry, idx) => {
            const active = entry.id === run.id
            const time = runTime(entry.startedAt, now, entry.state === 'running')
            const text = idx === 0 && jobRuns[0]?.id === entry.id ? `Latest · ${time}` : time
            return (
              <button
                key={entry.id}
                type="button"
                className="inbox-run-pill"
                data-active={active || undefined}
                aria-current={active ? 'true' : undefined}
                title={entry.summary ?? entry.error ?? text}
                onClick={() => openRun(entry)}
              >
                {text}
              </button>
            )
          })}
          {jobRuns.length > switcherRuns.length ? (
            <button
              type="button"
              className="inbox-run-pill is-more"
              onClick={() => setInboxFilter({ automationId: run.jobId })}
            >
              All ({jobRuns.length})
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
