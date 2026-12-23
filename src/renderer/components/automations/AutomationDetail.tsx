import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, X } from '../../lib/icons'
import { findListedModel, modelLabel } from '../../../shared/modelChoice'
import type { ModelPick } from '../../../shared/modelSelection'
import { listingServes } from '../../../shared/providerInstances'
import { resolveModelChoice } from '../../lib/modelChoice'
import { describePermissionMode, narrowPermissionMode, PERMISSION_MODES, isStricter, type PermissionMode } from '../../../shared/permissionMode'
import { TELL_ME_LABELS, type AutomationItem, type AutomationRun } from '../../../shared/automations'
import { TELL_ME_VALUES, type ScheduledJob, type TellMe } from '../../../shared/types'
import { parseSimpleCron, WEEKDAY_NAMES } from '../../../shared/scheduleLabel'
import { Select, type SelectOption } from '../ui/Select'
import { RowMenu, type RowMenuItem } from '../integrations/RowMenu'
import {
  cronFormOf,
  cronOfForm,
  cronParts,
  heldPermissionMode,
  isUnchanged,
  loweredPermission,
  patchOf,
  scheduleOf,
  showsWorkspace,
  validateDraft,
  workspaceChoices,
  type CronForm,
  type DraftField,
  type JobDraft,
  type ScheduledCatalog,
  type WorkspaceKind
} from '../scheduled/jobDraft'
import { describeScheduleLong, errorText, nameFromPrompt, scheduleCode, WEEKDAY_OPTIONS } from '../scheduled/scheduledLabels'
import { ownedWhenText, skippedDates, whenText, zoneName } from './automationTime'
import { missedText, runText } from './automationList'
import { projectsOn, type ComputerChoice } from './computerChoice'
import { isWorkflowPrompt } from '../../../shared/jobPermissionEdit'
import { SettingsModelPicker } from '../settings/SettingsModelPicker'
import { severalEntries } from '../bots/BotRunsOn'
import { BotFaceStill } from '../bots/face/BotFace'
import { DeliveryLog, RequestFields, RequestSetup, type RequestApi } from './RequestTrigger'
import { eventNouns, THREAD_EVENT_CHOICES, THREAD_EVENT_MIN_GAP_MS, threadEventChoice, threadEventText } from '../../../shared/threadEvents'
import type { ScheduledEventLogEntry, ThreadEventKind } from '../../../shared/types'

/** The custom schedule builder's choices. Daily and Weekly are plain forms that save as cron. */
type BuilderKind = 'interval' | 'daily' | 'weekly' | 'cron' | 'once' | 'manual'

const BUILDER_KINDS: Array<{ value: BuilderKind; label: string }> = [
  { value: 'interval', label: 'Every…' },
  { value: 'daily', label: 'Daily' },
  { value: 'weekly', label: 'Weekly' },
  { value: 'cron', label: 'Cron' },
  { value: 'once', label: 'Once' },
  { value: 'manual', label: 'On demand' }
]
/** A schedule the bot added itself repeats: Once and On demand are for a bot automation you added. */
const REPEATING_BUILDER_KINDS = BUILDER_KINDS.filter((option) => option.value !== 'once' && option.value !== 'manual')

/**
 * Why a bot's automation can't keep this When, by field; empty when it can. One you added runs on any When; one the bot
 * added itself repeats. Its interval follows every job's (at least a minute).
 */
export function botScheduleErrors(draft: JobDraft, createdBy: 'owner' | 'bot' = 'owner'): Partial<Record<DraftField, string>> {
  if (createdBy === 'bot' && (draft.scheduleKind === 'once' || draft.scheduleKind === 'manual')) return { schedule: 'A schedule the bot added repeats. For one run, ask it in its chat.' }
  return {}
}

export const PROJECT_WORKSPACE_WARNING =
  'The run works in your own checkout, unattended, with no checkpoints or undo. For a Git project, a new worktree per run is safer.'

/** Fields that live behind More: a problem in one opens it. */
const MORE_FIELDS = new Set<DraftField>(['name', 'worktreePath', 'workspace'])
const BUILDER_FIELDS = new Set<DraftField>(['minutes', 'expr', 'runAt', 'schedule'])
const RECENT_RUNS = 5

/** One line of a thread-event automation's log in "(why?)": "review · held until 14:10". */
export function eventLogText(entry: ScheduledEventLogEntry, when: (iso: string) => string): string {
  const what = eventNouns(entry.kinds)
  switch (entry.outcome) {
    case 'started':
      return `${what} · ran`
    case 'held':
      return entry.until ? `${what} · held until ${when(entry.until)} (one run per ${THREAD_EVENT_MIN_GAP_MS / 60_000} minutes)` : `${what} · held`
    case 'own':
      return `${what} · ignored: ${entry.reason ?? 'its own run'}`
    case 'paused':
      return `${what} · ignored: paused`
  }
}

/**
 * The When row: "Every weekday at 9:00", "Every 30 minutes", "On request", "From the CLI · nightly", "When you run it".
 * With no clock, what else starts it says it: a request URL (or a draft that is to take requests), else its CLI name.
 */
