import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { accountEmail, INSTALL_OWNER_LABELS, rollbackRunnable, updateAvailableDetail, type InstallOwner, type InstanceSnapshot, type RollbackOffer, type StatusDescription, type UpdateAffordance } from '../../../shared/harness/status'
import type { InstanceConfigPatch, ProviderOperationEvent, RemoveInstallResult, TelemetrySetting } from '../../../shared/harness/types'
import { Select } from '../ui/Select'
import { FloatingPortal, useFloatingPosition } from '../../lib/floatingLayer'
import { Download, Gauge, Logout, Plus, RotateCcw, X } from '../../lib/icons'
import { SettingsRow } from '../settings/SettingsRow'
import { BrowseButton, CommandBox, FieldWithAction, RefreshButton, StatusLine, useAsyncAction } from './parts'
import { HiddenEmail } from '../ui/HiddenEmail'
import {
  DRIVER_INFO,
  binaryOverrideOf,
  formatArgs,
  formatVersion,
  instanceConfigOf,
  LAUNCH_HIDDEN_TITLE,
  isManagedSetup,
  parseArgs
} from './providerView'

/** Description slot: the error replaces the description while it lasts. */
function withError(description: ReactNode, error: string | null): ReactNode {
  return error ? <span className="prov-error">{error}</span> : description
}

function blurOnEnter(event: React.KeyboardEvent<HTMLInputElement>) {
  if (event.key === 'Enter') event.currentTarget.blur()
}

/** What the editor can do for an instance; each rejects with the daemon's message. */
export interface InstanceActions {
  enable: () => Promise<void>
  install: () => Promise<void>
  cancelInstall: (operationId: string) => Promise<void>
  update: () => Promise<void>
  /**
   * Roll back to `version`, the earlier one Mousse's own install kept (the snapshot's `rollback`). Resolves once it
   * ended; rejects with the reason when it failed.
   */
  rollback?: (version: string) => Promise<void>
  /** Starts the sign-in; its prompts open the sign-in dialog. */
  signIn: () => Promise<void>
  /** The user copied the sign-in command to run elsewhere: the page checks again by itself for a while. */
  signInElsewhere?: () => void
  signOut: () => Promise<void>
  recheck: () => Promise<void>
  configure: (patch: InstanceConfigPatch) => Promise<void>
  /** Deletes the files Mousse downloaded for it; other entries using them block it unless `force`. */
  removeInstall: (force: boolean) => Promise<RemoveInstallResult>
}

function progressText(snapshot: InstanceSnapshot, operation: ProviderOperationEvent | undefined): string | null {
  const live = operation?.phase === 'progress' ? operation : undefined
  const progress = live ?? snapshot.install.progress
  if (!progress) return null
  const percent = progress.fraction !== undefined ? ` (${Math.round(progress.fraction * 100)}%)` : ''
  return `${progress.message}${percent}`
}

/** The status without "Update available", which the heading's update chip already says (where it shows one). */
function withoutUpdateDetail(status: StatusDescription, snapshot: InstanceSnapshot): StatusDescription {
  const latest = snapshot.update?.latestVersion
  return latest && status.detail === updateAvailableDetail(latest) ? { ...status, detail: null } : status
}

/**
 * The Setup row: the status and the one next step it names. Buttons follow the
 * snapshot, so Install and Sign in are ready as soon as the instance's own state is known.
 * A signed-in account adds Usage (where `onOpenUsage` is given: the numbers live on the Usage
 * page, never here) and Sign out (only where the daemon says Mousse owns the sign-in). The
 * account's label shows on the status; its id is an opaque hash, never shown.
 */
