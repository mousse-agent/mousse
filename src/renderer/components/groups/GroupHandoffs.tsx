import { useCallback, useEffect, useRef, useState } from 'react'
import type { GroupHandoffCalls, HandoffRequest, KeptHandoffRoute } from '../../../shared/groupHandoffs'
import type { GroupInfo } from '../../../shared/groups'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'

type Shown = GroupHandoffCalls['groups.handoffs.read'][1]
const NONE: Shown = { routes: [], requests: [] }
const request = <M extends keyof GroupHandoffCalls>(method: M, input: GroupHandoffCalls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<GroupHandoffCalls[M][1]>
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code

/**
 * Which of this person's bots give work to bots in other channels, and the work that waits for their yes. Only they see
 * it. It is kept on this computer, so a route can be removed offline too.
 */
export function GroupHandoffs({ groupId, bots }: { groupId: string; bots: GroupInfo['bots'] }) {
  const [shown, setShown] = useState<Shown>(NONE)
  /** The route to remove, once its first press was made. `all`: what can't be read. */
  const [asking, setAsking] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  /** The latest read. An answer to an earlier one, or for another Group, shows nothing. */
  const latest = useRef(0)
  const place = useRef(groupId)
  place.current = groupId

  const load = useCallback(async () => {
    const mine = ++latest.current
    try {
      const read = await request('groups.handoffs.read', { groupId })
      if (latest.current === mine) setShown(read)
    } catch (error) {
      // A service from before this has none.
      if (latest.current === mine && codeOf(error) !== 'method_not_available') setAlert('Couldn’t read the work between channels.')
    }
  }, [groupId])

  useEffect(() => {
    setShown(NONE)
    setAsking(null)
    setBusy(false)
    setAlert(null)
    void load()
    const off = (window.mousse as Partial<typeof window.mousse> | undefined)?.chats?.onGroupBotsChanged?.((change) => {
      if (!change.groupId || change.groupId === groupId) void load()
    })
    return () => {
      latest.current++
      off?.()
    }
  }, [groupId, load])

  async function act<M extends 'groups.handoffs.answer' | 'groups.handoffs.remove'>(method: M, input: GroupHandoffCalls[M][0], failed: string) {
    setBusy(true)
    setAlert(null)
    try {
      await request(method, input)
      if (place.current !== input.groupId) return
      setAsking(null)
      await load()
    } catch (error) {
      if (place.current !== input.groupId) return
      if (codeOf(error) === 'stale_revision') {
        setAsking(null)
        setAlert('This changed meanwhile. Look at it again.')
        await load()
      } else setAlert(failed)
    } finally {
      if (place.current === input.groupId) setBusy(false)
    }
  }

  const { account, routes, requests, unreadable } = shown
  if (!routes.length && !requests.length && !unreadable && !alert) return null
  const name = (botId: string) => bots.find((bot) => bot.botId === botId)?.name ?? 'A bot that left'
  const answer = ({ id, digest }: HandoffRequest, allow: boolean) =>
    account !== undefined && void act('groups.handoffs.answer', { groupId, account, id, digest, allow }, 'Couldn’t save your answer. Try again.')
  const remove = (id?: string) =>
    account !== undefined && void act('groups.handoffs.remove', { groupId, account, ...(id ? { id } : {}) }, 'Couldn’t remove it. Try again.')
  const removal = (key: string, label: string, id?: string) =>
    asking === key ? (
      <div className="group-bot-actions">
        <button type="button" className="settings-btn" disabled={busy} onClick={() => setAsking(null)}>
          Keep
        </button>
        <button type="button" className="settings-btn danger" disabled={busy} onClick={() => remove(id)}>
          Remove
        </button>
      </div>
    ) : (
      <button type="button" className="settings-btn danger" disabled={busy} aria-label={label} onClick={() => setAsking(key)}>
        Remove
      </button>
    )
  const between = ({ from, to }: Pick<KeptHandoffRoute, 'from' | 'to'>) => `${name(from.botId)} to ${name(to.botId)}`

  return (
    <SettingsGroup
      className="group-bots"
      title="Work between channels"
      description={unreadable ? 'Can’t be read right now. Your bots give no work to other channels until it can.' : undefined}
      action={unreadable && removal('all', 'Remove all work between channels')}
    >
      {requests.map((one) => (
        <SettingsRow
          key={one.id}
          className="group-bot-row"
          title={`${between(one)} needs your OK`}
          description={
            <>
              Posted under your name in the channel of {name(one.to.botId)}. Everyone there can read it:
              <br />
              <span style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{one.text}</span>
            </>
          }
        >
          <div className="group-bot-actions">
            <button type="button" className="settings-btn" disabled={busy} aria-label={`Don’t send: ${between(one)}`} onClick={() => answer(one, false)}>
              Don’t send
            </button>
            <button type="button" className="settings-btn primary" disabled={busy} aria-label={`Send once: ${between(one)}`} onClick={() => answer(one, true)}>
              Send once
            </button>
          </div>
        </SettingsRow>
      ))}
      {routes.map((route) => (
        <SettingsRow
          key={route.id}
          className="group-bot-row"
          title={between(route)}
          description={
            asking === route.id
              ? 'Work under way ends too, and its result is not shown.'
              : `Gives it work and shows the result in its own channel.${route.asks ? ` What you ask ${name(route.from.botId)} can be passed on there.` : ''}`
          }
        >
          {removal(route.id, `Remove ${between(route)}`, route.id)}
        </SettingsRow>
      ))}
      {alert && (
        <p className="group-bot-alert" role="alert">
          {alert}
        </p>
      )}
    </SettingsGroup>
  )
}
