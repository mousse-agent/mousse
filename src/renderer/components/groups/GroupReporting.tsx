import { useCallback, useEffect, useRef, useState } from 'react'
import { powersOf, type GroupReportingCalls, type ReportingLines, type ReportingPower, type ReportingSeat } from '../../../shared/groupReporting'
import type { GroupInfo } from '../../../shared/groups'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'

type Shown = GroupReportingCalls['groups.reporting.read'][1]
const request = <M extends keyof GroupReportingCalls>(method: M, input: GroupReportingCalls[M][0]) =>
  window.mousse.platformRequest.request(method as never, input as never) as Promise<GroupReportingCalls[M][1]>
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code

/** What a bot does without asking. The setup card says it in full. */
const DOES: Record<ReportingPower, string> = {
  delegate: 'gives tasks', targets: 'sets targets', handoff: 'hands work on', schedule: 'plans check-ins', tools: 'starts its tools'
}

/** This computer holds its bots to it in any case. */
const SERVER = {
  waiting: 'Kept on this computer. The Group’s server doesn’t have it yet.',
  older: 'The Group’s server needs an update to also hold your bots on computers that don’t know this.'
}

/** Each bot right after the one it reports to. */
function inOrder({ seats }: ReportingLines): ReportingSeat[] {
  const below = (botId?: string): ReportingSeat[] =>
    seats.filter((seat) => seat.reportsTo === botId).flatMap((seat) => [seat, ...below(seat.botId)])
  return below()
}

/**
 * Who reports to whom among this person's bots in the Group, and what each may do by itself. It can only be taken away
 * here. It is kept on this computer, so this works offline too.
 */
export function GroupReporting({ groupId, bots }: { groupId: string; bots: GroupInfo['bots'] }) {
  const [shown, setShown] = useState<Shown>({})
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  /** The latest read. An answer to an earlier one, or for another Group, shows nothing. */
  const latest = useRef(0)

  const load = useCallback(async () => {
    const mine = ++latest.current
    try {
      const read = await request('groups.reporting.read', { groupId })
      if (latest.current === mine) setShown(read)
    } catch (error) {
      // A service from before reporting lines has none.
      if (latest.current === mine && codeOf(error) !== 'method_not_available') setAlert('Couldn’t read who reports to whom.')
    }
  }, [groupId])

  useEffect(() => {
    setShown({})
    setAsking(false)
    setBusy(false)
    setAlert(null)
    void load()
    return () => {
      latest.current++
    }
  }, [load])

  async function remove() {
    const { account, lines } = shown
    if (!account) return
    const mine = latest.current
    setBusy(true)
    setAlert(null)
    try {
      await request('groups.reporting.remove', { groupId, account, ...(lines ? { version: lines.version } : {}) })
      if (latest.current !== mine) return
      setAsking(false)
      await load()
    } catch (error) {
      if (latest.current !== mine) return
      if (codeOf(error) === 'stale_revision') {
        setAsking(false)
        setAlert('This changed meanwhile, so nothing was removed.')
        await load()
      } else setAlert('Couldn’t remove it. Try again.')
    } finally {
      setBusy(false)
    }
  }

  const { lines, held, elsewhere, server, unreadable } = shown
  if (!lines && !held && !elsewhere && !unreadable && !alert) return null
  const name = (botId: string) => bots.find((bot) => bot.botId === botId)?.name ?? 'A bot that left'
  const about = ({ botId, reportsTo }: ReportingSeat) => {
    const may = [...powersOf(lines!, botId)].map((power) => DOES[power])
    return `Reports to ${reportsTo === undefined ? 'you' : name(reportsTo)} · ${may.length ? `By itself: ${may.join(', ')}` : 'Always asks first'}`
  }
  return (
    <SettingsGroup
      className="group-bots"
      title="Who reports to whom"
      description={
        asking
          ? 'Your bots stay in the Group and answer people. They no longer ask each other anything by themselves.'
          : unreadable
            ? 'Can’t be read right now. Your bots here don’t answer until it can, or until you remove it.'
            : elsewhere
              ? 'Your bots here also keep to what you set on another of your computers. Change that there.'
              : server
                ? SERVER[server]
                : undefined
      }
      action={
        (lines || unreadable) &&
        (asking ? (
          <div className="group-bot-actions">
            <button type="button" className="settings-btn" disabled={busy} onClick={() => setAsking(false)}>
              Keep
            </button>
            <button type="button" className="settings-btn danger" disabled={busy} onClick={() => void remove()}>
              Remove for all
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="settings-btn danger"
            aria-label="Remove who reports to whom"
            onClick={() => {
              setAlert(null)
              setAsking(true)
            }}
          >
            Remove
          </button>
        ))
      }
    >
      {lines && inOrder(lines).map((seat) => (
        <SettingsRow key={seat.botId} className="group-bot-row" title={name(seat.botId)} description={about(seat)} />
      ))}
      {held?.map((botId) => (
        <SettingsRow key={botId} className="group-bot-row" title={name(botId)} description="Has no place now. Asks no other bot by itself." />
      ))}
      {alert && (
        <p className="group-bot-alert" role="alert">
          {alert}
        </p>
      )}
    </SettingsGroup>
  )
}
