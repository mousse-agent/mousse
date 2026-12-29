import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ArrowUp, Check, CircleAlert, CircleCheck, Copy, Download, Info, Laptop, Loader2, Mic, Monitor, RotateCcw, Server, Settings, VolumeHigh, X, type LucideIcon } from '../../lib/icons'
import { FloatingPortal, useFloatingPosition, type FloatingPlacement } from '../../lib/floatingLayer'
import { ProviderIcon } from '../../lib/providerIcons'
import { turnable } from '../../lib/turning'
import { openSettingsSection } from '../../lib/settingsNavigation'
import {
  downloadsActions,
  isActiveDownload,
  subscribeToDownloads,
  summarizeDownloads,
  updatableAgents,
  useDownloadsStore,
  type DownloadEntry,
  type DownloadKind,
  type DownloadsSummary
} from '../../stores/downloadsStore'
import { isSkipped, updateActions, useSkippedUpdate, useUpdateStore } from '../../stores/updateStore'
import { offersEverywhere, SELF_NODE, type RolloutRow } from '../../../shared/updateRollout'
import { canRetryRow, readRollout, rolloutActions, rowName, rowReason, rowStatus, rowTone, useRolloutStore } from '../../lib/updateRollout'
import type { ComputerUpdateRow } from '../../lib/updateEverywhere'
import { InstallConfirm, ReleaseNotes, RolloutConfirm, restartToUpdate, useComputerUpdateRows } from '../updates/InstallConfirm'
import { formatVersion, iconIdOf } from '../providers/providerView'
import { ModalClose } from '../ui/Modal'
import '../../styles/downloads.css'

/**
 * One indicator for every download and update (the app, the agent CLIs on this computer, dictation
 * and read-aloud models, Cua Driver while it updates). The narrow
 * navigation rail shows an icon with a progress ring and a count; the Settings nav adds a short
 * label. Hidden when nothing is downloading, failed, offered or ready. Clicking opens the list.
 */

export type DownloadsIndicatorVariant = 'rail' | 'nav'

const RING_R = 10
const RING_C = 2 * Math.PI * RING_R

/** Accent progress ring; spins while the size or progress is not known yet. */
export function ProgressRing({ percent }: { percent?: number }) {
  const known = percent !== undefined && percent > 0
  // The ring's span turns, not its svg (lib/turning.tsx).
  return turnable(`downloads-ring${known ? '' : ' downloads-ring-spin'}`, (className) => (
    <svg className={className || undefined} viewBox="0 0 24 24" aria-hidden="true">
      <circle className="downloads-ring-track" cx="12" cy="12" r={RING_R} />
      <circle className="downloads-ring-fill" cx="12" cy="12" r={RING_R}
        strokeDasharray={RING_C} strokeDashoffset={RING_C * (1 - (known ? percent : 25) / 100)} />
    </svg>
  ))
}

/** The indicator's icon for the most urgent state. */
function SummaryGlyph({ summary, size }: { summary: DownloadsSummary; size: number }) {
  switch (summary.status) {
    case 'downloading':
      return (
        <span className="downloads-glyph">
          <ProgressRing percent={summary.percent} />
          <Download size={size - 4} strokeWidth={1.8} aria-hidden="true" />
        </span>
      )
    case 'installing': return <Loader2 size={size} strokeWidth={1.8} className="spin" aria-hidden="true" />
    case 'failed': return <CircleAlert size={size} strokeWidth={1.8} className="downloads-bad" aria-hidden="true" />
    case 'done': return <CircleCheck size={size} strokeWidth={1.8} className="downloads-ok" aria-hidden="true" />
    default: return <Download size={size} strokeWidth={1.8} aria-hidden="true" />
  }
}

