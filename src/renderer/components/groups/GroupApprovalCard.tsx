import { useEffect, useId, useState } from 'react'
import type { ApprovalCard, ApprovalDecision } from '../../../shared/groupPermissions'
import { AlertTriangle, FileText, X } from '../../lib/icons'
import { changePermissions, permissionsChanged, showCard } from '../../stores/groupPermissions'
import { useGroupsStore } from '../../stores/groupsStore'
import { useServerAway } from './GroupAudience'
import { willRead } from './readerWords'
import { CANT_CONFIRM, readAtEnd, refusedWords } from './groupNotices'

const size = (bytes: number) =>
  bytes < 1000 ? `${bytes} B` : bytes < 1e6 ? `${Math.round(bytes / 1000)} KB` : `${(bytes / 1e6).toFixed(1)} MB`
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const NOTHING: Record<NonNullable<ApprovalCard['nothing']>, (bot: string) => string> = {
  not_found: (bot) => `${bot} found nothing in your notes for this.`,
  failed: (bot) => `${bot} could not write an answer.`,
  too_long: (bot) => `${bot}’s answer is too long to be offered.`,
  others_source: () => 'This includes something you can’t share here. Nothing was sent.'
}
const CHANGES = { readers: 'who can read it', question: 'the question', text: 'the answer', rights: 'who can ask', source: 'what it is based on' }

/**
 * A bot's answer from its owner's private notes, before it goes out. Only the owner's own app gets one, and it is drawn
 * here by Mousse, outside every message. What it shows is all of it: the whole text, every file, the real readers.
 */