export function whenSentence(draft: JobDraft, starts: Pick<ScheduledJob, 'cliName' | 'draft'> & { trigger?: ScheduledJob['trigger'] } = {}): string {
  const schedule = scheduleOf(draft)
  if (schedule.kind === 'manual') return manualWhen(starts)
  if (schedule.kind === 'interval') {
    const minutes = schedule.minutes ?? 0
    if (minutes === 60) return 'Every hour'
    if (minutes > 60 && minutes % 1440 === 0) return minutes === 1440 ? 'Every day' : `Every ${minutes / 1440} days`
    if (minutes > 60 && minutes % 60 === 0) return `Every ${minutes / 60} hours`
    return minutes === 1 ? 'Every minute' : `Every ${minutes} minutes`
  }
  if (schedule.kind === 'once') return describeScheduleLong(schedule)
  const cron = parseSimpleCron(schedule.expr)
  if (!cron) return 'On a custom schedule'
  if (cron.kind === 'minutes') return `Every ${cron.every} minutes`
  if (cron.kind === 'hours') return cron.every === 1 ? 'Every hour' : `Every ${cron.every} hours`
  const time = new Date(2000, 0, 3, cron.hour, cron.minute).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  const days = cron.days
  const day = days === 'all' || days.length === 7
    ? 'day'
    : days.join(',') === '1,2,3,4,5' ? 'weekday' : days.join(',') === '0,6' ? 'weekend day' : days.map((entry) => WEEKDAY_NAMES[entry]!.slice(0, days.length === 1 ? undefined : 3)).join(', ')
  return `Every ${day} at ${time}`
}

/** When, for an automation with no clock: on request, from the CLI, or when the person runs it. */
export function manualWhen(job: Pick<ScheduledJob, 'cliName' | 'draft'> & { trigger?: ScheduledJob['trigger'] }): string {
  if (job.trigger?.webhook || job.draft?.request) return 'On request'
  if (job.cliName) return `From the CLI · ${job.cliName}`
  return 'When you run it'
}

/** The glyph of a run in the Runs list. */
const RUN_GLYPH: Record<AutomationRun['state'], string> = {
  done: '✓', nothing_new: '·', incomplete: '◐', failed: '✕', queued: '◌', running: '◌', waiting: '◷'
}

/** One row of the form: a label on the left, its control on the right, and anything under the control (a builder, an error) below it. */
function FormRow({ label, htmlFor, labelId, field, testId, wide, extra, children }: {
  label: string
  htmlFor?: string
  labelId?: string
  field?: DraftField
  testId?: string
  /** The control takes the whole column (the task, keys, the request setup). */
  wide?: boolean
  extra?: ReactNode
  children: ReactNode
}) {
  return (
    <div className={`automation-form-row${wide ? ' wide' : ''}`} data-field={field} data-testid={testId}>
      {htmlFor ? <label className="automation-form-label" htmlFor={htmlFor} id={labelId}>{label}</label> : <span className="automation-form-label" id={labelId}>{label}</span>}
      <div className="automation-form-control">{children}</div>
      {extra ? <div className="automation-form-extra">{extra}</div> : null}
    </div>
  )
}

/**
 * An automation's detail: label-and-control rows (When, Who, Where, Task, May, Tell me, Next), More with the name,
 * thread, mode, keys and the request setup, one Save, then the runs. Saving sends only what changed. Escape and Back
 * go back. A bot's automation is the same record: its Who stays the bot, its May is the bot's grant, and only When,
 * the task, the name and Tell me change.
 */
