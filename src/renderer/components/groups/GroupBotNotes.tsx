import { useCallback, useEffect, useRef, useState } from 'react'
import { DEFAULT_BOT_LOOK } from '../../../shared/bots/personal/look'
import type { GroupBotNotesCalls } from '../../../shared/groups'
import { useBotsStore } from '../../stores/botsStore'
import { BotFace } from '../bots/face/BotFace'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'

type Notes = GroupBotNotesCalls['groups.bots.notes'][1]
const NO_NOTES: Notes = { bots: [] }
const request = (method: keyof GroupBotNotesCalls, input: unknown) =>
  window.mousse.platformRequest.request(method as never, input as never)

/**
 * What this computer's bots noted in a Group while they answered there, for their owner to delete. The notes are on this
 * computer, so this works offline too.
 */
export function GroupBotNotes({ groupId }: { groupId: string }) {
  const localBots = useBotsStore((s) => s.bots)
  const [notes, setNotes] = useState(NO_NOTES)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  const shown = useRef(groupId)
  shown.current = groupId

  const load = useCallback(async () => {
    const read = (await request('groups.bots.notes', { groupId })) as Notes
    if (shown.current === groupId) setNotes(read)
  }, [groupId])

  useEffect(() => {
    setNotes(NO_NOTES)
    setDeleting(null)
    setAlert(null)
    let active = true
    void load().catch(() => {
      if (active) setAlert('Couldn’t read what your bots noted here.')
    })
    return () => {
      active = false
    }
  }, [load])

  async function clear(mousseBotId: string) {
    const say = (text: string) => shown.current === groupId && setAlert(text)
    setBusy(true)
    setAlert(null)
    try {
      await request('groups.bots.notes.clear', { groupId, mousseBotId, account: notes.account })
      setDeleting(null)
      await load()
    } catch (error) {
      if ((error as { code?: string } | null)?.code === 'stale_revision') {
        setDeleting(null)
        say('You are signed in as someone else now, so nothing was deleted.')
        await load().catch(() => shown.current === groupId && setNotes(NO_NOTES))
      } else say('Couldn’t delete the notes. Try again.')
    } finally {
      setBusy(false)
    }
  }

  if (!notes.bots.length && !alert) return null
  return (
    <SettingsGroup className="group-bots" title="Notes your bots kept">
      {notes.bots.map(({ mousseBotId, notes: count }) => {
        const bot = localBots.find((b) => b.id === mousseBotId)
        const name = bot?.name ?? 'Your bot'
        const some = count === null ? 'notes' : count === 1 ? '1 note' : `${count} notes`
        const asking = deleting === mousseBotId
        return (
          <SettingsRow
            key={mousseBotId}
            className="group-bot-row"
            leading={<BotFace look={bot?.look ?? DEFAULT_BOT_LOOK} state="idle" size={28} view="head" still />}
            title={name}
            description={
              asking
                ? 'This can’t be undone.'
                : count === null
                  ? 'Can’t be read right now. They are kept unless you delete them.'
                  : `${some}, encrypted on this computer`
            }
            control={
              asking ? (
                <div className="group-bot-actions">
                  <button type="button" className="settings-btn" disabled={busy} onClick={() => setDeleting(null)}>
                    Keep
                  </button>
                  <button type="button" className="settings-btn danger" disabled={busy} onClick={() => void clear(mousseBotId)}>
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
      {alert && (
        <p className="group-bot-alert" role="alert">
          {alert}
        </p>
      )}
    </SettingsGroup>
  )
}