export function DownloadsIndicator({ variant }: { variant: DownloadsIndicatorVariant }) {
  useEffect(() => subscribeToDownloads(), [])
  const entries = useDownloadsStore((s) => s.entries)
  const version = useUpdateStore((s) => s.availableVersion)
  // The version Update everywhere brings every computer to: the one offered here, or this computer's own.
  const target = useUpdateStore((s) => s.availableVersion ?? s.currentVersion)
  const [open, setOpen] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [everywhere, setEverywhere] = useState<string | null>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const summary = summarizeDownloads(entries)

  const toggle = (next: boolean): void => {
    setOpen(next)
    downloadsActions.setPinned(next)
  }
  // Always the list: with other computers paired, it says how each one gets the version or why it can't.
  const press = (): void => toggle(!open)
  // An open popover holds finished entries; release them if this indicator goes away.
  const openRef = useRef(open)
  openRef.current = open
  useEffect(() => () => {
    if (openRef.current) downloadsActions.setPinned(false)
  }, [])

  const visible = summary.status !== 'idle' || open
  const label = summary.label || 'Downloads'
  const rail = variant === 'rail'
  const button = (
        <button
          ref={buttonRef}
          type="button"
          className={rail ? 'navigation-rail-button downloads-rail' : `downloads-nav${open ? ' active' : ''}`}
          data-mousse={rail ? 'rail-item' : undefined}
          data-mousse-item={rail ? 'downloads' : undefined}
          data-status={summary.status}
          aria-label={label}
          title={label}
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={press}
        >
          {rail ? (
            <>
              <SummaryGlyph summary={summary} size={18} />
              {summary.active > 1 && <span className="downloads-count" aria-hidden="true">{summary.active}</span>}
              {(summary.status === 'available' || summary.status === 'ready') &&
                <span className={`downloads-dot${summary.status === 'ready' ? ' ready' : ''}`} aria-hidden="true" />}
            </>
          ) : (
            <>
              <span className="downloads-nav-icon"><SummaryGlyph summary={summary} size={14} /></span>
              <span className="downloads-nav-label">{label}</span>
            </>
          )}
        </button>
  )
  return (
    <>
      {visible && (rail ? button : <div className="downloads-nav-slot">{button}</div>)}
      {visible && open && (
        <DownloadsPopover
          anchorRef={buttonRef}
          placement={rail ? 'right-end' : 'above-start'}
          entries={entries}
          target={target}
          onClose={(refocus) => {
            toggle(false)
            if (refocus) buttonRef.current?.focus()
          }}
          onInstall={() => {
            toggle(false)
            void restartToUpdate(() => setConfirming(true))
          }}
          onEverywhere={() => {
            toggle(false)
            setEverywhere(target)
          }}
        />
      )}
      <InstallConfirm open={confirming} version={version ?? ''} onClose={() => setConfirming(false)} />
      {everywhere && <RolloutConfirm version={everywhere} onClose={() => setEverywhere(null)} />}
    </>
  )
}