export function GroupApprovalCard({ card, me, botName }: { card: ApprovalCard; me: string; botName: string }) {
  const [busy, setBusy] = useState(false)
  /** What was pressed and never answered: only that can be sent again. */
  const [waiting, setWaiting] = useState<ApprovalDecision | 'revise'>()
  const [problem, setProblem] = useState('')
  /** Not taken as it was, by the card it was said of: another card says itself what changed. */
  const [declined, setDeclined] = useState<{ digest: string; words: string }>()
  const [editing, setEditing] = useState<string>()
  const [fewer, setFewer] = useState<string[]>()
  const title = useId()
  const away = useServerAway()
  const { approvalId, digest, audience, groupId, state } = card
  const approvalsUncapped = useGroupsStore((s) => s.uncapped.get(groupId)?.approvals === true)
  const ends = state === 'today' ? card.until : state === 'open' || state === 'nothing' ? card.expires : undefined
  useEffect(() => readAtEnd(groupId, 'approvals', ends), [groupId, ends])
  const settled = (answer: Awaited<ReturnType<typeof changePermissions<'groups.approvals.decide' | 'groups.approvals.revise' | 'groups.approvals.end'>>>, what: typeof waiting) => {
    setBusy(false)
    if ('unknown' in answer) {
      setWaiting(what)
      return setProblem(CANT_CONFIRM)
    }
    // Nothing was sent now. What an earlier press left open stays open.
    if ('refused' in answer && answer.refused === 'not_confirmed') return setProblem(waiting ? CANT_CONFIRM : refusedWords(answer.refused))
    setWaiting(undefined)
    if ('refused' in answer) {
      const { refused } = answer
      if (refused === 'approval_void' && what)
        setDeclined({
          digest,
          words: editing === undefined ? 'This can’t be done with this card. Nothing was sent.' : 'This text can’t be used as it is. Nothing was sent. Take out hidden or unusual characters.'
        })
      else if (refused === 'stale_revision') setProblem('This card just changed. Check it before you try again.')
      else if (refused !== 'approval_void' && refused !== 'expired') setProblem(refusedWords(refused))
      // Whatever it is now, the service has it.
      return permissionsChanged({ groupId: card.groupId, what: 'approvals' })
    }
    setEditing(undefined)
    setFewer(undefined)
    // A revised one has its own ID, and takes the place of this one.
    showCard(answer.done, approvalId)
  }
  const begin = () => {
    setBusy(true)
    setProblem('')
    setDeclined(undefined)
  }
  async function decide(decision: ApprovalDecision) {
    begin()
    settled(await changePermissions('groups.approvals.decide', approvalId, { approvalId, digest, decision }), decision)
  }
  async function revise(change: { text?: string; memberIds?: string[]; withoutOthersSource?: true }) {
    begin()
    settled(await changePermissions('groups.approvals.revise', approvalId, { approvalId, digest, ...change }), 'revise')
  }
  async function end() {
    begin()
    settled(await changePermissions('groups.approvals.end', approvalId, { approvalId }), undefined)
  }

  if (card.state === 'today')
    return (
      <div className="group-request">
        <p role="status">
          {botName} can repeat this answer here until {clock(card.until!)}.
        </p>
        <span className="group-request-does">
          <button type="button" disabled={busy} onClick={() => void end()}>
            End now
          </button>
        </span>
        {problem && <p role="alert">{problem}</p>}
      </div>
    )
  if (card.state === 'sending')
    return (
      <div className="group-request">
        <p role="status">Sending your answer…</p>
        {/* Its answer was lost, and the same press sent again is what finishes it. */}
        {(waiting === 'once' || waiting === 'today') && (
          <span className="group-request-does">
            <button type="button" disabled={busy} onClick={() => void decide(waiting)}>
              Try again
            </button>
          </span>
        )}
        {problem && <p role="alert">{problem}</p>}
      </div>
    )
  if (card.state !== 'open' && card.state !== 'nothing' && card.state !== 'void') return null

  const off = (what: ApprovalDecision | 'revise') => busy || (waiting !== undefined && waiting !== what)
  // Names that may be old are not shown, and nothing goes to readers nobody can name.
  const known = !audience.unconfirmed && !away
  // Where everyone reads it, the service may leave the names out: there is nobody to take off a list.
  // Nor in a channel: people who join later read it too, and the service takes no smaller choice there.
  const removable = !known || audience.everyone || audience.laterReadEarlier ? [] : audience.readers.filter((r) => (r.why === 'chosen' || r.why === 'member') && r.memberId !== card.askerId)
  const readers = fewer ? { ...audience, readers: audience.readers.filter((r) => !fewer.includes(r.memberId)) } : audience
  const nothing = card.state === 'nothing'
  return (
    <section className="group-approval" aria-labelledby={title} data-mousse-decision="">
      <header>
        <h3 id={title}>
          {botName} wants to answer {card.askerName}
        </h3>
        {nothing && (
          <button type="button" className="settings-icon-btn" title="Close" aria-label="Close this card" disabled={off('reject')} onClick={() => void decide('reject')}>
            <X size={14} />
          </button>
        )}
      </header>
      <blockquote dir="auto">{card.question}</blockquote>
      {card.state === 'void' && (
        <p className="group-approval-changed" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          Something changed, so this was not sent. Check it again.
        </p>
      )}
      {card.state !== 'void' && !!card.changed?.length && (
        <p className="group-approval-changed" role="status">
          <AlertTriangle size={14} aria-hidden="true" />
          Changed since the last card: {card.changed.map((what) => CHANGES[what]).join(', ')}.
        </p>
      )}
      {nothing ? (
        <>
          <p>{NOTHING[card.nothing ?? 'failed'](botName)}</p>
          {card.nothing === 'others_source' && (
            <footer>
              <button type="button" className="settings-btn" disabled={off('reject')} onClick={() => void decide('reject')}>
                Reject
              </button>
              <button type="button" className="settings-btn" disabled={off('revise')} onClick={() => void revise({ withoutOthersSource: true })}>
                Try without it
              </button>
            </footer>
          )}
        </>
      ) : (
        <>
          {editing === undefined ? (
            <div className="group-approval-answer" data-changed={card.changed?.includes('text') || undefined} dir="auto">
              {card.text}
            </div>
          ) : (
            <textarea aria-label="Answer" value={editing} maxLength={approvalsUncapped ? undefined : 4000} disabled={busy} onChange={(e) => setEditing(e.target.value)} />
          )}
          {!!card.files.length && (
            <ul className="group-approval-files" aria-label="Files">
              {card.files.map((file, i) => (
                <li key={i}>
                  {file.preview ? <img src={file.preview} alt="" /> : <FileText size={14} aria-hidden="true" />}
                  <span dir="auto">{file.name}</span>
                  <small>
                    {size(file.bytes)}
                    {file.hiddenDetails && ' · May contain hidden details'}
                  </small>
                </li>
              ))}
            </ul>
          )}
          <div className="group-approval-readers" data-changed={card.changed?.includes('readers') || undefined}>
            <p>
              <strong>Who will read this:</strong> {known ? willRead(readers, me, card.botId) : 'Can’t check right now.'}
            </p>
            {!!removable.length && !fewer && editing === undefined && card.state !== 'void' && (
              <button type="button" className="group-approval-quiet" disabled={off('revise')} onClick={() => setFewer([])}>
                Choose fewer
              </button>
            )}
          </div>
          {fewer && (
            <ul className="group-approval-fewer">
              {removable.map((r) => (
                <li key={r.memberId}>
                  <label>
                    <input
                      type="checkbox"
                      checked={!fewer.includes(r.memberId)}
                      disabled={busy}
                      onChange={(e) => setFewer(e.target.checked ? fewer.filter((id) => id !== r.memberId) : [...fewer, r.memberId])}
                    />
                    {r.name}
                  </label>
                </li>
              ))}
            </ul>
          )}
          {editing !== undefined || fewer ? (
            <footer>
              <span>Makes a new card. Nothing is sent yet.</span>
              <button type="button" className="settings-btn" disabled={busy} onClick={() => (setEditing(undefined), setFewer(undefined))}>
                Back
              </button>
              <button
                type="button"
                className="settings-btn"
                disabled={off('revise') || (editing !== undefined ? !editing.trim() || editing === card.text : !known || !fewer?.length)}
                onClick={() => void revise(editing !== undefined ? { text: editing } : { memberIds: readers.readers.map((r) => r.memberId) })}
              >
                Make new card
              </button>
            </footer>
          ) : card.state === 'void' ? (
            <footer>
              <button type="button" className="settings-btn" disabled={off('reject')} onClick={() => void decide('reject')}>
                Reject
              </button>
              <button type="button" className="settings-btn" disabled={busy || !!waiting} onClick={() => permissionsChanged({ groupId: card.groupId, what: 'approvals' })}>
                Check again
              </button>
            </footer>
          ) : (
            <footer>
              <button type="button" className="group-approval-quiet" disabled={busy || !!waiting} onClick={() => setEditing(card.text)}>
                Edit
              </button>
              <button type="button" className="settings-btn" disabled={off('reject')} onClick={() => void decide('reject')}>
                Reject
              </button>
              {card.canToday && (
                <button
                  type="button"
                  className="settings-btn"
                  title={`${botName} can repeat exactly this answer, in this conversation, until midnight`}
                  disabled={!known || off('today')}
                  onClick={() => void decide('today')}
                >
                  Allow for Today
                </button>
              )}
              <button type="button" className="settings-btn ui-btn-primary" title="Sends exactly this, once" disabled={!known || off('once')} onClick={() => void decide('once')}>
                Allow Once
              </button>
            </footer>
          )}
        </>
      )}
      {(problem || declined?.digest === digest) && <p role="alert">{problem || declined!.words}</p>}
    </section>
  )
}
