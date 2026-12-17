import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  LOCALSTAGING_NOTE_MAX,
  type LocalstagingLeftOut,
  type LocalstagingMark,
  type LocalstagingPanelState,
  type LocalstagingPullRequest,
  type LocalstagingResult,
  type LocalstagingVerdict
} from '../../../shared/localstaging'
import { safeWebUrl } from '../../../shared/pullRequestText'
import { Check, ExternalLink, X } from '../../lib/icons'
import { Segmented, SettingsAdvanced, SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'
import { displayTitle, leftOutReason, shownUnder, splitPullRequests, tally, type LocalstagingFilter } from './localstagingModel'
import '../../styles/localstaging.css'

/** How long "Sent to #N" offers Undo. */
const UNDO_SEND_MS = 5_000
/** A typed note is kept this long after the last key, so it survives a restart. */
const NOTE_SAVE_MS = 400

const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'todo', label: 'Not tried' },
  { value: 'broken', label: 'Broken' }
] as const satisfies ReadonlyArray<{ value: LocalstagingFilter; label: string }>

const api = () => window.mousse?.localstaging

function openOnGitHub(url: string): void {
  const safe = safeWebUrl(url)
  if (safe) window.open(safe, '_blank', 'noopener,noreferrer')
}

function failed(error: string): void {
  showToast({ message: error, tone: 'error' })
}

const short = (sha: string) => sha.slice(0, 7)

function StatusDot({ mark, versionId }: { mark: LocalstagingMark; versionId: string }) {
  const word = mark.verdict === 'works' ? 'Works' : 'Broken'
  const label = mark.versionId === versionId ? word : `${word}, marked in ${mark.versionId}`
  return <span className={`localstaging-dot is-${mark.verdict}`} role="img" aria-label={label} title={label} />
}

function OpenButton({ number, url }: { number: number; url: string }) {
  const label = `Open #${number} on GitHub`
  return (
    <button type="button" className="settings-icon-btn" title={label} aria-label={label} onClick={() => openOnGitHub(url)}>
      <ExternalLink size={14} aria-hidden="true" />
    </button>
  )
}

function PullRequestTitle({ pr, mark, versionId, quiet }: { pr: { number: number; title: string }; mark?: LocalstagingMark; versionId?: string; quiet?: boolean }) {
  return (
    <span className={`localstaging-title${quiet ? ' is-quiet' : ''}`}>
      <span className="localstaging-num">#{pr.number}</span>
      {displayTitle(pr.title)}
      {mark && versionId && <StatusDot mark={mark} versionId={versionId} />}
    </span>
  )
}

/** The note a broken PR gets, and the explicit Send that posts it on the PR. */
function BrokenNote({ pr, mark, busy, onNote, onSend }: {
  pr: LocalstagingPullRequest
  mark: LocalstagingMark
  busy: boolean
  onNote: (note: string) => void
  onSend: (note: string) => void
}) {
  const [note, setNote] = useState(mark.note ?? '')
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef({ note, onNote })
  latest.current = { note, onNote }
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    ref.current?.focus({ preventScroll: true })
    // A note still waiting to be kept when the row closes (marked works, cleared, filtered out) is kept then.
    return () => {
      if (!pending.current) return
      clearTimeout(pending.current)
      pending.current = null
      latest.current.onNote(latest.current.note)
    }
  }, [])
  const change = (value: string) => {
    setNote(value)
    if (pending.current) clearTimeout(pending.current)
    pending.current = setTimeout(() => {
      pending.current = null
      onNote(value)
    }, NOTE_SAVE_MS)
  }
  const send = () => {
    if (pending.current) clearTimeout(pending.current)
    pending.current = null
    onSend(note)
  }
  return (
    <div className="localstaging-note">
      <textarea ref={ref} value={note} maxLength={LOCALSTAGING_NOTE_MAX} placeholder="What went wrong?"
        aria-label={`What went wrong with #${pr.number}`} disabled={busy} onChange={(event) => change(event.target.value)} />
      <div className="localstaging-note-actions">
        <span className="localstaging-note-hint">Posted as a comment on #{pr.number}</span>
        <button type="button" className="settings-btn" disabled={busy || !note.trim()} onClick={send}>
          {busy ? 'Sending…' : `Send to #${pr.number}`}
        </button>
      </div>
    </div>
  )
}