function DownloadsPopover({ anchorRef, placement, entries, target, onClose, onInstall, onEverywhere }: {
  anchorRef: RefObject<HTMLButtonElement | null>
  placement: FloatingPlacement
  entries: DownloadEntry[]
  target: string
  onClose: (refocus: boolean) => void
  onInstall: () => void
  onEverywhere: () => void
}) {
  const contentRef = useRef<HTMLDivElement>(null)
  const [notesOpen, setNotesOpen] = useState(false)
  const plan = useRolloutStore((s) => (s.planFor === target ? s.plan : undefined))
  const skippedVersion = useSkippedUpdate((s) => s.version)
  const skipped = useUpdateStore((s) => isSkipped(s, skippedVersion))
  const rows = useComputerUpdateRows(target)
  // A skipped version is not offered to the other computers either.
  const computers = skipped ? [] : rows
  const style = useFloatingPosition({ open: true, anchorRef, contentRef, placement, deps: [entries.length, notesOpen, plan?.length, computers.length] })
  // Which computers Update everywhere would reach, asked when the list opens with other computers paired.
  const others = computers.length > 1 || entries.some((entry) => entry.kind === 'computers' || entry.kind === 'rollout')
  useEffect(() => {
    if (others && target) void readRollout(target)
  }, [others, target])

  useEffect(() => {
    const dismiss = (event: PointerEvent): void => {
      const target = event.target as Node
      if (anchorRef.current?.contains(target) || contentRef.current?.contains(target)) return
      onClose(false)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      onClose(true)
    }
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('keydown', onKey)
    }
  }, [anchorRef, onClose])

  return (
    <FloatingPortal>
      {/* With other computers listed it is the update dialog, on the shared modal surface (modal-surface.css). */}
      <div ref={contentRef} className={`downloads-popover${computers.length > 1 ? ' computers ui-modal-surface' : ''}`} role="dialog" aria-label="Downloads" style={style}
        data-tooltip-placement={computers.length > 1 ? undefined : 'outside'}>
        <DownloadsList
          entries={entries}
          target={target}
          plan={plan}
          computers={computers}
          onEverywhere={onEverywhere}
          onHide={() => onClose(true)}
          notesOpen={notesOpen}
          onToggleNotes={() => setNotesOpen((value) => !value)}
          onInstall={onInstall}
          onOpen={(section) => {
            onClose(false)
            openSettingsSection(section)
          }}
        />
      </div>
    </FloatingPortal>
  )
}

export function DownloadsList({ entries, target, plan, computers, notesOpen, onToggleNotes, onInstall, onOpen, onEverywhere, onHide }: {
  entries: readonly DownloadEntry[]
  /** The version Update everywhere would bring computers to. */
  target?: string
  /** The computers Update everywhere would update, when read. */
  plan?: readonly RolloutRow[]
  /** This computer and each paired one (`computerUpdateRows`). */
  computers?: readonly ComputerUpdateRow[]
  notesOpen: boolean
  onToggleNotes: () => void
  onInstall: () => void
  /** Opens the Settings section an entry belongs to (`speech` for a model). */
  onOpen: (section: 'speech') => void
  onEverywhere?: () => void
  /** Closes the list after its update was skipped, or its computers were hidden until a newer version. */
  onHide?: () => void
}) {
  const rolloutItem = entries.find((entry) => entry.kind === 'rollout')
  // An active rollout, or a done one for this target, stands for the computers while it shows.
  const rollout = Boolean(rolloutItem && (rolloutItem.rollout?.step !== 'done' || !target || rolloutItem.rollout.version === target))
  const own = entries.find((entry) => entry.kind === 'update')
  const notApplied = useUpdateStore((s) => Boolean(s.notAppliedVersion && s.notAppliedVersion === s.availableVersion))
  const section = !rollout && Boolean(computers && computers.length > 1)
  const offline = section ? computers?.filter((row) => row.node !== SELF_NODE && row.state === 'blocked' && row.how === 'Offline') : undefined
  if (entries.length === 0 && !section) return <p className="downloads-empty">No downloads</p>
  const updates = updatableAgents(entries).length + (own?.phase === 'available' ? 1 : 0)
  const everywhere = Boolean(onEverywhere) && !rollout && offersEverywhere(plan)
  const behind = entries.find((entry) => entry.kind === 'computers')
  const releaseAction = section && !notApplied && (
    own?.phase === 'available'
      ? <IconAction label="Download update" accent onClick={() => void updateActions.download()}><Download size={14} /></IconAction>
      : own?.phase === 'ready' && !own.error
        ? <button type="button" className="downloads-btn" onClick={onInstall}>Restart to update</button>
        : undefined
  )
  const rest = entries.filter((entry) => entry.kind !== 'computers' && (entry.kind !== 'rollout' || rollout) && !(releaseAction && entry === own))
  return (
    <>
      {section && (
        <>
          <UpdateRelease
            target={target}
            notesOpen={notesOpen}
            onToggleNotes={onToggleNotes}
            action={releaseAction}
            skip={own?.phase === 'available' && <SkipUpdate onSkipped={onHide} />}
            close={behind && own?.phase !== 'available' && <ModalClose label="Hide until a newer version" onClose={() => {
              downloadsActions.dismiss(behind.id)
              onHide?.()
            }} />}
          />
          {offline && offline.length > 0 && <OfflineComputers rows={offline} />}
          {everywhere && (
            <div className="downloads-everywhere-row">
              <button type="button" className="downloads-btn primary downloads-everywhere" onClick={onEverywhere}>Update everywhere…</button>
            </div>
          )}
        </>
      )}
      {rest.length > 0 && (
        <ul className="downloads-list">
          {rest.map((entry) => entry.kind === 'rollout'
            ? <RolloutRows key={entry.id} entry={entry} />
            : <DownloadRow key={entry.id} entry={entry} releaseAbove={section} notesOpen={notesOpen} onToggleNotes={onToggleNotes} onInstall={onInstall} onOpen={onOpen} onHide={onHide} />
          )}
        </ul>
      )}
      {updates > 1 && (
        <div className="downloads-footer">
          {updatableAgents(entries).length > 0 && <span className="downloads-footer-note">Agents update for new runs</span>}
          <button type="button" className="downloads-btn" onClick={() => void downloadsActions.updateAll()}>Update all</button>
        </div>
      )}
    </>
  )
}

