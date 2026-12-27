import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  Responder,
  ResponderCalls,
  ResponderChange,
  ResponderPlace,
  ResponderSettings
} from '../../../shared/groupResponders'
import { refusal, settled, useGroupsStore, type GroupView } from '../../stores/groupsStore'

type Listed = ResponderCalls['groups.responders.list'][1]
const request = <M extends keyof ResponderCalls>(method: M, input: ResponderCalls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<ResponderCalls[M][1]>
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code

export const INSTRUCTIONS_MAX = 2000
export const ALLOWED_MAX = 100
const OTHER_ACCOUNT = 'You are signed in as someone else now'
const CONNECTING_MS = 2000
const CHECK_MS = 15_000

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
const unanswered = new Map<string, ResponderChange>()
const slot = (account: string, place: ResponderPlace, botId = '') =>
  JSON.stringify([account, place.groupId, place.channelId, place.memberId, botId])

export type SaveOutcome = 'saved' | 'closed' | { error: string; unanswered: boolean }

/** The service said what became of a save. Anything else (a timeout, a lost connection) leaves it unknown. */
const answered = (code?: string) => settled(code) || code === 'update_required' || code === 'not_found'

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

/** This account's bots that answer in the channel shown from this computer, read again while Channel or Group info is open. */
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
  useEffect(() => {
    void load()
  }, [load, revision, online])

  const here = read?.at === at ? read : undefined
  const listed = here?.listed
  useEffect(() => {
    if (!listed?.bots.length) return
    const connecting = listed.bots.some((bot) => bot.state === 'connecting')
    const timer = setTimeout(() => void load(), connecting ? CONNECTING_MS : CHECK_MS)
    return () => clearTimeout(timer)
  }, [here, listed, load])

  /** The request that waits for an answer, for a bot or (without one) for a new bot here. */
  const waiting = (botId?: string) =>
    listed && unanswered.get(slot(listed.account, { groupId, channelId, memberId }, botId))

  async function save(settings: ResponderSettings, botId?: string): Promise<SaveOutcome> {
    if (!listed) return { error: 'Can’t save right now. Try again.', unanswered: false }
    const place = { groupId, channelId, memberId }
    const key = slot(listed.account, place, botId)
    const change = unanswered.get(key) ?? {
      ...place,
      ...settings,
      // Somebody who left the channel meanwhile can't ask it any more.
      allowed: settings.allowed.filter((id) => memberIds.includes(id)),
      ...(botId ? { botId } : {}),
      opId: crypto.randomUUID().replaceAll('-', ''),
      expectedRevision: revision,
      account: listed.account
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
    const known = done || answered(refused)
    if (known) unanswered.delete(key)
    if (shown.current !== at) return 'closed'
    const now = await load()
    if (shown.current !== at) return 'closed'
    // Somebody else signed in: what was written belongs to the account before.
    if (!done && now && now.account !== change.account) {
      setAlert({ at, text: OTHER_ACCOUNT + (known ? ', so nothing was saved.' : '.') })
      return 'closed'
    }
    if (!known) {
      const error = refused === 'unprotected' || refused === 'storage_unavailable'
        ? 'This bot needs secure storage on this computer. Check that it’s available and unlocked, then try again.'
        : 'Can’t confirm yet. Try again to finish.'
      return { error, unanswered: true }
    }
    if (done || refused === 'stale_revision' || refused === 'revision_conflict')
      void useGroupsStore.getState().reread()
    return done ? 'saved' : { error: why(refused), unanswered: false }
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
          groupId, channelId, memberId, botId: bot.botId, account: listed.account
        })
      } catch {
        const now = await load()
        return now?.bots.find((b) => b.botId === bot.botId)?.state === 'paused' ? undefined : `Couldn’t pause ${bot.name}. Try again.`
      }
      await load()
    })
  /** Saving a bot turns it on, so a paused one goes on with the settings it has. */
  const resume = (bot: Responder) =>
    act(bot, async () => {
      const { state: _, botId, ...settings } = bot
      const done = await save(settings, botId)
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
    save,
    pause,
    resume
  }
}
export type GroupResponders = ReturnType<typeof useGroupResponders>