export function SetupRow({
  snapshot,
  status,
  operation,
  actions,
  updateRow,
  onOpenUsage
}: {
  snapshot: InstanceSnapshot
  status: StatusDescription
  /** The install or update this page saw start, for live progress. */
  operation?: ProviderOperationEvent
  actions: InstanceActions
  /** The heading shows the update, so the status offers no update of its own. */
  updateRow?: boolean
  /** Opens the Subscription usage page, for agents it covers. */
  onOpenUsage?: () => void
}) {
  const { busy, error, run } = useAsyncAction()
  const step = status.nextStep
  const installing = snapshot.install.state === 'installing'
  const progress = installing ? progressText(snapshot, operation) : null
  const checking = !snapshot.checkedAt && !snapshot.stale
  const idle = busy === null

  const button = (key: string, label: string, action: () => Promise<void>) => (
    <button type="button" className="settings-btn" disabled={!idle} onClick={() => void run(key, action)}>
      {label}
    </button>
  )

  let control: ReactNode = null
  let below: ReactNode = null
  if (step) {
    switch (step.action) {
      case 'enable':
        control = button('enable', step.label, actions.enable)
        break
      case 'install':
        control = button('install', step.label, actions.install)
        break
      case 'cancel_install': {
        const operationId = snapshot.install.operationId
        control = operationId ? button('cancel', step.label, () => actions.cancelInstall(operationId)) : null
        break
      }
      case 'fix_override':
        control = (
          <>
            <button type="button" className="settings-btn" disabled={!idle} onClick={() => void run('clear', () => actions.configure({ binaryPath: null }))}>
              Use the default
            </button>
            <BrowseButton
              title={step.label}
              defaultPath={snapshot.binary?.path}
              disabled={!idle}
              onPick={(binaryPath) => void run('path', () => actions.configure({ binaryPath }))}
            />
          </>
        )
        break
      case 'sign_in':
        if (step.command) {
          // A sign-in Mousse can run keeps the command beside its button, for when the link does not show.
          const inApp = snapshot.auth.canSignIn === true
          below = (
            <>
              <span className="prov-command-hint">{inApp ? 'Or run this in a terminal, then check again.' : 'Run this in a terminal, then check again.'}</span>
              <CommandBox command={step.command} label="Copy sign-in command" onCopy={actions.signInElsewhere} />
            </>
          )
          if (inApp) control = button('signin', step.label, actions.signIn)
        } else control = button('signin', isManagedSetup(snapshot) ? 'Continue with ChatGPT' : step.label, actions.signIn)
        break
      case 'update':
        if (updateRow) break
        // Mousse runs the owner's command too; the command stays beside the button for a terminal.
        control = button('update', step.label, actions.update)
        if (step.command) below = <CommandBox command={step.command} label="Copy update command" />
        break
      case 'recheck':
        break
    }
  }
  // Checking again is always at hand once a check has finished (a terminal sign-in, an install elsewhere).
  const recheck = !checking && !installing && (
    <RefreshButton label="Check again" busy={busy === 'recheck'} disabled={!idle} onClick={() => void run('recheck', actions.recheck)} />
  )

  const { auth } = snapshot
  const account = auth.state === 'signed_in' || auth.state === 'expired'
  // An email shows hidden beside the badge until clicked; any other account name stays in the tooltip.
  const label = account ? auth.account?.label?.trim() : undefined
  const email = accountEmail(label)
  const accountLine = account ? [email ? undefined : label, auth.methodLabel].filter(Boolean).join(' \u00b7 ') : ''
  const usage = account && auth.state === 'signed_in' && onOpenUsage && (
    <button type="button" className="settings-btn" data-testid="prov-account-usage" onClick={onOpenUsage}>
      <Gauge size={14} />
      Usage
    </button>
  )
  const signOut = account && auth.canSignOut && (
    <button type="button" className="settings-btn" disabled={!idle} title={snapshot.config?.home === 'private' ? undefined : DRIVER_INFO[snapshot.driver].signOutHint} onClick={() => void run('signout', actions.signOut)}>
      <Logout size={14} />
      Sign out
    </button>
  )

  return (
    <>
      <SettingsRow
        title="Status"
        anchor="providers-status"
        description={withError(progress ?? <StatusLine status={updateRow ? withoutUpdateDetail(status, snapshot) : status} title={accountLine || undefined} account={email && <HiddenEmail email={email} />} />, error)}
        control={
          <>
            {usage}
            {signOut}
            {recheck}
            {control}
          </>
        }
      >
        {below}
      </SettingsRow>
      {snapshot.settingsNotice && <OlderSettingsRow notice={snapshot.settingsNotice} actions={actions} />}
      {snapshot.toolControlReason && (
        <SettingsRow
          title="Permissions"
          description={<span className="prov-warning-text" title={snapshot.toolControlReason} data-testid="prov-tool-control">Full access only</span>}
        />
      )}
    </>
  )
}