const KIND_ICON: Record<DownloadKind, LucideIcon> = { update: ArrowUp, 'dictation-model': Mic, 'voice-model': VolumeHigh, agent: Download, computers: Laptop, rollout: Laptop, driver: Monitor }
const KIND_LABEL: Record<DownloadKind, string> = { update: 'App update', 'dictation-model': 'Dictation model', 'voice-model': 'Read-aloud voice', agent: 'Coding agent', computers: 'Your other computers', rollout: 'Update everywhere', driver: 'Computer use' }

/** "57 of 136 MB", in KB below a megabyte. */
export function formatDownloadBytes(received: number, total: number): string {
  if (total >= 1_000_000) return `${Math.round(received / 1_000_000)} of ${Math.round(total / 1_000_000)} MB`
  return `${Math.round(received / 1000)} of ${Math.max(1, Math.round(total / 1000))} KB`
}

/** "v1.0.0 → v1.1.0", or the new version alone. */
export function versionChange(entry: Pick<DownloadEntry, 'fromVersion' | 'toVersion'>): string | undefined {
  const to = formatVersion(entry.toVersion)
  if (!to) return undefined
  const from = formatVersion(entry.fromVersion)
  return from ? `${from} → ${to}` : to
}

/**
 * The gist of a failed agent update for its row (the full text is its tooltip): the command's own
 * first line of output, without the "<command> failed (exit 1):" lead-in or npm's prefixes.
 */
