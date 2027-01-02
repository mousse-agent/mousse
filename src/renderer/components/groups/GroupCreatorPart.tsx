import { useCallback, useEffect, useRef, useState } from 'react'
import type { GroupCreatorCalls, GroupCreatorShown } from '../../../shared/groupCreator'
import type { GroupInfo } from '../../../shared/groups'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'

const request = <M extends keyof GroupCreatorCalls>(method: M, input: GroupCreatorCalls[M][0]) =>
  window.mousse.platformRequest.request<GroupCreatorCalls[M][1]>(method, input)

/** The bot that made this Group for its owner and has their say in it, and the way to end that, also offline. */
export function GroupCreatorPart({ groupId, bots }: { groupId: string; bots: GroupInfo['bots'] }) {
  const [shown, setShown] = useState<GroupCreatorShown | null>(null)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  /** The latest read. An answer to an earlier one, or for another Group, shows nothing. */
  const latest = useRef(0)
  const load = useCallback(async () => {
    const mine = ++latest.current
    // Signed out, or a service from before this: there is nothing to show.
    const read = await request('groups.creator.read', { groupId }).catch(() => null)
    if (latest.current === mine) setShown(read)
  }, [groupId])
  useEffect(() => {
    setShown(null)
    setAsking(false)
    setBusy(false)
    setAlert(null)
    void load()
    return () => {
      latest.current++
    }
  }, [load])
  if (!shown || (!shown.creator && !shown.unreadable)) return null
  const { account, creator } = shown

  async function end() {
    const mine = latest.current
    setBusy(true)
    setAlert(null)
    let failed = false
    try {
      await request('groups.creator.end', { groupId, account, ...(creator ? { botId: creator.botId } : {}) })
    } catch {
      failed = true
    }
    if (latest.current !== mine) return
    setBusy(false)
    setAsking(false)
    if (failed) setAlert('Couldn’t end it. Try again.')
    await load()
  }

  const name = creator ? bots.find((bot) => bot.botId === creator.botId)?.name ?? 'A bot that left' : 'Can’t be read right now'
  return (
    <SettingsGroup
      className="group-bots"
      title="Bot that made this Group"
      action={
        <div className="group-bot-actions">
          {asking ? <button type="button" className="settings-btn" disabled={busy} onClick={() => setAsking(false)}>Keep</button> : null}
          <button type="button" className="settings-btn danger" disabled={busy} aria-label={asking ? undefined : `End what ${name} may do as the bot that made this Group`}
            onClick={() => (asking ? void end() : setAsking(true))}>
            {asking ? 'End it' : 'End'}
          </button>
        </div>
      }
    >
      <SettingsRow
        className="group-bot-row"
        title={name}
        description={!creator ? 'No bot has it until it can be read again.'
          : asking ? 'It stays in the Group, and can then do only what your other bots can. What it already told stays.'
            : ['When you ask it something, it can propose changes to this Group. Each of them needs your yes.',
                creator.reads && shown.reading && 'It can also read every channel you can read, and decides what it tells in its own.',
                creator.work && shown.working && 'It can also give work to your bots in other channels.'].filter(Boolean).join(' ')}
      />
      {alert && <p className="group-bot-alert" role="alert">{alert}</p>}
    </SettingsGroup>
  )
}