/**
 * What Mousse found at start in the provider's own settings file, changed by an older Mousse
 * version: taken over (said once), or kept apart with the choice to use it instead.
 */
function OlderSettingsRow({ notice, actions }: { notice: NonNullable<InstanceSnapshot['settingsNotice']>; actions: InstanceActions }) {
  const { busy, error, run } = useAsyncAction()
  return (
    <SettingsRow
      title="Older settings"
      description={withError(<span className="prov-warning-text">{notice.message}</span>, error)}
      control={notice.kind === 'older_conflict' && (
        <button type="button" className="settings-btn" disabled={busy !== null} onClick={() => void run('older', () => actions.configure({ useOlderSettings: true }))}>
          Use the older settings
        </button>
      )}
    />
  )
}

/** The card's line above the command: who installed this copy, and what Mousse can do about it. */
export function updateNote(update: UpdateAffordance): string {
  if (update.kind === 'one_click') return 'Mousse updates it the way it was installed.'
  const owner = update.owner ? INSTALL_OWNER_LABELS[update.owner] : undefined
  const installed = owner ? `Installed with ${owner}. ` : ''
  if (update.kind === 'advisory')
    return `${installed}${update.manual ? 'Needs administrator rights. Run it yourself in a terminal:' : 'Mousse runs this, or run it yourself in a terminal:'}`
  if (update.owner === 'nix') return 'Installed with Nix. Update it in your Nix configuration.'
  if (update.owner === 'mise') return 'Installed with mise. Update the version in your mise config.'
  if (owner) return `${installed}Update it there.`
  return "Mousse can't tell how this copy was installed. Update it the way you installed it."
}

/**
 * An available update, as a small chip beside the version in the editor's heading. Mousse's own
 * install and an owner's command update in one click; pointing at the chip (or focusing it) opens a
 * card with the target version and, where there is one, the command to copy for a terminal. An
 * update that needs administrator rights, or a copy whose owner is unknown, only opens the card.
 */
export function UpdateChip({ snapshot, operation, actions }: { snapshot: InstanceSnapshot; operation?: ProviderOperationEvent; actions: InstanceActions }) {
  const update = snapshot.update
  if (!update) return null
  const target = formatVersion(update.latestVersion)
  const updating = operation?.kind === 'update' && (operation.phase === 'progress' || operation.phase === 'prompt')
  const canRun = update.kind === 'one_click' || (update.kind === 'advisory' && !update.manual)
  const label = updating ? 'Updating…' : canRun ? 'Update now' : 'Update available'
  return (
    <OfferChip
      anchor="providers-update"
      icon={<Download size={12} />}
      label={label}
      ariaLabel={target ? `${label}, ${target}` : label}
      title={target ? `Update to ${target}` : 'Update available'}
      note={updating && operation?.phase === 'progress' ? operation.message : updateNote(update)}
      command={update.kind === 'advisory' ? update.command : undefined}
      copyLabel="Copy update command"
      canRun={canRun}
      running={updating}
      onRun={actions.update}
    />
  )
}

/**
 * How to roll back a copy the user installed by hand, said plainly: with a command, the line above it (Mousse ran it
 * and it failed, or it needs administrator rights); without one, the whole sentence.
 */
export function rollbackHowTo(offer: RollbackOffer, owner: InstallOwner | undefined): string {
  const version = formatVersion(offer.version) ?? offer.version
  if (offer.command) return offer.manual ? 'To roll back, run this in a terminal with administrator rights:' : 'Or run this in a terminal:'
  if (owner === 'nix') return `To roll back, set ${version} in your Nix configuration.`
  if (owner === 'mise') return `To roll back, set ${version} in your mise config.`
  const label = owner && owner !== 'unknown' && owner !== 'managed' ? INSTALL_OWNER_LABELS[owner] : undefined
  return label ? `To roll back, install ${version} with ${label}.` : `To roll back, install ${version} the way you installed it.`
}