export function shortUpdateError(message: string): string {
  const output = message.replace(/^[^\n]*? failed \(exit [^)]*\):\s*/, '')
  // A terminal-style installer (OpenCode's) leads each line with a status mark: "x  ", "•  ", "│  ".
  const all = output.split(/\r?\n|(?= npm (?:ERR!|error) )/).map((part) => part.replace(/^\s*npm (?:ERR!|error)\s*/i, '').replace(/^\s*(?:[^\p{L}\p{N}\s]|x|T)\s{2,}/u, '').trim()).filter(Boolean)
  // Output kept from its end starts mid-line ("…ages"): that piece says nothing.
  const lines = all.filter((part, index) => index > 0 || !part.startsWith('…') || all.length === 1)
  // npm leads with bare fields ("code ECONNRESET"), WinGet with its progress: the first line that
  // reports a failure says more, else the first that is not such a field. "Upgrade failed" alone
  // only repeats the row's own words: it shows only when no other line reports the failure.
  const failures = lines.filter((part) => /\b(error|denied|failed|cannot|can't|could not|unable)\b/i.test(part) && !/:$/.test(part) && !/^(code|errno|syscall)\s/.test(part))
  const failure = failures.find((part) => !/^(?:upgrade|update|install)\s+failed\.?$/i.test(part)) ?? failures[0]
  const line = failure ?? lines.find((part) => !/^(code|errno|syscall)\s/.test(part)) ?? lines[0] ?? message
  return line.length > 90 ? `${line.slice(0, 89)}…` : line
}

/** The row's second line: progress, or the state in a word or two. */
export function downloadDetail(entry: DownloadEntry, notApplied = false): string {
  const updating = entry.operation === 'update'
  switch (entry.phase) {
    case 'downloading': {
      // An update that waits (for running chats) says for what; one that runs says "Updating…".
      if (updating && entry.percent === undefined) return (entry.waiting && entry.message) || 'Updating…'
      const percent = `${entry.percent ?? 0}%`
      return entry.totalBytes ? `${percent} · ${formatDownloadBytes(entry.receivedBytes ?? 0, entry.totalBytes)}` : percent
    }
    case 'queued': return entry.kind === 'driver' ? 'Waiting for agents to finish' : 'Waiting'
    case 'verifying': return 'Verifying'
    case 'available': return notApplied ? 'Did not install last time' : versionChange(entry) ?? 'Update available'
    case 'ready': return entry.error ?? (notApplied ? 'Did not install last time' : 'Ready to install')
    case 'installing': return 'Installing…'
    case 'done': return updating ? 'Updated · applies to new runs' : 'Downloaded'
    case 'failed':
      if (updating) return entry.error ? `Update failed: ${shortUpdateError(entry.error)}` : 'Update failed'
      return entry.error ?? 'Download failed'
    case 'cancelled': return 'Cancelled'
  }
}

function IconAction({ label, onClick, accent, children }: { label: string; onClick: () => void; accent?: boolean; children: ReactNode }) {
  return (
    <button type="button" className={`downloads-icon-btn${accent ? ' accent' : ''}`} title={label} aria-label={label} onClick={onClick}>
      {children}
    </button>
  )
}

/** Leaves this version out of the list until a newer one; Settings still offers it. */
function SkipUpdate({ onSkipped }: { onSkipped?: () => void }) {
  return (
    <button type="button" className="update-notes-toggle downloads-skip" title="You can still install it from Settings" onClick={() => {
      downloadsActions.skipUpdate()
      onSkipped?.()
    }}>Skip this version</button>
  )
}

/** A command to run by hand, with a copy button. */
function CommandLine({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1600)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <div className="downloads-command">
      <code title={command}>{command}</code>
      <IconAction label={copied ? 'Copied' : 'Copy command'} onClick={() => void navigator.clipboard.writeText(command).then(() => setCopied(true)).catch(() => undefined)}>
        {copied ? <Check size={13} /> : <Copy size={13} />}
      </IconAction>
    </div>
  )
}

/**
 * The version the computers update to, once, above them, with what it brings: the newest release's first items, the
 * rest on request. Only an update offered here has notes. `close` sits in the header's top-right corner, as a dialog's.
 */
function UpdateRelease({ target, notesOpen, onToggleNotes, action, skip, close }: { target?: string; notesOpen: boolean; onToggleNotes: () => void; action?: ReactNode; skip?: ReactNode; close?: ReactNode }) {
  const offered = useUpdateStore((s) => Boolean(s.availableVersion))
  const notes = useUpdateStore((s) => s.releaseNotes)
  const omitted = useUpdateStore((s) => s.omittedReleaseCount)
  const version = formatVersion(target)
  return (
    <section className="downloads-release" aria-label="Update">
      {(version || action || close) && (
        <header className="modal-header downloads-release-header">
          {version && <h3 className="downloads-release-name">Mousse {version}</h3>}
          {action}
          {close}
        </header>
      )}
      {offered && <ReleaseNotes state={{ releaseNotes: notes, omittedReleaseCount: omitted }} clip={RELEASE_CLIP} expanded={notesOpen} onToggle={onToggleNotes} />}
      {skip}
    </section>
  )
}