function IncludedRow({ pr, mark, versionId, busy, onMark, onNote, onSend }: {
  pr: LocalstagingPullRequest
  mark?: LocalstagingMark
  versionId: string
  busy: boolean
  onMark: (pr: LocalstagingPullRequest, verdict: LocalstagingVerdict) => void
  onNote: (pr: LocalstagingPullRequest, note: string) => void
  onSend: (pr: LocalstagingPullRequest, note: string) => void
}) {
  const summary = pr.summary && pr.summary !== pr.title ? pr.summary : undefined
  const verdictButton = (verdict: LocalstagingVerdict, label: string, Icon: typeof Check) => {
    const pressed = mark?.verdict === verdict
    return (
      <button type="button" className={`settings-icon-btn localstaging-verdict is-${verdict}`} aria-pressed={pressed}
        title={pressed ? `${label} · press again to clear` : label} aria-label={label} disabled={busy}
        onClick={() => onMark(pr, verdict)}>
        <Icon size={14} aria-hidden="true" />
      </button>
    )
  }
  const comment = mark?.verdict === 'broken' ? mark.comment : undefined
  return (
    <SettingsRow className="localstaging-row"
      title={<PullRequestTitle pr={pr} mark={mark} versionId={versionId} />}
      description={summary || comment ? <>
        {summary && <span className="localstaging-summary">{summary}</span>}
        {comment && <button type="button" className="localstaging-sent" title="Open the comment on GitHub" onClick={() => openOnGitHub(comment.url)}>
          Sent to #{pr.number}
        </button>}
      </> : undefined}
      control={<div className="settings-icon-actions">
        {verdictButton('works', 'Works', Check)}
        {verdictButton('broken', 'Broken', X)}
        <OpenButton number={pr.number} url={pr.url} />
      </div>}>
      {mark?.verdict === 'broken' && !comment
        ? <BrokenNote pr={pr} mark={mark} busy={busy} onNote={(note) => onNote(pr, note)} onSend={(note) => onSend(pr, note)} />
        : undefined}
    </SettingsRow>
  )
}

function LeftOutRow({ pr }: { pr: LocalstagingLeftOut }) {
  return (
    <SettingsRow className="localstaging-row" title={<PullRequestTitle pr={pr} />}
      description={<span className="localstaging-why">{leftOutReason(pr.number, pr.line)}</span>}
      control={<OpenButton number={pr.number} url={pr.url} />} />
  )
}

/**
 * The Localstaging checklist: the PRs in this build, each marked works or broken by the owner. "Broken" opens a note
 * that "Send to #N" posts on the PR, with Undo for a few seconds. PRs that change only tests or docs, and the ones the
 * script left out, are listed apart.
 */