/**
 * Roll back, in Setup while there is an earlier version to go back to. Its states are spelled out: the version now
 * and the one kept, rolling back (with the step it is on), and failed with the reason and Retry. One click rolls back
 * Mousse's own install in place, or runs the command for a copy the user installed; that command shows to copy only
 * once it failed. One Mousse cannot run (administrator rights, no command) gets the steps instead of a button.
 */
export function RollbackRow({ snapshot, operation, actions }: { snapshot: InstanceSnapshot; operation?: ProviderOperationEvent; actions: InstanceActions }) {
  const { busy, error, run } = useAsyncAction()
  const offer = snapshot.rollback
  // Started here, from a chat's error, or from another window: the operation says so.
  const live = operation?.kind === 'rollback' && (operation.phase === 'progress' || operation.phase === 'prompt') ? operation : undefined
  const rolling = busy === 'rollback' || live !== undefined
  if (!offer && !rolling) return null
  const target = offer ? (formatVersion(offer.version) ?? offer.version) : undefined
  const now = formatVersion(snapshot.binary?.version)
  const canRun = Boolean(offer && rollbackRunnable(offer) && actions.rollback)
  const start = () => {
    if (offer && actions.rollback) void run('rollback', () => actions.rollback!(offer.version))
  }

  let description: ReactNode
  if (rolling) description = live?.phase === 'progress' && live.message ? live.message : `Rolling back${target ? ` to ${target}` : ''}…`
  else if (error) description = <span className="prov-error">Couldn't roll back: {error}</span>
  else description = [now && `${now} now`, target && `${target} ${offer?.kept ? 'kept' : 'before'}`].filter(Boolean).join(' \u00b7 ')

  const control = rolling ? (
    <button type="button" className="settings-btn prov-fill-btn" disabled>
      Rolling back…
    </button>
  ) : canRun ? (
    <button type="button" className="settings-btn prov-fill-btn" onClick={start}>
      {error ? 'Retry' : 'Roll back'}
    </button>
  ) : null

  // A copy the user installed: the steps, in plain words, when Mousse cannot run them or running them failed.
  const howTo = offer && !offer.kept && !rolling && (!canRun || error) && (
    <>
      <span className="prov-command-hint">{rollbackHowTo(offer, snapshot.binary?.owner)}</span>
      {offer.command && <CommandBox command={offer.command} label="Copy roll back command" plain />}
    </>
  )

  return (
    <SettingsRow title="Roll back" anchor="providers-rollback" description={<span data-testid="prov-rollback-state">{description}</span>} control={control}>
      {howTo}
    </SettingsRow>
  )
}

/**
 * A chip in the editor's heading with a card that opens on pointing or focus: the card names what the chip does and,
 * where there is one, the command to copy for a terminal. A runnable chip runs `onRun` on click; any other opens the card.
 */
