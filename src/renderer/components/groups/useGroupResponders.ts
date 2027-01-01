import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  Responder,
  ResponderCalls,
  ResponderChange,
  ResponderComputerCalls,
  ResponderPlace,
  ResponderSettings
} from '../../../shared/groupResponders'
import { refusal, settled, useGroupsStore, type GroupView } from '../../stores/groupsStore'

type Listed = ResponderCalls['groups.responders.list'][1]
type Calls = Omit<ResponderCalls, 'groups.responders.pause'> & Pick<ResponderComputerCalls, 'groups.responders.pause'>
const request = <M extends keyof Calls>(method: M, input: Calls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<Calls[M][1]>
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code

export const INSTRUCTIONS_MAX = 2000
const OTHER_ACCOUNT = 'You are signed in as someone else now'

/**
 * Whether a bot can be added where this person is: every member may add one to #general, and only who manages a private
 * channel lets one in. A server takes no bot's message in a channel where only admins post.
 */
export const canAddBot = ({ channel }: GroupView) =>
  !channel.adminsOnly && (channel.isGeneral || channel.canManage)

/**
 * Saves whose answer never came. The next try sends the very same request, so one bot is never made twice. By account and
 * place, so what somebody wrote is never shown to who signs in next.
 */
type Sent = ResponderChange & { node?: string; resume?: true }
const unanswered = new Map<string, Sent>()
const slot = (account: string, place: ResponderPlace, botId = '') =>
  JSON.stringify([account, place.groupId, place.channelId, place.memberId, botId])

/** `closed`: for the account before. `left`: not saved, and nobody is there to hear why. */
export type SaveOutcome = 'saved' | 'closed' | 'left' | { error: string; unanswered: boolean }
/** Where a new bot is made: for whom, and on which other computer (left out: this one). `resume`: it is known to be paused there. */
export type SaveOn = { account: string; node?: string; name?: string; resume?: true }
/** Where a bot that is there is changed: on the computer that runs it. */
export const runsOn = (bot: Responder, account: string): SaveOn | undefined =>
  bot.computer && { account, node: bot.computer.id, name: bot.computer.name, ...(bot.state === 'paused' ? { resume: true as const } : {}) }

/** The service said what became of a save. Anything else (a timeout, a lost connection) leaves it unknown. */
const answered = (code?: string) => settled(code) || code === 'update_required' || code === 'not_found'

/** Another computer took nothing. Said to a repeat it leaves open what became of the request before it. */
const NOT_THERE = new Set(['peer_offline', 'not_in_group', 'not_available'])
/** Why another computer can't run a Group bot now, in words. */
export function whyNotThere(code: string | undefined, name: string) {
  if (code === 'peer_offline') return `${name} is offline.`
  if (code === 'not_in_group') return `${name} isn’t in this Group yet.`
  if (code === 'not_available') return `${name} can’t run a Group bot for you. It may need an update, or your access to it ended.`
  return undefined
}

function why(code?: string) {
  if (code === 'not_found') return 'This bot isn’t in the Group any more.'
  if (code === 'unsupported') return 'That model can’t answer in a Group now. Choose another one.'
  if (code === 'stale_revision' || code === 'revision_conflict')
    return 'This Group changed. Check your choices and save again.'
  if (code === 'access_denied' || code === 'forbidden') return 'You can’t have a bot in this channel.'
  if (code === 'name_unavailable') return 'Choose another name.'
  if (code === 'limit') return 'There is no room for another bot here.'
  if (code === 'invalid_params' || code === 'invalid_request') return 'Check your choices and try again.'
  return refusal(code)
}

/**
 * This account's bots that answer in the channel shown from this computer. Read again when the service says that they
 * changed, when the Group did, and after a reconnect, as a word may have been lost while there was none. Never by time.
 */
export function useGroupResponders(view: GroupView) {
  const { groupId, myMemberId: memberId, revision } = view.group
  const { channelId, memberIds } = view.channel
  const online = useGroupsStore((s) => s.online)
  const [read, setRead] = useState<{ at: string; listed?: Listed; failed?: 'absent' | 'failed' }>()
  const [busy, setBusy] = useState<string | null>(null)
  const [alert, setAlert] = useState<{ at: string; text: string } | null>(null)
  const at = JSON.stringify([groupId, channelId, memberId])
  const shown = useRef<string | null>(at)
  shown.current = at
  const asks = useRef(0)

  const load = useCallback(async () => {
    const ask = ++asks.current
    const current = () => shown.current === at && ask === asks.current
    try {
      const listed = await request('groups.responders.list', { groupId, channelId, memberId })
      if (!current()) return
      setRead({ at, listed })
      return listed
    } catch (error) {
      if (!current()) return
      const failed = codeOf(error) === 'method_not_available' ? 'absent' : 'failed'
      // What was read stays: one answer that did not come says nothing about the bots.
      setRead((before) => ({ at, failed, listed: before?.at === at ? before.listed : undefined }))
    }
  }, [at, groupId, channelId, memberId])

  useEffect(() => {
    shown.current = at
    return () => {
      shown.current = null
    }
  }, [at])

  const here = read?.at === at ? read : undefined
  const listed = here?.listed
  useEffect(() => {
    // Words that come during a read, also the first, are one more read after it: that one may have seen the bots as they were.
    let reading = false
    let again = false
    let over = false
    const read = async () => {
      again = true
      if (reading) return
      reading = true
      while (again && !over) {
        again = false
        await load()
      }
      reading = false
    }
    const off = (window.mousse as Partial<typeof window.mousse> | undefined)?.chats?.onGroupBotsChanged?.((change) => {
      if (change.groupId === groupId) void read()
    })
    void read()
    return () => {
      over = true
      off?.()
    }
  }, [load, groupId, revision, online])

  /** The request that waits for an answer, for a bot or (without one) for a new bot here. */
  const waiting = (botId?: string, account = listed?.account) =>
    account ? unanswered.get(slot(account, { groupId, channelId, memberId }, botId)) : undefined
  /** Lets go of it, so another request can be made. The one before may still have made a bot. */
  const letGo = (account: string) => void unanswered.delete(slot(account, { groupId, channelId, memberId }))

  async function save(settings: ResponderSettings, botId?: string, on?: SaveOn): Promise<SaveOutcome> {
    // A new bot need not wait for the list: only the account is needed of it.
    const account = on?.account ?? listed?.account
    if (!account) return { error: 'Can’t save right now. Try again.', unanswered: false }
    const place = { groupId, channelId, memberId }
    const key = slot(account, place, botId)
    const before = unanswered.get(key)
    const change: Sent = before ?? {
      ...place,
      ...settings,
      // Somebody who left the channel meanwhile can't ask it any more.
      allowed: settings.allowed.filter((id) => memberIds.includes(id)),
      ...(botId ? { botId } : {}),
      opId: crypto.randomUUID().replaceAll('-', ''),
      expectedRevision: revision,
      account,
      ...(on?.node ? { node: on.node, ...(on.resume ? { resume: on.resume } : {}) } : {})
    }
    unanswered.set(key, change)
    let refused: string | undefined
    let done = false
    try {
      await request('groups.responders.save', change)
      done = true
    } catch (error) {
      refused = codeOf(error)
    }
    const notThere = !!change.node && NOT_THERE.has(refused ?? '')
    const moved = !!change.node && refused === 'not_found' ? `${on?.name ?? 'That computer'} doesn’t run this bot any more.` : undefined
    const known = done || answered(refused) || (notThere && !before)
    if (known) unanswered.delete(key)
    if (done) {
      if (shown.current !== at) return 'saved'
      // The bot is there. The list and the Group say so once they are read, which nobody waits for.
      void load()
      void useGroupsStore.getState().reread()
      return 'saved'
    }
    const now = shown.current === at ? await load() : undefined
    if (shown.current !== at) return 'left'
    // Somebody else signed in: what was written belongs to the account before.
    if (now && now.account !== change.account) {
      setAlert({ at, text: OTHER_ACCOUNT + (known ? ', so nothing was saved.' : '.') })
      return 'closed'
    }
    if (!known) {
      const error = refused === 'unprotected' || refused === 'storage_unavailable'
        ? `This bot needs secure storage on ${change.node ? (on?.name ?? 'that computer') : 'this computer'}. Check that it’s available and unlocked, then try again.`
        : notThere
          ? `${whyNotThere(refused, on?.name ?? 'That computer')} The request before may still ${botId ? 'go through' : 'have made the bot'}.`
          : 'Can’t confirm yet. Try again to finish.'
      return { error, unanswered: true }
    }
    if (refused === 'stale_revision' || refused === 'revision_conflict')
      void useGroupsStore.getState().reread()
    return { error: notThere ? `${whyNotThere(refused, on?.name ?? 'That computer')} ${botId ? 'Nothing was changed' : 'No bot was made'}.` : (moved ?? why(refused)), unanswered: false }
  }

  async function act(bot: Responder, work: () => Promise<string | undefined>) {
    setBusy(bot.botId)
    setAlert(null)
    try {
      const text = await work()
      if (text && shown.current === at) setAlert({ at, text })
    } finally {
      setBusy(null)
    }
  }
  const pause = (bot: Responder) =>
    act(bot, async () => {
      if (!listed) return
      // Pausing ends an earlier save too, so resuming starts from what the bot has now.
      unanswered.delete(slot(listed.account, { groupId, channelId, memberId }, bot.botId))
      try {
        await request('groups.responders.pause', {
          groupId, channelId, memberId, botId: bot.botId, account: listed.account, ...(bot.computer ? { node: bot.computer.id } : {})
        })
      } catch {
        if (bot.computer) return `Can’t confirm that ${bot.name} is paused. Check how it is, or try again.`
        const now = await load()
        return now?.bots.find((b) => b.botId === bot.botId)?.state === 'paused' ? undefined : `Couldn’t pause ${bot.name}. Try again.`
      }
      await load()
    })
  /** Saving a bot turns it on, so a paused one goes on with the settings it has. */
  const resume = (bot: Responder) =>
    act(bot, async () => {
      const { state: _, computer: _computer, botId, ...settings } = bot
      const done = await save(settings, botId, listed && runsOn(bot, listed.account))
      return typeof done === 'object' ? `Couldn’t resume ${bot.name}. ${done.error}` : undefined
    })

  return {
    online,
    /** Undefined until it was read, and when it can't be. */
    listed,
    failed: here?.failed,
    busy,
    alert: alert?.at === at ? alert.text : null,
    reload: load,
    waiting,
    letGo,
    save,
    pause,
    resume
  }
}
export type GroupResponders = ReturnType<typeof useGroupResponders>