/** How many changes the list shows before "Show N more". */
const RELEASE_CLIP = 4

function DownloadRow({ entry, releaseAbove, notesOpen, onToggleNotes, onInstall, onOpen, onHide }: {
  entry: DownloadEntry
  releaseAbove: boolean
  notesOpen: boolean
  onToggleNotes: () => void
  onInstall: () => void
  onOpen: (section: 'speech') => void
  onHide?: () => void
}) {
  const update = entry.kind === 'update'
  const notApplied = useUpdateStore((s) => Boolean(update && s.notAppliedVersion && s.notAppliedVersion === s.availableVersion))
  const notes = useUpdateStore((s) => (update ? s.releaseNotes : undefined))
  const omitted = useUpdateStore((s) => s.omittedReleaseCount)
  const KindIcon = KIND_ICON[entry.kind]
  const offer = entry.offer
  const active = isActiveDownload(entry)
  const bad = entry.phase === 'failed' || (entry.phase === 'ready' && Boolean(entry.error))

  let glyph: ReactNode
  if ((offer || entry.kind === 'driver') && entry.phase === 'downloading') {
    // A package manager, or Cua Driver's installer, reports steps, not progress.
    glyph = <Loader2 size={15} strokeWidth={1.8} className="spin" role="progressbar" aria-label={`Updating ${entry.label}`} />
  } else if (offer && entry.phase === 'queued') {
    glyph = <span className="downloads-row-waiting"><ProviderIcon providerId={iconIdOf({ driver: offer.driver, instanceId: offer.instanceId })} size={16} /></span>
  } else if (active && entry.kind !== 'driver') {
    glyph = (
      <span className="downloads-glyph" role="progressbar" aria-label={`Downloading ${entry.label}`}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={entry.percent ?? 0}>
        <KindIcon size={15} strokeWidth={1.8} aria-hidden="true" />
      </span>
    )
  } else if (entry.phase === 'done' || (entry.phase === 'ready' && !entry.error)) {
    glyph = <Check size={15} strokeWidth={2.2} className="downloads-ok" aria-hidden="true" />
  } else if (bad) {
    glyph = <CircleAlert size={15} strokeWidth={1.8} className="downloads-bad" aria-hidden="true" />
  } else if (entry.phase === 'installing') {
    glyph = <Loader2 size={15} strokeWidth={1.8} className="spin" aria-hidden="true" />
  } else if (offer) {
    glyph = <ProviderIcon providerId={iconIdOf({ driver: offer.driver, instanceId: offer.instanceId })} size={16} />
  } else {
    glyph = <KindIcon size={15} strokeWidth={1.8} aria-hidden="true" />
  }

  const actions: ReactNode[] = []
  if (update) {
    const hasNotes = Boolean(notes?.some((group) => group.items.length > 0))
    // Skip is under the notes, so an update without notes opens too.
    if ((hasNotes || entry.phase === 'available') && !releaseAbove && entry.phase !== 'installing') {
      actions.push(
        <button key="notes" type="button" className={`downloads-icon-btn${notesOpen ? ' pressed' : ''}`}
          title="What's changed" aria-label="What's changed" aria-expanded={notesOpen} onClick={onToggleNotes}>
          <Info size={14} />
        </button>
      )
    }
    if (entry.phase === 'available') {
      actions.push(<IconAction key="download" label="Download update" accent onClick={() => void updateActions.download()}><Download size={14} /></IconAction>)
    } else if (entry.phase === 'failed') {
      actions.push(<IconAction key="retry" label="Try again" onClick={() => downloadsActions.retry(entry)}><RotateCcw size={14} /></IconAction>)
    } else if (entry.phase === 'ready') {
      actions.push(<button key="restart" type="button" className="downloads-btn" onClick={onInstall}>Restart to update</button>)
    }
  } else if (offer && entry.phase === 'available') {
    if (!offer.manual) actions.push(<IconAction key="update" label={`Update ${entry.label} · applies to new runs`} accent onClick={() => void downloadsActions.updateAgent(entry)}><ArrowUp size={14} /></IconAction>)
  } else if ((offer || entry.kind === 'driver') && active) {
    // An agent update runs a package manager to the end, and Cua Driver's its installer: only an update still waiting
    // (for running chats), with nothing changed yet, is cancelled from here.
    if (offer && entry.waiting) actions.push(<IconAction key="cancel" label="Cancel update" onClick={() => downloadsActions.cancel(entry)}><X size={14} /></IconAction>)
  } else if (active) {
    actions.push(<IconAction key="cancel" label="Cancel download" onClick={() => downloadsActions.cancel(entry)}><X size={14} /></IconAction>)
  } else if (entry.phase === 'failed') {
    actions.push(<IconAction key="retry" label="Try again" onClick={() => downloadsActions.retry(entry)}><RotateCcw size={14} /></IconAction>)
    actions.push(<IconAction key="dismiss" label="Dismiss" onClick={() => downloadsActions.dismiss(entry.id)}><X size={14} /></IconAction>)
  } else if (entry.phase === 'done' && !offer && entry.kind !== 'driver') {
    actions.push(<IconAction key="open" label="Open Speech settings" onClick={() => onOpen('speech')}><Settings size={14} /></IconAction>)
  } else if (entry.phase === 'cancelled') {
    actions.push(entry.operation === 'update'
      ? <IconAction key="again" label="Try again" onClick={() => downloadsActions.retry(entry)}><RotateCcw size={14} /></IconAction>
      : <IconAction key="again" label="Download again" onClick={() => downloadsActions.retry(entry)}><Download size={14} /></IconAction>)
  }

  return (
    <li className="downloads-row-item">
      <div className="downloads-row" data-phase={entry.phase}>
        <span className="downloads-row-glyph">{glyph}</span>
        <span className="downloads-row-text" title={KIND_LABEL[entry.kind]}>
          <span className="downloads-row-name">{entry.label}</span>
          <span title={bad ? entry.error : active ? entry.message : undefined} className={`downloads-row-detail${bad ? ' downloads-bad' : ''}`} role={bad ? 'alert' : undefined}>
            {downloadDetail(entry, notApplied)}
          </span>
          {offer?.manual && entry.phase === 'available' && <span className="downloads-row-note">Update manually</span>}
        </span>
        {actions.length > 0 && <span className="downloads-row-actions">{actions}</span>}
      </div>
      {offer?.manual && offer.command && entry.phase === 'available' && <CommandLine command={offer.command} />}
      {update && !releaseAbove && notesOpen && notes && <ReleaseNotes state={{ releaseNotes: notes, omittedReleaseCount: omitted }} />}
      {update && !releaseAbove && notesOpen && entry.phase === 'available' && <SkipUpdate onSkipped={onHide} />}
    </li>
  )
}