function OfferChip({
  anchor,
  icon,
  label,
  ariaLabel,
  title,
  note,
  command,
  copyLabel,
  canRun,
  running,
  onRun
}: {
  /** The settings search target (data-settings-anchor); absent for a chip search does not lead to. */
  anchor?: string
  icon: ReactNode
  label: string
  ariaLabel: string
  title: string
  note: string
  command?: string
  copyLabel: string
  canRun: boolean
  running: boolean
  onRun: () => Promise<void>
}) {
  const { busy, error, run } = useAsyncAction()
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLSpanElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const cardId = useId()
  const style = useFloatingPosition({ open, anchorRef, contentRef: cardRef, placement: 'below-end', gap: 6 })
  useEffect(() => { if (error) setOpen(true) }, [error])
  useEffect(() => () => clearTimeout(closeTimer.current), [])

  const show = () => {
    clearTimeout(closeTimer.current)
    setOpen(true)
  }
  // A short grace period, so the pointer can cross from the chip to the card.
  const hide = () => {
    clearTimeout(closeTimer.current)
    closeTimer.current = setTimeout(() => setOpen(false), 150)
  }
  return (
    <span
      ref={anchorRef}
      className="prov-update-chip-wrap"
      data-settings-anchor={anchor}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      onKeyDown={(event) => { if (event.key === 'Escape') setOpen(false) }}
    >
      <button
        type="button"
        className={`prov-update-chip${canRun ? ' is-runnable' : ''}`}
        aria-label={ariaLabel}
        aria-describedby={open ? cardId : undefined}
        disabled={canRun && (busy !== null || running)}
        onClick={() => (canRun ? void run('run', onRun) : setOpen((was) => !was))}
      >
        {icon}
        {label}
      </button>
      {open && (
        <FloatingPortal>
          <div
            ref={cardRef}
            id={cardId}
            role="dialog"
            aria-label={title}
            className="prov-update-card settings-scope"
            style={style}
            onMouseEnter={show}
            onMouseLeave={hide}
            onFocus={show}
            onBlur={hide}
          >
            <span className="prov-update-card-title">{title}</span>
            <span className={error ? 'prov-error' : 'prov-update-card-note'}>{error ?? note}</span>
            {command && <CommandBox command={command} label={copyLabel} />}
          </div>
        </FloatingPortal>
      )}
    </span>
  )
}

export function ExecutableRow({
  snapshot,
  label,
  onSave
}: {
  snapshot: InstanceSnapshot
  label: string
  onSave: (binaryPath: string | null) => Promise<void>
}) {
  const { busy, error, run } = useAsyncAction()
  const saved = binaryOverrideOf(snapshot) ?? ''
  const [draft, setDraft] = useState(saved)
  useEffect(() => setDraft(saved), [saved])
  const resolved = snapshot.binary?.source === 'override' ? undefined : snapshot.binary?.path
  // Another computer without terminal access to that one cannot choose the program it runs.
  const locked = instanceConfigOf(snapshot)?.launchHidden === true
  const save = (binaryPath: string | null) => void run('path', () => onSave(binaryPath))
  const commit = () => {
    const next = draft.trim()
    if (!locked && next !== saved) save(next || null)
  }
  return (
    <SettingsRow
      title="Executable path"
      anchor="providers-executable"
      description={withError(busy === 'path' ? 'Checking the executable…' : saved ? undefined : 'Leave empty to use the one Mousse finds.', error)}
      control={
        <span className="settings-icon-actions">
          {saved && !locked && (
            <button type="button" className="settings-icon-btn" title="Use the default executable" aria-label="Reset" disabled={busy !== null} onClick={() => save(null)}>
              <RotateCcw size={14} />
            </button>
          )}
          <FieldWithAction
            action={
              <BrowseButton
                title={`Choose the ${label} executable`}
                defaultPath={draft.trim() || resolved}
                disabled={busy !== null}
                onPick={(path) => {
                  setDraft(path)
                  if (path !== saved) save(path)
                }}
              />
            }
          >
            <input
              className="settings-input prov-mono prov-wide"
              value={draft}
              disabled={busy !== null || locked}
              placeholder={resolved ?? 'Path to the executable'}
              title={locked ? LAUNCH_HIDDEN_TITLE : resolved}
              aria-label="Executable path"
              aria-invalid={error ? true : undefined}
              spellCheck={false}
              onChange={(event) => setDraft(event.target.value)}
              onBlur={commit}
              onKeyDown={blurOnEnter}
            />
          </FieldWithAction>
        </span>
      }
    />
  )
}

const CONFIG_UNREADABLE = "Mousse can't read the saved value yet."