export function AutomationDetail({
  job,
  item,
  initial,
  catalog,
  defaultName,
  profileId,
  viewerZone,
  computers = [],
  save,
  onBack,
  onRunNow,
  onPause,
  onResume,
  onDelete,
  requestApi,
  onResend,
  onKeep,
  onEvents,
  onKeys,
  onAddKey,
  onOpenThread,
  onOpenBot
}: {
  job: ScheduledJob
  item?: AutomationItem
  initial: JobDraft
  catalog: ScheduledCatalog
  /** The default agent's name. */
  defaultName: string
  profileId: string
  viewerZone: string
  /** This computer first, then the person's other computers; with two or more the sentence names the computer. */
  computers?: ComputerChoice[]
  save: (draft: JobDraft) => Promise<void>
  onBack: () => void
  onRunNow: () => void
  onPause: () => void
  onResume: () => void
  onDelete: () => void
  /** The Request trigger's daemon calls (set up, rotate, turn off, copy). */
  requestApi: RequestApi
  /** Resend: runs it again with a delivery's stored payload. */
  onResend: (occurrenceId: string) => void
  /** Keep: an agent-added automation loses only its end. */
  onKeep: () => void
  /** A thread-event automation: what on its pull request wakes it (saved at once). */
  onEvents?: (events: ThreadEventKind[]) => void
  /** Saved keys: the names it needs change at once; Add key opens the masked field (with a name, for that key). */
  onKeys?: (keys: string[]) => void
  onAddKey?: (name?: string) => void
  onOpenThread: (threadId: string) => void
  /** A bot's automation: opens the bot's chat, where its grant (its May) is shown. */
  onOpenBot?: (botId: string) => void
}) {
  const [draft, setDraft] = useState<JobDraft>(initial)
  const [builderOpen, setBuilderOpen] = useState(false)
  // A draft that waits for its request URL opens on it: that is what keeps Turn on off.
  const [moreOpen, setMoreOpen] = useState(Boolean(job.draft?.request && !job.trigger?.webhook && job.schedule.kind === 'manual'))
  const [whyOpen, setWhyOpen] = useState(false)
  const [allRuns, setAllRuns] = useState(false)
  const [cronForm, setCronForm] = useState<CronForm>(() => cronFormOf(initial.expr))
  const [attempted, setAttempted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const mounted = useRef(true)
  const ids = useId()
  const id = (field: string) => `${ids}-${field}`
  useEffect(() => () => { mounted.current = false }, [])

  const held = heldPermissionMode(draft, catalog, job)
  const choosingPermission = draft.permissionMode !== initial.permissionMode
  const bot = job.bot && item?.who.kind === 'bot' ? { id: job.bot.botId, name: item.who.name, look: item.who.look } : undefined
  const errors = useMemo(
    () => ({
      ...validateDraft(draft, { hasWebhook: Boolean(job.trigger?.webhook), requireName: true, ...(choosingPermission ? { held: held.mode } : {}) }),
      ...(job.bot ? botScheduleErrors(draft, job.bot.createdBy) : {})
    }),
    [draft, job, choosingPermission, held.mode]
  )
  const shown = attempted ? errors : {}
  const patch = (changes: Partial<JobDraft>) => { setDraft((current) => ({ ...current, ...changes })); setFailure(null) }
  const unchanged = isUnchanged(patchOf(initial, draft))
  const lowered = loweredPermission(draft, initial, catalog, job)
  const builderKind: BuilderKind = draft.scheduleKind === 'cron' ? cronForm : draft.scheduleKind
  const parts = cronParts(draft.expr)
  // A bot's row is paused too while its bot is (Resume then resumes the bot).
  const paused = job.state === 'paused' || item?.pausedBy === 'bot'
  const owner = item?.computer ?? { name: 'This computer', timeZone: viewerZone, local: true }
  // Another computer's automation: its own default agent and projects, edited there.
  const remoteNode = item?.computer.node
  // Keep and Resend run on the computer that owns it; one whose Mousse cannot take them from here says so instead.
  const needsUpdate = item?.computer.needsUpdateFor ?? []
  const keepBlocked = needsUpdate.includes('keep') ? `Update Mousse on ${owner.name} to use Keep from here` : undefined
  const resendBlocked = needsUpdate.includes('resend') ? `Update Mousse on ${owner.name} to resend from here` : undefined
  const manyComputers = computers.length > 1
  const now = new Date()
  // A thread-event automation's When is its pull request, not a clock.
  const wakesOn = job.trigger?.threadEvent
  const events = item?.threadEvent

  const chooseBuilderKind = (kind: BuilderKind) => {
    if (kind === 'daily' || kind === 'weekly') {
      setCronForm(kind)
      patch({ scheduleKind: 'cron', expr: cronOfForm(kind, parts.time, parts.day) })
      return
    }
    if (kind === 'cron') {
      setCronForm('cron')
      patch({ scheduleKind: 'cron' })
      return
    }
    patch({ scheduleKind: kind })
  }

  const submit = async () => {
    setAttempted(true)
    const problems = Object.keys(errors) as DraftField[]
    if (problems.length > 0) {
      if (problems.some((field) => MORE_FIELDS.has(field))) setMoreOpen(true)
      if (problems.some((field) => BUILDER_FIELDS.has(field))) setBuilderOpen(true)
      return
    }
    setBusy(true)
    setFailure(null)
    try {
      await save(draft)
    } catch (cause) {
      if (mounted.current) setFailure(errorText(cause))
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  const field = (name: DraftField) => ({
    'data-field': name,
    'aria-invalid': shown[name] ? true : undefined,
    'aria-describedby': shown[name] ? id(`${name}-error`) : undefined
  })
  const fieldError = (name: DraftField) =>
    shown[name] ? <p className="scheduled-field-error" id={id(`${name}-error`)} role="alert">{shown[name]}</p> : null

  // Where, in the sentence.
  const projectOptions: SelectOption[] = [
    { value: '', label: 'no project' },
    ...(manyComputers ? projectsOn(catalog.projects, remoteNode ?? '') : catalog.projects).map((project) => ({ value: project.id, label: project.name })),
    ...(draft.projectId && !catalog.projects.some((project) => project.id === draft.projectId) ? [{ value: draft.projectId, label: 'Removed project' }] : [])
  ]
  const projectThreads = catalog.threads.filter((thread) => !draft.projectId || thread.projectId === draft.projectId)
  const threadLocked = draft.workspaceKind === 'worktree' && draft.projectId !== ''
  const threadOptions: SelectOption[] = [
    { value: '', label: threadLocked ? 'The thread that owns the worktree' : 'A new thread each run' },
    ...(!threadLocked && draft.threadId && !projectThreads.some((thread) => thread.id === draft.threadId) ? [{ value: draft.threadId, label: 'Unknown thread' }] : []),
    ...projectThreads.map((thread) => ({ value: thread.id, label: thread.name }))
  ]
  // Who: the default agent, a model at a reasoning level, or a saved agent, in the app's model picker. A model the lists
  // no longer offer stays chosen until changed.
  const selection = draft.agentId ? null : draft.selection
  const listing = selection ? catalog.providers.find((provider) => listingServes(provider, selection)) : undefined
  const listedModel = selection && listing ? findListedModel(listing.models, selection.model) : undefined
  const selectionName = selection ? modelLabel(resolveModelChoice({ ...selection, provider: selection.llmProvider }, catalog.providers)) : ''
  // A saved agent an automation was made with before saved agents were removed keeps its name until it is changed.
  const savedAgentName = draft.agentId ? (draft.agentId === initial.agentId && item?.who.kind === 'saved_agent' ? item.who.name : 'Saved agent') : undefined
  const whoLabel = savedAgentName ?? (selection ? `${selectionName}${listedModel ? '' : ' (not available now)'}` : defaultName)
  const chooseModel = (llmProvider: string, pick: ModelPick, instanceId?: string) => {
    if (!instanceId) return
    const name = catalog.providers.find((provider) => listingServes(provider, { instanceId, llmProvider }))?.models.find((model) => model.id === pick.model)?.label
    patch({ agentId: '', selection: { instanceId, llmProvider, model: pick.model, ...(pick.effort ? { effort: pick.effort } : {}), ...(name ? { name } : {}) } })
  }

  // May: the effective mode a run gets, from what is chosen here, held to what the person holds.
  const workflow = isWorkflowPrompt(draft.prompt)
  const effectiveMay: PermissionMode = narrowPermissionMode(draft.permissionMode || undefined, job.permissionCeiling, held.mode)
  const mayOptions: SelectOption<PermissionMode>[] = PERMISSION_MODES.map((mode) => ({
    value: mode,
    label: describePermissionMode(mode),
    disabled: isStricter(held.mode, mode)
  }))
  const tellOptions: SelectOption<TellMe>[] = TELL_ME_VALUES.map((value) => ({ value, label: TELL_ME_LABELS[value] }))

  // Next and why.
  const savedSchedule = scheduleOf(draft)
  const scheduleChanged = Boolean(patchOf(initial, draft).schedule)
  const next = !scheduleChanged && !paused && job.nextRunAt ? job.nextRunAt : null
  const skipped = whyOpen ? skippedDates(savedSchedule, now) : []
  const code = scheduleCode(savedSchedule)

  const runs = item?.runs ?? []
  const shownRuns = runs.slice(0, allRuns ? runs.length : RECENT_RUNS)
  const creatorThread = job.createdBy ? catalog.threads.find((thread) => thread.id === job.createdBy!.threadId)?.name : undefined
  const workspaceShown = showsWorkspace(draft) || draft.workspaceKind === 'worktree'

  const menu: RowMenuItem[] = bot
    ? [
        ...(onOpenBot ? [{ label: 'Open bot chat', onSelect: () => onOpenBot(bot.id) }] : []),
        { label: 'Delete', danger: true, onSelect: onDelete }
      ]
    : [{ label: 'Delete', danger: true, onSelect: onDelete }]

  return (
    <form
      className="automation-detail"
      data-testid="automation-detail"
      data-job-id={job.id}
      aria-label={job.name}
      noValidate
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          event.stopPropagation()
          onBack()
        }
      }}
      onSubmit={(event) => { event.preventDefault(); void submit() }}
    >
      <div className="automation-detail-head">
        <button type="button" className="automations-back" onClick={onBack} aria-label="Back to Automations" title="Back">
          <ChevronLeft size={15} />
        </button>
        <h2 className="automation-detail-name">{draft.name.trim() || job.name}</h2>
        <div className="automation-detail-actions">
          <button type="button" className="settings-btn" onClick={onRunNow} disabled={Boolean(item?.active && item.active.state !== 'waiting')}>Run now</button>
          {paused
            ? <button type="button" className="settings-btn" onClick={onResume} data-testid="automation-detail-resume">Resume</button>
            : <button type="button" className="settings-btn" onClick={onPause} title="Pause…" data-testid="automation-detail-pause">Pause</button>}
          <RowMenu label={`More actions for ${job.name}`} items={menu} />
        </div>
      </div>

      <div className="automation-form" data-testid="automation-form">
        <FormRow label="When" labelId={id('when-label')} extra={builderOpen && !wakesOn ? (
          <div className="scheduled-builder automation-builder">
            <div className="scheduled-segmented" role="radiogroup" aria-label="When" {...field('schedule')}>
              {(job.bot?.createdBy === 'bot' ? REPEATING_BUILDER_KINDS : BUILDER_KINDS).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={builderKind === option.value}
                  tabIndex={builderKind === option.value ? 0 : -1}
                  className={`scheduled-segment${builderKind === option.value ? ' active' : ''}`}
                  onClick={() => chooseBuilderKind(option.value)}
                >
                  {option.label}
                </button>
              ))}
            </div>
            {fieldError('schedule')}
            {builderKind === 'interval' ? (
              <div className="scheduled-inline">
                <label className="scheduled-label" htmlFor={id('minutes')}>Minutes between runs</label>
                <input id={id('minutes')} className="scheduled-input narrow" inputMode="numeric" value={draft.minutes} {...field('minutes')} onChange={(event) => patch({ minutes: event.target.value })} />
              </div>
            ) : null}
            {fieldError('minutes')}
            {builderKind === 'daily' || builderKind === 'weekly' ? (
              <div className="scheduled-inline">
                {builderKind === 'weekly' ? (
                  <>
                    <label className="scheduled-label" htmlFor={id('day')}>Day</label>
                    <Select id={id('day')} className="scheduled-select narrow" value={parts.day} options={WEEKDAY_OPTIONS} onChange={(day) => patch({ expr: cronOfForm('weekly', parts.time, day) })} />
                  </>
                ) : null}
                <label className="scheduled-label" htmlFor={id('time')}>Time</label>
                <input id={id('time')} className="scheduled-input narrow" type="time" value={parts.time} onChange={(event) => patch({ expr: cronOfForm(builderKind, event.target.value, parts.day) })} />
              </div>
            ) : null}
            {builderKind === 'cron' ? (
              <div className="scheduled-inline">
                <label className="scheduled-label" htmlFor={id('expr')}>Cron</label>
                <input id={id('expr')} className="scheduled-input mono" placeholder="0 9 * * *" title="Minute, hour, day of month, month, day of week" {...field('expr')} value={draft.expr} onChange={(event) => patch({ expr: event.target.value })} />
              </div>
            ) : null}
            {fieldError('expr')}
            {builderKind === 'once' ? (
              <div className="scheduled-inline">
                <label className="scheduled-label" htmlFor={id('runAt')}>Run at</label>
                <input id={id('runAt')} className="scheduled-input narrow" type="datetime-local" value={draft.runAt} {...field('runAt')} onChange={(event) => patch({ runAt: event.target.value })} />
              </div>
            ) : null}
            {fieldError('runAt')}
          </div>
        ) : null}>
          {wakesOn ? (
            <Select
              ariaLabelledBy={id('when-label')}
              className="automation-field-select"
              value={threadEventChoice(wakesOn.events)}
              options={THREAD_EVENT_CHOICES.map((choice) => ({ value: choice.value, label: choice.label }))}
              disabled={!onEvents}
              title={`What on #${wakesOn.number} wakes it`}
              renderValue={() => <span data-testid="automation-when">{`When ${threadEventText(wakesOn.number, wakesOn.events)}`}</span>}
              onChange={(choice) => { const picked = THREAD_EVENT_CHOICES.find((entry) => entry.value === choice); if (picked) onEvents?.(picked.events) }}
            />
          ) : (
            <button
              type="button"
              className={`ui-select automation-field-select${builderOpen ? ' open' : ''}`}
              aria-labelledby={`${id('when-label')} ${id('when-value')}`}
              aria-expanded={builderOpen}
              onClick={() => setBuilderOpen((open) => !open)}
              data-testid="automation-when"
            >
              <span className="ui-select-value" id={id('when-value')}>{whenSentence(draft, job)}</span>
              <ChevronDown size={14} strokeWidth={2} className="ui-select-chevron" aria-hidden="true" />
            </button>
          )}
        </FormRow>

        <FormRow label="Who" labelId={id('who-label')}>
          {bot ? (
            <span className="automation-form-value" data-testid="automation-who" title={`${bot.name} does it, in its own way and with its own permissions`}>
              <span className="automation-bot-face" aria-hidden="true"><BotFaceStill look={bot.look} state="idle" size={16} view="head" /></span>
              {bot.name}
            </span>
          ) : workflow ? (
            <span className="automation-form-value" data-testid="automation-who" title="A workflow runs its own steps">{`${draft.prompt.trim().split(/\s+/)[0]} (workflow)`}</span>
          ) : remoteNode ? (
            <span className="automation-form-value" data-testid="automation-who" title={`Who does it is picked on ${owner.name}`}>{item?.who.name ?? whoLabel}</span>
          ) : (
            <span className="automation-who-picker" data-testid="automation-who">
              <SettingsModelPicker
                ariaLabel="Who"
                providers={catalog.providers}
                providerId={listedModel && listing ? listing.id : ''}
                instanceId={listedModel ? selection?.instanceId : undefined}
                modelId={listedModel?.id ?? ''}
                effort={listedModel ? selection?.effort : undefined}
                placeholder={whoLabel}
                title={listedModel ? undefined : whoLabel}
                entry={listedModel && listing && severalEntries(catalog.providers) ? listing.label : undefined}
                onSelect={chooseModel}
                // The default agent is the picker's no-model choice, at the right of its footer.
                clear={{ label: defaultName, title: 'Your default agent does it', active: !draft.agentId && !draft.selection, onClear: () => patch({ agentId: '', selection: null }) }}
              />
            </span>
          )}
        </FormRow>

        {bot ? null : (
          <FormRow label="Where" htmlFor={id('project')}>
            <Select
              id={id('project')}
              ariaLabel="Where"
              className="automation-field-select"
              value={draft.projectId}
              options={projectOptions}
              onChange={(projectId) => {
                const keep = catalog.threads.some((thread) => thread.id === draft.threadId && (!projectId || thread.projectId === projectId))
                patch({ projectId, ...(keep || draft.threadId === '' || draft.workspaceKind === 'worktree' ? {} : { threadId: '' }) })
              }}
            />
            {manyComputers ? <span className="automation-form-note" data-testid="automation-computer" title={`It is stored and run on ${owner.name}`}>{`on ${owner.name}`}</span> : null}
          </FormRow>
        )}

        <FormRow label="Task" htmlFor={id('prompt')} wide extra={
          <>
            {(job.trigger?.webhook || job.draft?.request) ? <RequestFields prompt={draft.prompt} promptRef={promptRef} onChange={(prompt) => patch({ prompt })} /> : null}
            {fieldError('prompt')}
          </>
        }>
          <textarea
            ref={promptRef}
            id={id('prompt')}
            className="scheduled-prompt"
            placeholder={bot ? `What should ${bot.name} do?` : 'What should the agent do?'}
            rows={3}
            value={draft.prompt}
            {...field('prompt')}
            onChange={(event) => patch({ prompt: event.target.value })}
          />
        </FormRow>

        <FormRow label="May" labelId={id('may-label')} field="permission" extra={
          <>
            {fieldError('permission')}
            {lowered ? <p className="scheduled-note warn" data-testid="permission-lowered">Saving lowers May to {describePermissionMode(lowered)}, the most you hold for the thread you chose.</p> : null}
          </>
        }>
          {bot ? (
            <span className="automation-form-value" data-testid="automation-may-bot" title={`What ${bot.name} may do is set by asking it, in its chat`}>
              {`${bot.name}'s grant `}
              {onOpenBot ? <button type="button" className="scheduled-link-btn" onClick={() => onOpenBot(bot.id)}>View</button> : null}
            </span>
          ) : draft.agentId && !workflow ? (
            <span className="automation-form-value" data-testid="automation-may-agent" title="A saved agent keeps to what it may use, set in the Library">{`What ${whoLabel} may use`}</span>
          ) : (
            <Select<PermissionMode>
              id={id('may')}
              ariaLabelledBy={id('may-label')}
              className="automation-field-select"
              value={effectiveMay}
              options={mayOptions}
              title={`The strictest of this automation's mode${job.permissionCeiling ? `, its limit (${describePermissionMode(job.permissionCeiling)})` : ''} and its thread's. Never more than ${describePermissionMode(held.mode)}.`}
              onChange={(permissionMode) => patch({ permissionMode })}
            />
          )}
        </FormRow>

        <FormRow label="Tell me" labelId={id('tell-label')}>
          {job.bot?.say !== undefined ? (
            <span className="automation-form-value">{job.bot.ownerAsked === false ? 'With other bot notifications' : 'Always, like a reminder'}</span>
          ) : <Select<TellMe>
            id={id('tell')}
            ariaLabelledBy={id('tell-label')}
            className="automation-field-select"
            value={draft.tellMe}
            options={tellOptions}
            title="When a run notifies you. Nothing new is when the agent finds nothing to report."
            onChange={(tellMe) => patch({ tellMe })}
          />}
        </FormRow>

        {job.bot && job.expiresAt ? <FormRow label="End"><span className="automation-form-value" data-testid="automation-bot-end">{`${job.state === 'completed' ? 'Ended' : 'Ends'} ${ownedWhenText(job.expiresAt, now, owner, viewerZone)}`}</span></FormRow> : null}

        <FormRow label="Next">
          <span className="automation-form-value" data-testid="automation-next">
            {paused
              ? job.resumeAt ? `Paused until ${ownedWhenText(job.resumeAt, now, owner, viewerZone)}` : item?.pausedBy === 'bot' ? `${item.pausedReason ?? 'Paused'} · the bot is paused` : 'Paused'
              : wakesOn
                ? events?.heldUntil ? `Held until ${ownedWhenText(events.heldUntil, now, owner, viewerZone)}` : events && !events.watching ? 'Not watching. Resume to watch again.' : `When ${threadEventText(wakesOn.number, wakesOn.events)}`
              : scheduleChanged ? 'Shown after Save' : next ? ownedWhenText(next, now, owner, viewerZone) : savedSchedule.kind === 'manual' ? manualWhen(job) : 'None'}
          </span>
          <button type="button" className="scheduled-link-btn automation-form-link" aria-expanded={whyOpen} onClick={() => setWhyOpen((open) => !open)} data-testid="automation-why">Why?</button>
        </FormRow>
      </div>
      {whyOpen && wakesOn ? (
        <div className="automation-why" data-testid="automation-why-panel">
          <p>{`Wakes when ${threadEventText(wakesOn.number, wakesOn.events)}${events?.threadName ? ` · on ${events.threadName}` : ''}${events && !events.watching ? ' · its watch is off' : ''}`}</p>
          <p>{`Ignores what its own run caused: its comments, reviews and pushes. At most one run every ${THREAD_EVENT_MIN_GAP_MS / 60_000} minutes.`}</p>
          {events?.log.length ? (
            <ul data-testid="automation-event-log">
              {events.log.map((entry, index) => <li key={`${entry.at}-${index}`}>{`${ownedWhenText(entry.at, now, owner, viewerZone)} · ${eventLogText(entry, (iso) => ownedWhenText(iso, now, owner, viewerZone))}`}</li>)}
            </ul>
          ) : <p>No pull request events yet.</p>}
        </div>
      ) : whyOpen ? (
        <div className="automation-why" data-testid="automation-why-panel">
          <p>{describeScheduleLong(savedSchedule, now).replace(", this computer's time", '')}{code ? <> · <span className="scheduled-mono">{code}</span></> : null}</p>
          <p>
            {`${owner.name} time, ${zoneName(owner.timeZone, now)} (${owner.timeZone})`}
            {owner.timeZone !== viewerZone ? ` · this computer: ${zoneName(viewerZone, now)} (${viewerZone})` : ''}
          </p>
          {next ? <p>{`Next ${whenText(next, now, owner.timeZone)}${owner.timeZone !== viewerZone ? ` · ${whenText(next, now, viewerZone)} here` : ''}`}</p> : null}
          {savedSchedule.kind === 'cron'
            ? skipped.length
              ? <ul>{skipped.map((entry) => <li key={entry.date}>{entry.reason}</li>)}</ul>
              : <p>Skips no dates in the next year.</p>
            : null}
        </div>
      ) : null}

      <button type="button" className="scheduled-disclosure automation-form-more" aria-expanded={moreOpen} aria-controls={id('more')} onClick={() => setMoreOpen((open) => !open)} data-testid="automation-more">
        <ChevronRight size={13} aria-hidden="true" className="scheduled-disclosure-chevron" />
        More
        <span className="automation-more-hint">{bot ? 'name · request URL · added by' : 'name · thread · keys · request URL'}</span>
      </button>

      {moreOpen ? (
        <div className="automation-form" id={id('more')}>
          <FormRow label="Name" htmlFor={id('name')} field="name" extra={fieldError('name')}>
            <input id={id('name')} className="scheduled-input automation-field-select" placeholder={nameFromPrompt(draft.prompt) || 'Name'} value={draft.name} {...field('name')} onChange={(event) => patch({ name: event.target.value })} />
          </FormRow>

          {bot ? null : <>
          <FormRow label="Thread" htmlFor={id('thread')}>
            <Select id={id('thread')} className="automation-field-select" value={threadLocked ? '' : draft.threadId} options={threadOptions} disabled={threadLocked} onChange={(threadId) => patch({ threadId })} />
          </FormRow>

          {workspaceShown ? (
            <FormRow label="Runs in" htmlFor={id('workspace')} field="workspace" extra={
              <>
                {fieldError('workspace')}
                {draft.workspaceKind === 'worktree' ? (
                  <div className="scheduled-inline">
                    <label className="scheduled-label" htmlFor={id('worktreePath')}>Worktree path</label>
                    <input id={id('worktreePath')} className="scheduled-input" placeholder="/path/to/worktree" value={draft.worktreePath} {...field('worktreePath')} onChange={(event) => patch({ worktreePath: event.target.value })} />
                  </div>
                ) : null}
                {fieldError('worktreePath')}
                {draft.workspaceKind === 'project' ? <p className="scheduled-note warn" data-testid="workspace-warning">{PROJECT_WORKSPACE_WARNING}</p> : null}
              </>
            }>
              <Select<WorkspaceKind>
                id={id('workspace')}
                className="automation-field-select"
                value={draft.workspaceKind}
                options={workspaceChoices(draft)}
                onChange={(workspaceKind) => patch({ workspaceKind, ...(draft.workspaceKind === 'worktree' && workspaceKind !== 'worktree' ? { threadId: '' } : {}) })}
              />
            </FormRow>
          ) : draft.threadId ? <FormRow label="Runs in"><span className="automation-form-value">The thread's own workspace</span></FormRow> : null}

          {remoteNode ? null : (
            <FormRow label="Keys" testId="keys-row" wide>
              <div className="automation-fields">
                {(item?.keys ?? (job.keys ?? []).map((name) => ({ name, stored: true }))).map((key) => (
                  <span key={key.name} className={`automation-field-token${key.stored ? '' : ' missing'}`} data-testid="automation-key" data-stored={key.stored ? 'true' : 'false'} title={key.stored ? 'Stored' : 'Not stored: a run that needs it ends Incomplete'}>
                    {key.stored ? key.name : `${key.name} · missing`}
                    {!key.stored && onAddKey ? <button type="button" aria-label={`Add key ${key.name}`} title="Add it" onClick={() => onAddKey(key.name)}>+</button> : null}
                    {onKeys ? <button type="button" aria-label={`Remove key ${key.name}`} title="Remove" onClick={() => onKeys((job.keys ?? []).filter((name) => name !== key.name))}><X size={11} /></button> : null}
                  </span>
                ))}
                {onAddKey ? <button type="button" className="scheduled-link-btn automation-form-link" data-testid="automation-key-add" onClick={() => onAddKey()}>Add key</button> : null}
                {job.keys?.length ? null : <span className="automation-form-note">{'Tools read them as ${secret:NAME}.'}</span>}
              </div>
            </FormRow>
          )}

          {job.createdBy ? (
            <FormRow label="Added by" testId="agent-row">
              <span className="automation-form-value">
                {creatorThread ?? 'An agent'}
                {job.expiresAt ? <span data-meta="expires">{` · ${job.state === 'completed' && Date.parse(job.expiresAt) <= Date.now() ? 'Ended' : 'Ends'} ${ownedWhenText(job.expiresAt, now, owner, viewerZone)}`}</span> : null}
              </span>
              <button type="button" className="scheduled-link-btn automation-form-link" title="Open the thread that added it" onClick={() => onOpenThread(job.createdBy!.threadId)}>Open thread</button>
              {job.expiresAt ? <button type="button" className="settings-btn" data-testid="automation-keep" onClick={onKeep} disabled={Boolean(keepBlocked)} title={keepBlocked ?? 'Remove its end. Its access, how often it runs and what the agent may add stay as they are.'}>Keep</button> : null}
            </FormRow>
          ) : null}
          </>}
          {/* A request URL is served by the computer that runs it, and set up there. A bot's request starts its run. */}
          <FormRow label="Request URL" testId="request-row" wide>
            {remoteNode ? <span className="automation-form-value">{`Set up on ${owner.name}`}</span> : <RequestSetup job={job} request={item?.request} prompt={draft.prompt} api={requestApi} />}
          </FormRow>
          {bot ? <FormRow label="Added by" testId="bot-added-by"><span className="automation-form-value">{job.bot?.createdBy === 'bot' ? bot.name : 'You'}</span></FormRow> : null}
        </div>
      ) : null}

      <div className="automation-form-save">
        <button type="submit" className="settings-btn primary" disabled={busy || unchanged}>Save</button>
        {failure ? <p className="scheduled-item-error" role="alert" data-testid="save-error">{failure}</p> : null}
      </div>

      <section className="automation-runs" aria-label={`Runs of ${job.name}`}>
        <h3 className="automation-runs-head">Runs</h3>
        {shownRuns.length === 0 ? <p className="scheduled-note">No runs yet.</p> : (
          <ul>
            {shownRuns.map((run, index) => (
              <li key={`${run.at}-${index}`} className="automation-run" data-state={run.state}>
                <span className={`automation-run-glyph ${run.state}`} aria-hidden="true">{RUN_GLYPH[run.state]}</span>
                <span className="automation-run-when">{ownedWhenText(run.at, now, owner, viewerZone)}</span>
                <span className="automation-run-text">{runText(run, now, owner, viewerZone).replace(/ · (just now|\d+ (min|h|d) ago)$/, '')}{run.events?.length ? ` · on ${eventNouns(run.events)}` : ''}</span>
                {run.ranBy ? <span className="automation-run-who" data-testid="automation-run-who" title="Who ran it">{run.ranBy}</span> : null}
                {missedText(run) ? <span className="automation-run-missed" data-testid="automation-run-missed" title={missedText(run)!.title}>{missedText(run)!.text}</span> : null}
                {run.agentChanged ? <span className="automation-run-changed" data-testid="automation-run-changed" title="The saved agent was published again since the run before">agent changed since last run</span> : null}
                {run.threadId ? <button type="button" className="scheduled-link-btn" onClick={() => onOpenThread(run.threadId!)}>Open thread</button> : null}
                {run.request?.resendable ? <button type="button" className="scheduled-link-btn" data-testid="automation-run-resend" disabled={Boolean(resendBlocked)} title={resendBlocked ?? "Run it again with this request's stored body"} onClick={() => onResend(run.request!.occurrenceId)}>Resend</button> : null}
              </li>
            ))}
          </ul>
        )}
        {runs.length > RECENT_RUNS ? (
          <button type="button" className="scheduled-link-btn" aria-expanded={allRuns} onClick={() => setAllRuns((all) => !all)}>{allRuns ? 'Fewer runs' : 'All runs'}</button>
        ) : null}
      </section>

      {item?.request ? <DeliveryLog deliveries={item.request.deliveries} when={(iso) => ownedWhenText(iso, now, owner, viewerZone)} onResend={onResend} {...(resendBlocked ? { resendBlocked } : {})} /> : null}
    </form>
  )
}