function OfflineComputers({ rows }: { rows: readonly ComputerUpdateRow[] }) {
  const tooltipId = useId()
  const anchorRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [dismissed, setDismissed] = useState(false)
  const open = !dismissed && (hovered || focused)
  const names = rows.map((row) => row.name).join(', ')
  const style = useFloatingPosition({ open, anchorRef, contentRef, placement: 'above-start', gap: 0, deps: [names] })

  useEffect(() => {
    if (!open) return
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setDismissed(true)
    }
    window.addEventListener('keydown', dismiss, true)
    return () => window.removeEventListener('keydown', dismiss, true)
  }, [open])

  return (
    <div
      ref={anchorRef}
      className="downloads-offline"
      tabIndex={0}
      aria-describedby={open ? tooltipId : undefined}
      onMouseEnter={() => { setHovered(true); setDismissed(false) }}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => { setFocused(true); setDismissed(false) }}
      onBlur={() => setFocused(false)}
    >
      <span className="downloads-offline-label">
        <span className="downloads-offline-icon" aria-hidden="true"><Server size={14} /></span>
        Offline
      </span>
      <span className="downloads-offline-names">{names}</span>
      {open && (
        <FloatingPortal>
          <div ref={contentRef} id={tooltipId} role="tooltip" className="app-tooltip downloads-offline-tooltip" style={style}
            onPointerDown={(event) => event.stopPropagation()}>
            <strong>These devices have to be updated manually as they are offline</strong>
            <ul>{rows.map((row) => <li key={row.node}>{row.name}</li>)}</ul>
          </div>
        </FloatingPortal>
      )}
    </div>
  )
}