export function ArgsRow({ snapshot, onSave }: { snapshot: InstanceSnapshot; onSave: (args: string[]) => Promise<void> }) {
  const { error, run } = useAsyncAction()
  const config = instanceConfigOf(snapshot)
  const saved = formatArgs(config?.args ?? [])
  const [draft, setDraft] = useState(saved)
  useEffect(() => setDraft(saved), [saved])
  // Hidden from this computer: shown as hidden, never saved from here.
  const hidden = config?.launchHidden === true
  const commit = () => {
    const next = parseArgs(draft)
    if (!hidden && formatArgs(next) !== saved) void run('args', () => onSave(next))
  }
  return (
    <SettingsRow
      title="Launch arguments"
      anchor="providers-arguments"
      description={withError(config ? undefined : CONFIG_UNREADABLE, error)}
      control={
        <input
          className="settings-input prov-mono prov-wide"
          value={hidden ? '' : draft}
          disabled={!config || hidden}
          placeholder={hidden ? 'Hidden' : 'None'}
          title={hidden ? LAUNCH_HIDDEN_TITLE : undefined}
          aria-label="Launch arguments"
          aria-invalid={error ? true : undefined}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={blurOnEnter}
        />
      }
    />
  )
}

/** Under a launch variable the entry's telemetry switch overrides. */
export const ENFORCED_NOTE = 'Ignored while Telemetry is Off.'

const TELEMETRY_OPTIONS: Array<{ value: TelemetrySetting; label: string }> = [
  { value: 'agent_setting', label: "Agent's own setting" },
  { value: 'off', label: 'Off' }
]

/** What Off sets, for the tooltip. */
function telemetryTitle(telemetry: NonNullable<InstanceSnapshot['telemetry']>): string {
  const set = [...(telemetry.variables ?? []), ...(telemetry.args?.length ? [telemetry.args.join(' ')] : [])]
  return `Off starts the agent with ${set.join(', ')}. Mousse never changes the agent's own files.`
}

/** The entry's agent telemetry: Off or the agent's own setting, or a chip when the agent has no switch. */
export function TelemetryRow({ snapshot, onSave }: { snapshot: InstanceSnapshot; onSave: (telemetry: TelemetrySetting) => Promise<void> }) {
  const { error, run } = useAsyncAction()
  const telemetry = snapshot.telemetry
  if (!telemetry) return null
  const setting = telemetry.setting
  return (
    <SettingsRow
      title="Telemetry"
      anchor="providers-telemetry"
      description={withError(undefined, error)}
      control={setting === 'none'
        ? <span className="prov-model-chip" title="This agent documents no way to turn its telemetry off, so Mousse sets nothing.">No switch</span>
        : (
          <span title={telemetryTitle(telemetry)}>
            <Select
              ariaLabel="Telemetry"
              value={setting}
              onChange={(next) => { if (next !== setting) void run('telemetry', () => onSave(next)) }}
              options={TELEMETRY_OPTIONS}
            />
          </span>
        )}
    />
  )
}

/** The line under the prompt cache switch, when it needs one: why it is fixed, or that a subscription is unconfirmed. */
export function promptCacheHourNote(state: NonNullable<InstanceSnapshot['promptCacheHour']>): string | undefined {
  if (state.userSetting) return 'Your Claude Code settings choose this.'
  if (state.basis === 'unconfirmed') return "Couldn't confirm a subscription."
  return undefined
}

/** An on/off setting as a dropdown, so turning it on or off is a deliberate choice. */
const ON_OFF_OPTIONS: Array<{ value: 'off' | 'on'; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'on', label: 'On' }
]

/**
 * Claude Code: keep the prompt cache for an hour instead of five minutes. Off by default, for an
 * entry that pays per token or that Mousse could not confirm as a subscription. Not shown on a
 * confirmed subscription, which always keeps it for an hour.
 */
export function PromptCacheHourRow({ snapshot, onSave }: { snapshot: InstanceSnapshot; onSave: (on: boolean) => Promise<void> }) {
  const { error, run } = useAsyncAction()
  const state = snapshot.promptCacheHour
  if (!state || state.basis === 'subscription') return null
  return (
    <SettingsRow
      title="Keep prompt cache 1 hour"
      anchor="providers-prompt-cache-hour"
      htmlFor="providers-prompt-cache-hour"
      description={withError(promptCacheHourNote(state), error)}
      control={
        <Select
          id="providers-prompt-cache-hour"
          ariaLabel="Keep prompt cache 1 hour"
          value={state.on ? 'on' : 'off'}
          disabled={state.userSetting === true}
          onChange={(next) => { if ((next === 'on') !== state.on) void run('promptCacheHour', () => onSave(next === 'on')) }}
          options={ON_OFF_OPTIONS}
        />
      }
    />
  )
}

