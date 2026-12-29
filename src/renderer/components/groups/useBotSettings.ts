import { useRef, useState } from 'react'
import type { Responder, ResponderSettings } from '../../../shared/groupResponders'
import type { GroupResponders } from './useGroupResponders'

/** What can be changed of a Group bot here. Its name, and who can ask it, are not among them. */
export type BotChange = Partial<Pick<ResponderSettings, 'instanceId' | 'model' | 'instructions' | 'look'>>

/**
 * One change at a time to a bot this computer runs, sent with all else as it is. What was asked for shows at once, and
 * gives way to what the service says. A save whose answer never came is finished first, exactly as it was sent: until then
 * nothing else can be changed.
 */
export function useBotSettings(bot: Responder | undefined, responders: GroupResponders) {
  const [sending, setSending] = useState<BotChange>()
  const [problem, setProblem] = useState('')
  const busy = useRef(false)
  const waiting = bot && responders.waiting(bot.botId)

  /** Why it was not saved, or nothing: also while that is not known, which `unconfirmed` says. */
  async function save(change: BotChange = {}): Promise<string | undefined> {
    if (!bot || busy.current) return 'Wait until the last change is saved.'
    const { state: _state, computer: _computer, botId, ...settings } = bot
    busy.current = true
    setSending(change)
    setProblem('')
    try {
      const done = await responders.save({ ...settings, ...change }, botId)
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
    shown: bot && { ...bot, ...(waiting ?? {}), ...sending },
    saving: !!sending,
    unconfirmed: waiting && !sending ? problem || 'Can’t confirm yet. Try again to finish.' : undefined,
    locked: !bot || !responders.online || !!responders.busy || !!sending || !!waiting,
    save
  }
}