/** Update everywhere under way or finished: one compact row per computer, with retry on a failed one, until dismissed. */
function RolloutRows({ entry }: { entry: DownloadEntry }) {
  const rollout = entry.rollout!
  const error = useRolloutStore((s) => s.error)
  const active = entry.phase === 'downloading' || entry.phase === 'installing'
  // Cancel stops the computers that have not started installing; nothing can be cancelled once this one restarts.
  const cancellable = rollout.step === 'preparing' || rollout.step === 'installing'
  return (
    <li className="downloads-row-item">
      <div className="downloads-row" data-phase={entry.phase}>
        <span className="downloads-row-glyph">
          {active ? <Loader2 size={15} strokeWidth={1.8} className="spin" aria-hidden="true" />
            : entry.phase === 'failed' ? <CircleAlert size={15} strokeWidth={1.8} className="downloads-bad" aria-hidden="true" />
              : entry.phase === 'done' ? <Check size={15} strokeWidth={2.2} className="downloads-ok" aria-hidden="true" />
                : <Info size={15} strokeWidth={1.8} aria-hidden="true" />}
        </span>
        <span className="downloads-row-text" title={`Update everywhere to ${formatVersion(rollout.version)}`}>
          <span className="downloads-row-name">{entry.label}</span>
          <span className={`downloads-row-detail${error ? ' downloads-bad' : ''}`} title={error}>{error ?? formatVersion(rollout.version)}</span>
        </span>
        <span className="downloads-row-actions">
          {cancellable && <IconAction label="Cancel" onClick={() => void rolloutActions.cancel()}><X size={14} /></IconAction>}
          {!active && <IconAction label="Dismiss" onClick={() => downloadsActions.dismiss(entry.id)}><X size={14} /></IconAction>}
        </span>
      </div>
      <ul className="downloads-rollout" aria-label="Computers">
        {rollout.rows.map((row) => {
          const tone = rowTone(row)
          const reason = rowReason(row)
          const detail = [row.from ? `${formatVersion(row.from)} → ${formatVersion(rollout.version)}` : undefined, row.error].filter(Boolean).join(' · ')
          return (
            <li key={row.node} className="downloads-rollout-row" data-tone={tone} title={detail || undefined}>
              <span className="downloads-rollout-name">{rowName(row)}</span>
              <span className="downloads-rollout-status">{rowStatus(row)}</span>
              {canRetryRow(row) && rollout.confirmedAt
                ? <IconAction label={`Try ${rowName(row)} again`} onClick={() => void rolloutActions.retry(row.node)}><RotateCcw size={13} /></IconAction>
                : <span className="downloads-rollout-spacer" aria-hidden="true" />}
              {reason && <span className="downloads-rollout-reason">{reason}</span>}
            </li>
          )
        })}
      </ul>
    </li>
  )
}
