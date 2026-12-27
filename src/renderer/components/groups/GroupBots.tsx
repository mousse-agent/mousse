import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { GroupOwnBotCalls } from '../../../shared/groups'
import { useBotsStore } from '../../stores/botsStore'
import { useGroupsStore, type GroupBotRemoval, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'
import { parseWireBotLook } from './groupBotLooks'
import { RosterAvatar } from './GroupEditors'

type Request = (method: string, input: unknown) => Promise<unknown>
type Notes = GroupOwnBotCalls['groups.bots.notes'][1]

const defaultRequest: Request = (method, input) =>
  window.mousse.platformRequest.request(method as never, input as never)
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code
/** Outcomes that may have committed: the same opId is read back, never sent again. */
const UNCERTAIN = new Set([
  'uncertain',
  'unavailable',
  'offline',
  'timeout',
  'service_timeout',
  'service_connection_lost',
  'service_reconnecting'
])
const NO_NOTES: Notes = { bots: [] }

function removeError(error: unknown, name: string) {
  const code = codeOf(error)
  if (code === 'stale_revision' || code === 'revision_conflict') return 'This Group changed. Try again.'
  if (code === 'access_denied' || code === 'forbidden') return 'You can’t remove this bot from this computer.'
  if (code === 'update_required') return 'This server needs an update before it can do this.'
  return `Couldn’t remove ${name}. Try again.`
}

/**
 * What is left of your own bots in a Group, where they no longer answer: take one out, and delete what this computer's
 * bots noted there. A removal is frozen with its opId in the Groups store until it has an answer, so closing Group info
 * keeps it; a lost one is read back with `groups.commands.status`, never sent again (Rule 4). It is offered only where
 * the chat Group client does both (Rule 7). The notes are on this computer: they need neither the client nor its server.
 */
export function GroupBots({
  view,
  onChanged,
  online = true,
  request = defaultRequest
}: {
  view: GroupView
  /** Removals stay off until this is done: the next one needs the Group's new revision. */
  onChanged: () => void | Promise<void>
  online?: boolean
  request?: Request
}) {
  const { group } = view
  const { groupId } = group
  const canRemove = useGroupsStore((s) => s.botOps) && !group.hosted
  const runs = canRemove ? group.bots.filter((b) => b.ownerMemberId === group.myMemberId) : []
  const localBots = useBotsStore((s) => s.bots)
  const [notes, setNotes] = useState(NO_NOTES)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [confirmRemove, setConfirmRemove] = useState<(typeof runs)[number] | null>(null)
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  const removal = useGroupsStore((s) => s.botRemovals.get(groupId))
  const freeze = (next: GroupBotRemoval | null) => useGroupsStore.getState().setBotRemoval(groupId, next)
  const shown = useRef(groupId)
  shown.current = groupId

  const load = useCallback(async () => {
    const read = (await request('groups.bots.notes', { groupId })) as Notes
    if (shown.current === groupId) setNotes(read)
  }, [groupId, request])

  useEffect(() => {
    setNotes(NO_NOTES)
    setDeleting(null)
    setConfirmRemove(null)
    setAlert(null)
    let active = true
    void load().catch(() => {
      if (active) setAlert('Couldn’t read what your bots noted here.')
    })
    return () => {
      active = false
    }
  }, [load])

  async function finish() {
    freeze(null)
    setAlert(null)
    await onChanged()
  }

  async function remove(next: GroupBotRemoval) {
    freeze(next)
    setBusy(true)
    setAlert(null)
    try {
      await request('groups.bots.own.remove', {
        groupId,
        opId: next.opId,
        expectedRevision: group.revision,
        botId: next.botId
      })
      await finish()
    } catch (error) {
      // A refusal is final: the removal is forgotten. One that may have committed stays frozen.
      if (!UNCERTAIN.has(codeOf(error) ?? '')) {
        freeze(null)
        setAlert(removeError(error, next.name))
      }
    } finally {
      setBusy(false)
    }
  }

  async function checkAgain() {
    if (!removal) return
    setBusy(true)
    setAlert(null)
    try {
      await request('groups.commands.status', { groupId, opId: removal.opId })
      await finish()
    } catch (error) {
      // Only an explicit "never journaled" settles it as not done. A denied lookup is not proof: it stays frozen.
      if (codeOf(error) === 'unknown_operation') {
        freeze(null)
        setAlert('It wasn’t removed. Try again.')
      } else {
        setAlert('Still couldn’t confirm. Try again in a moment.')
      }
    } finally {
      setBusy(false)
    }
  }

  async function deleteNotes(mousseBotId: string) {
    setBusy(true)
    setAlert(null)
    try {
      await request('groups.bots.notes.clear', { groupId, mousseBotId, account: notes.account })
      setDeleting(null)
      await load()
    } catch (error) {
      if (codeOf(error) === 'stale_revision') {
        setDeleting(null)
        setAlert('You are signed in as someone else now, so nothing was deleted.')
        await load().catch(() => setNotes(NO_NOTES))
      } else setAlert('Couldn’t delete the notes. Try again.')
    } finally {
      setBusy(false)
    }
  }

  if (!runs.length && !notes.bots.length && !removal && !alert) return null
  return (
    <>
      <SettingsGroup className="group-bots" title="Your bots here">
        {runs.map((entry) => (
          <SettingsRow
            key={entry.botId}
            className={'group-bot-row' + (entry.inactive ? ' is-inactive' : '')}
            leading={<RosterAvatar name={entry.name} bot look={parseWireBotLook(entry.look)} />}
            title={entry.name}
            description={entry.inactive ? 'Inactive' : undefined}
            control={
              <button
                type="button"
                className="settings-btn danger"
                aria-label={'Remove ' + entry.name}
                disabled={busy || !online || !!removal}
                onClick={() => {
                  setAlert(null)
                  setConfirmRemove(entry)
                }}
              >
                Remove
              </button>
            }
          />
        ))}
        {notes.bots.map(({ mousseBotId, notes: count }) => {
          const bot = localBots.find((b) => b.id === mousseBotId)
          const name = bot?.name ?? 'your bot'
          const some = count === null ? 'notes' : count === 1 ? '1 note' : `${count} notes`
          return (
            <SettingsRow
              key={'notes-' + mousseBotId}
              className="group-bot-row"
              leading={<RosterAvatar name={name} bot look={bot?.look} />}
              title={`Notes ${name} kept`}
              description={
                deleting === mousseBotId
                  ? 'This can’t be undone.'
                  : count === null
                    ? 'Can’t be read right now. They are kept unless you delete them.'
                    : `${some}, encrypted on this computer`
              }
              control={
                deleting === mousseBotId ? (
                  <div className="group-bot-actions">
                    <button type="button" className="settings-btn" disabled={busy} onClick={() => setDeleting(null)}>
                      Keep
                    </button>
                    <button
                      type="button"
                      className="settings-btn danger"
                      disabled={busy}
                      onClick={() => void deleteNotes(mousseBotId)}
                    >
                      Delete {some}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="settings-btn danger"
                    aria-label={`Delete the notes ${name} kept`}
                    disabled={busy}
                    onClick={() => {
                      setAlert(null)
                      setDeleting(mousseBotId)
                    }}
                  >
                    Delete
                  </button>
                )
              }
            />
          )
        })}
        {removal && !busy && (
          <div className="group-bot-notice" role="status">
            <span>Can&apos;t confirm yet that {removal.name} was removed. Check again in a moment.</span>
            <button type="button" className="settings-btn" disabled={!online} onClick={() => void checkAgain()}>
              Check again
            </button>
          </div>
        )}
        {alert && (
          <p className="group-bot-alert" role="alert">
            {alert}
          </p>
        )}
      </SettingsGroup>
      {confirmRemove &&
        createPortal(
          <Modal
            open
            title={'Remove ' + confirmRemove.name + '?'}
            className="group-dialog settings-scope"
            onClose={() => setConfirmRemove(null)}
            footer={
              <>
                <button type="button" className="settings-btn" onClick={() => setConfirmRemove(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="settings-btn danger"
                  aria-label={'Confirm removing ' + confirmRemove.name}
                  disabled={busy || !online || !!removal}
                  onClick={() => {
                    const { botId, name } = confirmRemove
                    setConfirmRemove(null)
                    void remove({ opId: 'bot-' + crypto.randomUUID().replaceAll('-', ''), botId, name })
                  }}
                >
                  Remove
                </button>
              </>
            }
          >
            <p>
              Remove {confirmRemove.name} from {group.name}? What it wrote stays in the channels, and your bot stays on
              this computer.
            </p>
          </Modal>,
          document.body
        )}
    </>
  )
}
