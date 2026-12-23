import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { GROUP_TOOL_MEMORY, isMemoryChoiceOf, type GroupBotBindingRecord } from '../../../shared/groups'
import { SettingsRow, Switch } from '../settings/SettingsRow'
import { Modal } from '../ui/Modal'

/**
 * Whether one of your bots may use its memory when it answers in this Group: what it saved, to read, and notes of this
 * Group alone. Off until you switch it on here, by the account you are signed in with.
 */
export function GroupBotMemoryDialog({
  name,
  groupName,
  bound,
  online,
  request,
  onClose,
  onSaved
}: {
  name: string
  groupName: string
  bound: GroupBotBindingRecord
  online: boolean
  request: (method: string, input: unknown) => Promise<unknown>
  onClose: () => void
  onSaved: () => void
}) {
  const [memory, setMemory] = useState<{ id?: string; notes: number | null; unprotected?: true } | null>(null)
  const [chosen, setChosen] = useState<boolean | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { groupId, botId, mousseBotId } = bound
  const wasOn = (bound.tools ?? []).some((id) => isMemoryChoiceOf(id, memory?.id))
  const on = chosen ?? wasOn

  useEffect(() => {
    let active = true
    void (request('groups.bots.bindings.memory', { groupId, botId, mousseBotId }) as Promise<{ id?: string; notes: number | null; unprotected?: true }>)
      .then((result) => active && setMemory(result))
      .catch(() => active && setError(`Couldn’t read ${name}’s memory here. Close this and try again.`))
    return () => {
      active = false
    }
  }, [groupId, botId, mousseBotId, name, request])

  async function save() {
    // Left on as it was: another window may have switched it off since, and this one never switches it on again.
    if (on && chosen === null) return onSaved()
    setBusy(true)
    setError(null)
    try {
      // Switching it off takes back every choice there is by then, not only those seen here; on is this account's alone.
      await request('groups.bots.bindings.tools.set', { groupId, botId, mousseBotId, on: on && memory?.id ? [memory.id] : [], off: [GROUP_TOOL_MEMORY] })
      onSaved()
    } catch {
      setError('Couldn’t save. Try again.')
      setBusy(false)
    }
  }

  async function deleteNotes() {
    setBusy(true)
    setError(null)
    try {
      await request('groups.bots.bindings.memory.clear', { groupId, botId, mousseBotId, id: memory?.id })
      setMemory((now) => now && { ...now, notes: 0 })
      setDeleting(false)
    } catch (failure) {
      setError((failure as { code?: string })?.code === 'stale_revision' ? 'Something changed since you opened this, so nothing was deleted. Close it and look again.' : 'Couldn’t delete the notes. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const notes = memory ? memory.notes : 0
  return createPortal(
    <Modal
      open
      title={`${name}’s memory here`}
      className="group-dialog settings-scope"
      closeDisabled={busy}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="settings-btn" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="settings-btn ui-btn-primary" disabled={busy || !online || !memory} onClick={() => void save()}>
            Save
          </button>
        </>
      }
    >
      <SettingsRow
        title={`Use memory in ${groupName}`}
        description={`What ${name} saved from your private chats can appear in its answers, and everyone in the channel reads them.`}
        control={<Switch label={`Use memory in ${groupName}`} checked={on} disabled={busy || !online || !memory?.id} onChange={setChosen} />}
      />
      <ul className="group-bot-memory-facts">
        <li>It reads its saved memory: facts about you and its own notes. It can’t change them, or read your chats, their history or saved passwords.</li>
        <li>
          {memory?.unprotected
            ? 'It keeps no notes for this Group now: this computer has no password store to encrypt them with.'
            : 'It keeps notes for this Group, encrypted on this computer. They are used in any channel of this Group, and nowhere else.'}
        </li>
        <li>Anyone who can mention it can ask what it remembers.</li>
      </ul>
      {notes !== 0 && (
        <SettingsRow
          title="Group notes"
          description={deleting ? 'This can’t be undone.' : notes === null ? 'Can’t be read right now. They are kept unless you delete them.' : `${notes} saved${wasOn ? '' : ', not used while memory is off'}`}
          control={
            deleting ? (
              <div className="group-bot-actions">
                <button type="button" className="settings-btn" disabled={busy} onClick={() => setDeleting(false)}>
                  Keep
                </button>
                <button type="button" className="settings-btn danger" disabled={busy} onClick={() => void deleteNotes()}>
                  Delete {notes === null ? 'notes' : notes === 1 ? '1 note' : `${notes} notes`}
                </button>
              </div>
            ) : (
              <button type="button" className="settings-btn danger" disabled={busy} onClick={() => setDeleting(true)}>
                Delete
              </button>
            )
          }
        />
      )}
      {memory && !memory.id && <p className="group-bot-dialog-note">Sign in to Mousse ID to change this.</p>}
      {!online && <p className="group-bot-dialog-note">Reconnect to change this.</p>}
      {error && <p role="alert">{error}</p>}
    </Modal>,
    document.body
  )
}