interface EnvDraft {
  uid: number
  key: string
  value: string
}

function draftEntries(rows: EnvDraft[]): Array<[string, string]> {
  return rows.filter((row) => row.key.trim()).map((row) => [row.key.trim(), row.value])
}

export function EnvRow({ snapshot, onSave }: { snapshot: InstanceSnapshot; onSave: (env: Record<string, string>) => Promise<void> }) {
  const { error, run } = useAsyncAction()
  const config = instanceConfigOf(snapshot)
  const env = config?.env
  const nextUid = useRef(0)
  const toDraft = (values: Record<string, string>): EnvDraft[] =>
    Object.entries(values).map(([key, value]) => ({ uid: nextUid.current++, key, value }))
  const saved = JSON.stringify(Object.entries(env ?? {}))
  const [rows, setRows] = useState<EnvDraft[]>(() => toDraft(env ?? {}))
  // Take outside changes, but keep rows still being typed (a blank name is not saved yet).
  useEffect(() => {
    setRows((current) => (JSON.stringify(draftEntries(current)) === saved ? current : toDraft(env ?? {})))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved])

  // Values hidden from this computer: the names show, nothing is saved from here.
  const hidden = config?.launchHidden === true
  const commit = (next: EnvDraft[]) => {
    if (hidden) return
    const entries = draftEntries(next)
    if (JSON.stringify(entries) !== saved) void run('env', () => onSave(Object.fromEntries(entries)))
  }
  const update = (uid: number, patch: Partial<EnvDraft>) =>
    setRows((current) => current.map((row) => (row.uid === uid ? { ...row, ...patch } : row)))
  // Variables the Telemetry switch sets last: a row naming one is not what the agent gets.
  const enforced = new Set(snapshot.telemetry?.setting === 'off' ? (snapshot.telemetry.variables ?? []).map((name) => name.toUpperCase()) : [])

  return (
    <SettingsRow
      title="Variables"
      anchor="providers-variables"
      description={withError(config ? undefined : CONFIG_UNREADABLE, error)}
      control={
        <button
          type="button"
          className="settings-icon-btn primary"
          title={hidden ? LAUNCH_HIDDEN_TITLE : 'Add variable'}
          aria-label="Add variable"
          disabled={!config || hidden}
          onClick={() => setRows((current) => [...current, { uid: nextUid.current++, key: '', value: '' }])}
        >
          <Plus size={14} />
        </button>
      }
    >
      {rows.length > 0 && (
        <div className="prov-env">
          {rows.map((row) => (
            <div key={row.uid} className="prov-env-row">
              <input
                className="settings-input prov-mono"
                value={row.key}
                placeholder="NAME"
                aria-label="Variable name"
                disabled={hidden}
                spellCheck={false}
                onChange={(event) => update(row.uid, { key: event.target.value })}
                onBlur={() => commit(rows)}
                onKeyDown={blurOnEnter}
              />
              <input
                className="settings-input prov-mono"
                value={hidden ? '' : row.value}
                placeholder={hidden ? 'Hidden' : 'value'}
                title={hidden ? LAUNCH_HIDDEN_TITLE : undefined}
                aria-label={`Value of ${row.key || 'variable'}`}
                disabled={hidden}
                spellCheck={false}
                onChange={(event) => update(row.uid, { value: event.target.value })}
                onBlur={() => commit(rows)}
                onKeyDown={blurOnEnter}
              />
              <button
                type="button"
                className="settings-icon-btn danger"
                aria-label={`Remove ${row.key || 'variable'}`}
                disabled={hidden}
                title="Remove"
                onClick={() => {
                  const next = rows.filter((item) => item.uid !== row.uid)
                  setRows(next)
                  commit(next)
                }}
              >
                <X size={14} />
              </button>
              {enforced.has(row.key.trim().toUpperCase()) && <p className="prov-env-note">{ENFORCED_NOTE}</p>}
            </div>
          ))}
        </div>
      )}
    </SettingsRow>
  )
}
