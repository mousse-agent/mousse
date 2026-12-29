import { useEffect, useState } from 'react'
import type { AccessRow, AccessView, BotDeviceSharing } from '../../../shared/access'
import type { BotSummary } from '../../../shared/bots/personal/chat'
import { parseQualifiedId } from '../../../shared/threadRef'
import { accessCall, LEVEL_WORDS, useAnswer } from '../../lib/access'
import { Laptop, Smartphone } from '../../lib/icons'
import { errorText } from '../../services/personalBotsClient'
import { useBotsStore } from '../../stores/botsStore'
import { Switch } from '../settings/SettingsRow'

/** Whether the choice lets the device in, once it has Full. */
const chosen = (choice: BotDeviceSharing, { device }: AccessRow) => (choice.mode === 'all' ? !choice.except?.includes(device) : choice.nodes.includes(device))

/**
 * The choice that lets in the devices `on` picks and, with `later`, those paired afterwards. Chosen ones are only
 * devices with Full, as the page shows: one that is given Full later is like a device added later.
 */
export function sharingOf(devices: readonly AccessRow[], on: (row: AccessRow) => boolean, later: boolean): BotDeviceSharing {
  const ids = (rows: readonly AccessRow[]) => rows.map((row) => row.device)
  if (!later) return { mode: 'chosen', nodes: ids(devices.filter((row) => row.level === 'full' && on(row))) }
  const except = ids(devices.filter((row) => !on(row)))
  return except.length ? { mode: 'all', except } : { mode: 'all' }
}

/** Which devices see a bot, read from the computer it lives on and changed there (`deviceAccess.setBot`). */
export function useBotDevices(bot: BotSummary) {
  const home = bot.lives
  const botId = parseQualifiedId(bot.id)?.id ?? bot.id
  const at = home ? { node: home.node } : {}
  const { answer, read } = useAnswer(`bot devices ${bot.id}`, () => accessCall<AccessView>('deviceAccess.list', at))
  // A switch moves at once; the next read confirms it, a refusal puts it back.
  const [pending, setPending] = useState<BotDeviceSharing | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { setPending(null) }, [answer])
  useEffect(() => { setPending(null); setError(null) }, [bot.id])
  const entry = answer?.bots?.find((item) => item.botId === botId)
  if (!answer || !entry) return undefined
  const { devices } = answer
  const choice = pending ?? entry.choice ?? { mode: 'all' }
  const on = (row: AccessRow) => chosen(choice, row)
  const full = devices.filter((row) => row.level === 'full')
  const save = async (next: BotDeviceSharing) => {
    setPending(next)
    setBusy(true)
    setError(null)
    try {
      await accessCall('deviceAccess.setBot', { ...at, botId, choice: next })
      // Shared with nobody, the bot takes no messages from other computers' bots either.
      void useBotsStore.getState().refresh()
      void useBotsStore.getState().loadDetail(bot.id)
    } catch (cause) {
      setPending(null)
      setError(errorText(cause))
    }
    setBusy(false)
    read()
  }
  const later = choice.mode === 'all'
  const seen = full.filter(on)
  return {
    // This computer is the one looking: a bot of another computer that it could not see would not be here.
    rows: devices.filter((row) => !row.caller).sort((a, b) => Number(b.level === 'full') - Number(a.level === 'full')),
    on,
    later,
    allOn: seen.length === full.length,
    busy,
    error,
    summary: !seen.length ? `Only ${home?.name ?? 'this computer'}` : seen.length === full.length && later ? 'All devices' : seen.length === 1 ? seen[0]!.name : `${seen.length} devices`,
    set: (device: string, next: boolean) => void save(sharingOf(devices, (row) => (row.device === device ? next : on(row)), later)),
    setLater: (next: boolean) => void save(sharingOf(devices, (row) => (next && row.level !== 'full') || on(row), next)),
    setAll: (next: boolean) => void save(sharingOf(devices, (row) => (row.level === 'full' && !row.caller ? next : on(row)), later))
  }
}

export type BotDevicesState = NonNullable<ReturnType<typeof useBotDevices>>

/** Agent settings → Devices: one switch for each device with Full on the bot's computer, and one for those added later. */
export function BotDeviceRows({ name, state }: { name: string; state: BotDevicesState }) {
  const { rows, on, later, busy, error } = state
  return <>
    <div className="bot-about-rows" data-testid="bot-about-devices">
      {rows.map((row) => {
        const Glyph = row.kind === 'phone' ? Smartphone : Laptop
        const full = row.level === 'full'
        return <div key={row.device} className={`settings-item bot-about-item${full ? '' : ' is-off'}`} data-testid="bot-about-device">
          <div className="settings-item-lead" aria-hidden="true"><Glyph size={16} strokeWidth={1.6} /></div>
          <div className="settings-item-text"><span className="settings-item-title">{row.name}</span></div>
          <div className="settings-item-control">
            {full
              ? <Switch label={`${row.name} can use ${name}`} checked={on(row)} disabled={busy} onChange={(next) => state.set(row.device, next)} />
              : <span className="bot-about-value is-quiet" title="Only a device with Full access can use bots. Change it in Settings → Devices.">{LEVEL_WORDS[row.level]}, needs Full</span>}
          </div>
        </div>
      })}
      <div className="settings-item bot-about-item" data-testid="bot-about-devices-later">
        <div className="settings-item-text">
          <span className="settings-item-title">Devices you add later</span>
          <span className="settings-item-desc">Once you give them Full access.</span>
        </div>
        <div className="settings-item-control"><Switch label={`Devices added later can use ${name}`} checked={later} disabled={busy} onChange={state.setLater} /></div>
      </div>
    </div>
    {error ? <p className="bot-about-empty is-bad" role="alert">{error}</p> : null}
  </>
}
