import type { ReactNode } from 'react'
import { Segmented, SettingsRow, type SegmentedOption } from '../settings/SettingsRow'
import { useDaemonCall } from './useDaemonCall'
import type { Device } from '../../lib/netDevices'
import type { BotLevel } from '../../../shared/net/local'

/** What each level lets the device do, for the row's line and each choice's tooltip. */
export function deviceBotsTip(name: string, level: BotLevel, place = 'this computer'): string {
  if (level === 'off')
    return `${name} sees none of ${place}'s bots: none is in its lists, and no chat, card or notification reaches it. Work they are doing carries on.`
  if (level === 'use')
    return `${name} chats with ${place}'s bots, answers their questions, stops them, and reads their chat, memory, browser and applets. It can't rename, set up, pause, delete or make one.`
  return `${name} does everything with ${place}'s bots, setting them up, pausing, deleting and making them included. Each bot's Devices choice in its About still applies.`
}

/** The row's short line; the tooltip says what the device then may do. */
export function deviceBotsLine(name: string, level: BotLevel, place?: string) {
  const words = { off: 'Sees none of them', use: 'Chats and answers', full: 'Uses and sets them up' }[level]
  return <span title={deviceBotsTip(name, level, place)}>{words}</span>
}

/**
 * The row itself, for this computer's devices or, read from there, another computer's (`place`, its name). `saving`
 * stands in for the value while a change waits for its answer.
 */
export function DeviceBotsView({
  name,
  level,
  disabled,
  saving,
  place,
  onChange
}: {
  name: string
  level: BotLevel
  disabled: boolean
  saving?: ReactNode
  place?: string
  onChange: (level: BotLevel) => void
}) {
  const options: ReadonlyArray<SegmentedOption<BotLevel>> = [
    { value: 'off', label: 'Off', title: deviceBotsTip(name, 'off', place) },
    { value: 'use', label: 'Use', title: deviceBotsTip(name, 'use', place) },
    { value: 'full', label: 'Full', title: deviceBotsTip(name, 'full', place) }
  ]
  return (
    <SettingsRow
      indent
      title={`Bots on ${place ?? 'this computer'}`}
      description={saving ?? deviceBotsLine(name, level, place)}
      control={<Segmented value={level} options={options} disabled={disabled} ariaLabel={`Bots on ${place ?? 'this computer'} for ${name}`} onChange={onChange} />}
    />
  )
}

/**
 * "Bots on this computer" for one device, beside its other switches in Devices: Off (it reaches no bot here), Use
 * (chat, answers, stop, reading) or Full (every remote bot action). Set on this computer alone (`bridge.policy`); a
 * service from before the level sends none, and no row shows.
 */
export function DeviceBotsRow({ device, onChanged }: { device: Device; onChanged: () => void }) {
  const { busy, error, call } = useDaemonCall()
  const level = device.policy?.bots
  if (level === undefined) return null
  const set = async (bots: BotLevel) => {
    if (await call('bridge.policy', { node: device.node, bots })) onChanged()
  }
  return <>
    <DeviceBotsView name={device.name} level={level} disabled={busy} onChange={(next) => void set(next)} />
    {error && <p role="alert" className="chat-error devices-error">{error}</p>}
  </>
}