export function LocalstagingPanel({ state, onState }: { state: LocalstagingPanelState; onState: (state: LocalstagingPanelState) => void }) {
  const [filter, setFilter] = useState<LocalstagingFilter>('all')
  const [busy, setBusy] = useState<number | null>(null)
  const { manifest, marks } = state
  const { tryable, quiet } = splitPullRequests(state)
  const counts = tally(state)
  const shown = tryable.filter((pr) => shownUnder(filter, marks[pr.number]))

  const apply = (result: LocalstagingResult | undefined): boolean => {
    if (!result) return false
    if (result.state) onState(result.state)
    if (!result.ok) failed(result.error)
    return result.ok
  }
  const call = async (work: () => Promise<LocalstagingResult> | undefined): Promise<LocalstagingResult | undefined> => {
    try {
      return await work()
    } catch {
      failed('Could not reach Mousse. Try again.')
      return undefined
    }
  }

  const markPr = async (pr: LocalstagingPullRequest, verdict: LocalstagingVerdict) => {
    // Pressing the mark a PR already has clears it.
    const next = marks[pr.number]?.verdict === verdict ? null : verdict
    apply(await call(() => api()?.mark(pr.number, next)))
  }
  const notePr = async (pr: LocalstagingPullRequest, note: string) => {
    apply(await call(() => api()?.note(pr.number, note)))
  }
  const undo = async (pr: LocalstagingPullRequest) => {
    setBusy(pr.number)
    try {
      if (apply(await call(() => api()?.undoSend(pr.number)))) showToast({ message: `Removed the comment on #${pr.number}`, durationMs: 3_000 })
    } finally {
      setBusy(null)
    }
  }
  const send = async (pr: LocalstagingPullRequest, note: string) => {
    setBusy(pr.number)
    let sent = false
    try {
      sent = apply(await call(() => api()?.send(pr.number, note)))
    } finally {
      setBusy(null)
    }
    if (sent) {
      showToast({
        message: `Sent to #${pr.number}`,
        tone: 'success',
        durationMs: UNDO_SEND_MS,
        key: `localstaging-sent-${pr.number}`,
        action: { label: 'Undo', run: () => void undo(pr) }
      })
    }
  }

  const empty = filter === 'todo' ? 'Every PR here is marked.' : filter === 'broken' ? 'Nothing is marked broken.' : 'No PR in this build to try in the app.'
  const built = manifest.builtAt && !Number.isNaN(Date.parse(manifest.builtAt)) ? new Date(manifest.builtAt).toLocaleString() : undefined
  return (
    <div className="localstaging settings-scope">
      <p className="localstaging-build" title={built ? `Built ${built}` : undefined}>
        {[manifest.id, `master ${short(manifest.base)}`, `${manifest.included.length} PR${manifest.included.length === 1 ? '' : 's'}`].join(' · ')}
      </p>

      <SettingsGroup title="Pull requests" className="localstaging-prs"
        description={tryable.length ? <span className="localstaging-tally" aria-live="polite">
          <span><b className="settings-status-ok">{counts.works}</b> works</span>{' '}
          <span><b className="settings-status-bad">{counts.broken}</b> broken</span>{' '}
          <span><b>{counts.todo}</b> not tried</span>
        </span> : undefined}
        action={tryable.length ? <Segmented value={filter} options={FILTERS} onChange={setFilter} ariaLabel="Show" /> : undefined}>
        {shown.map((pr) => (
          <IncludedRow key={`${pr.number}@${pr.head}`} pr={pr} mark={marks[pr.number]} versionId={manifest.id} busy={busy === pr.number}
            onMark={(target, verdict) => void markPr(target, verdict)}
            onNote={(target, note) => void notePr(target, note)}
            onSend={(target, note) => void send(target, note)} />
        ))}
        {!shown.length && <p className="localstaging-empty">{empty}</p>}
      </SettingsGroup>

      {filter === 'all' && quiet.length > 0 && (
        <SettingsGroup title={`Nothing to try in the app · ${quiet.length}`} className="localstaging-quiet">
          {quiet.map((pr) => (
            <SettingsRow key={pr.number} className="localstaging-row" title={<PullRequestTitle pr={pr} quiet />}
              description={pr.summary && pr.summary !== pr.title ? pr.summary : undefined}
              control={<OpenButton number={pr.number} url={pr.url} />} />
          ))}
        </SettingsGroup>
      )}

      {manifest.leftOut.length > 0 && (
        <SettingsAdvanced label={`Left out · ${manifest.leftOut.length}`}>
          <SettingsGroup className="localstaging-left-out">
            {manifest.leftOut.map((pr) => <LeftOutRow key={pr.number} pr={pr} />)}
          </SettingsGroup>
        </SettingsAdvanced>
      )}
    </div>
  )
}

/** The Localstaging dialog, over the whole window (outside the rail's stacking). */
export function LocalstagingDialog({ state, onState, onClose }: {
  state: LocalstagingPanelState
  onState: (state: LocalstagingPanelState) => void
  onClose: () => void
}) {
  return createPortal(
    <Modal open title="Localstaging" className="localstaging-dialog" onClose={onClose}>
      <LocalstagingPanel state={state} onState={onState} />
    </Modal>,
    document.body
  )
}
