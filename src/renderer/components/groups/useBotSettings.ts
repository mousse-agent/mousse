import { useRef, useState } from 'react'
import type { Responder, ResponderSettings } from '../../../shared/groupResponders'
import type { GroupResponders } from './useGroupResponders'

/** What can be changed of a Group bot here. Its name, and who can ask it, are not among them. */
export type BotChange = Partial<Pick<ResponderSettings, 'instanceId' | 'model' | 'instructions' | 'look'>>

/**
 * One change at a time to a bot of this person, sent to the computer that runs it with all else as it is. What was asked for shows at once, and
 * gives way to what the service says. A save whose answer never came is finished first, exactly as it was sent: until then
 * nothing else can be changed.
 */
export function useBotSettings(bot: Responder | undefined, responders: GroupResponders) {
  const [sending, setSending] = useState<BotChange>()
  const [problem, setProblem] = useState('')
  /** What was saved since the list was read. The next change starts from it, or it would put the one before back. */
  const [saved, setSaved] = useState<{ over: GroupResponders['listed']; change: BotChange }>()
  const busy = useRef(false)
  const listed = useRef(responders.listed)
  listed.current = responders.listed
  const newer = saved?.over === responders.listed ? saved?.change : undefined
  const waiting = bot && responders.waiting(bot.botId)

  /** Why it was not saved, or nothing: also while that is not known, which `unconfirmed` says. */
  async function save(change: BotChange = {}): Promise<string | undefined> {
    if (!bot || busy.current) return 'Wait until the last change is saved.'
    const { state: _state, computer: _computer, botId, ...settings } = { ...bot, ...newer }
    // Without a change it is the one that was never answered, exactly as it was sent.
    const { instanceId, model, instructions, look } = waiting ?? { ...settings, ...change }
    busy.current = true
    setSending(change)
    setProblem('')
    try {
      const done = await responders.save({ ...settings, ...change }, botId)
      if (done === 'saved') setSaved({ over: listed.current, change: { instanceId, model, instructions, ...(look ? { look } : {}) } })
      // What was written stays for when it is opened again.
      if (done === 'left') return 'It wasn’t saved.'
      if (typeof done === 'string') return
      if (!done.unanswered) return done.error
      setProblem(done.error)
    } finally {
      busy.current = false
      setSending(undefined)
    }
  }

  return {
    /** The bot as it is shown: with what is being saved, or was sent and not answered. */
    shown: bot && { ...bot, ...newer, ...(waiting ?? {}), ...sending },
    /** The same without what is not saved: what resuming goes on with. */
    latest: bot && { ...bot, ...newer },
    saving: !!sending,
    unconfirmed: waiting && !sending ? problem || 'Can’t confirm yet. Try again to finish.' : undefined,
    locked: !bot || !!bot.computer?.offline || !responders.online || !!responders.busy || !!sending || !!waiting,
    save
  }
}
