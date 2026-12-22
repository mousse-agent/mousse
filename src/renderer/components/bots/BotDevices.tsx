import { useEffect, useState } from 'react'
import type { BotDeviceAccess, BotDeviceAccessMode, BotDeviceChoice, BotDevicesView } from '../../../shared/bots/personal/deviceAccess'
import { BOT_DEVICES_TIP, botDeviceAllowed } from '../../../shared/bots/personal/deviceAccess'
import { botsClient, useBotsStore } from '../../stores/botsStore'
import { errorText } from '../../services/personalBotsClient'
import { Switch } from '../settings/SettingsRow'
import '../../styles/botDevices.css'

/** The service (or this app's bridge) does not know the methods: an older one, which has no such choice. */
const missingMethod = (cause: unknown): boolean =>
  /method not allowed|not allowlisted|unknown method|domain method is unavailable/i.test(errorText(cause)) ||
  ['platform_method_not_allowed', 'method_not_available', 'method_not_found', 'unknown_method'].includes(String((cause as { code?: unknown } | null)?.code ?? ''))

/** The devices ticked, as a choice: none ticked is this computer alone. */
export function accessOf(nodes: readonly string[]): BotDeviceAccess {
  return nodes.length ? { mode: 'chosen', nodes: [...nodes] } : { mode: 'this_computer' }
}

/** "All my devices" and its one line, with the devices taken out of it since (`BotDeviceAccess.except`). */
function EveryDeviceSwitch({ name, on, without = [], onChange }: { name: string; on: boolean; without?: readonly string[]; onChange(on: boolean): void }) {
  return <div className="bot-about-row bot-device-pick bot-device-every" data-testid="bot-device-every">
    <span>
      All my devices
      <small className="bot-about-next">Also ones you add later{on && without.length ? `, not ${without.join(', ')}` : ''}</small>
    </span>
    <Switch label={`All my devices reach ${name}`} checked={on} onChange={onChange} />
  </div>
}

/** What the offered messages switch lets in (`BotDevicesView.offers`). */
const OFFERS_TIP = "A bot you chat with from here can offer this bot a message, which you send yourself. Bots on computers this bot isn't shared with can also answer its messages, and you can reach it by typing @its name in their chats. Text only. Off stops all of it."

/** Why a device reaches no bot here whatever is ticked: its own switch for bots is off (Settings, Devices). */
const botsOffTip = (device: BotDeviceChoice) => `Bots are Off for ${device.name} in Settings, Devices, so it reaches none of them.`

/** A device that always reaches the bot: its switch is on and can't be turned off. */
function LockedDevice({ label, name, testId }: { label: string; name: string; testId: string }) {
  return <div className="bot-about-row bot-device-pick" data-testid={testId}>
    <span>{label}</span>
    <Switch label={`${label} reaches ${name}`} checked disabled onChange={() => undefined} />
  </div>
}

/**
 * The switch for every device, then, while it is off, one per other device of the owner's, after this computer, which is
 * always on: New bot's Devices step and About → Devices. With no other device yet there is only the first. A device whose own switch for bots is off (Settings, Devices) reaches no bot here whatever is picked,
 * and says so. `home`: the bot lives on that other computer, listed first; this computer, which set it up from here
 * (`caller` in that computer's list), always reaches it too.
 */
export function BotDeviceSwitches({ name, devices, every, without, onEvery, chosen, onTick, home }: {
  name: string
  devices: BotDeviceChoice[]
  /** The bot is on every device; `without` names the ones taken out of it. */
  every: boolean
  without?: readonly string[]
  onEvery(on: boolean): void
  chosen: readonly string[]
  onTick(node: string, on: boolean): void
  home?: string
}) {
  const others = home ? devices.filter((device) => !device.caller) : devices
  const all = <EveryDeviceSwitch name={name} on={every} {...(without ? { without } : {})} onChange={onEvery} />
  if (every || (!home && !others.length)) return all
  return <>
    {all}
    {home && <LockedDevice label={home} name={name} testId="bot-device-home" />}
    <LockedDevice label="This computer" name={name} testId="bot-device-here" />
    {others.map((device) => (
      <div className="bot-about-row bot-device-pick" key={device.node} data-testid="bot-about-device">
        <span title={device.botsOff ? botsOffTip(device) : undefined}>
          {device.name}
          {device.botsOff && <small className="bot-about-next">Bots off for this device</small>}
        </span>
        <Switch label={`${device.name} reaches ${name}`} checked={chosen.includes(device.node)} onChange={(on) => onTick(device.node, on)} />
      </div>
    ))}
  </>
}

/**
 * About → Devices: which of the owner's devices reach this bot. This computer always does; each other device (phones
 * too) has its own switch, off until the owner turns it on, so a device linked later reaches the bot only while "All my
 * devices" is on. A device left out sees nothing of the bot (the tooltip). An older service has no such choice, and the row is not shown. `home`: the bot
 * lives on that other computer, which keeps the choice; it and this computer always reach it.
 */
export function BotDevicesRow({ botId, name, reach, home }: { botId: string; name: string; reach?: BotDeviceAccessMode | undefined; home?: string }) {
  const [view, setView] = useState<BotDevicesView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [missing, setMissing] = useState(false)
  const client = botsClient()
  // Another bot: nothing of the last one's choice shows while its own is read.
  useEffect(() => { setView(null) }, [botId])
  // Read again when the list says the choice changed elsewhere (Make private in the bot's menu).
  useEffect(() => {
    let live = true
    client.devices(botId).then(
      (next) => { if (live) setView(next) },
      (cause) => {
        if (!live) return
        if (missingMethod(cause)) setMissing(true)
        else setError(errorText(cause))
      }
    )
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, reach])
  if (missing) return null
  if (!view) return error ? <p className="bot-about-empty" role="alert">{error}</p> : null
  const save = async (access: BotDeviceAccess) => {
    const before = view
    setError(null)
    setView({ ...view, access })
    try {
      setView(await client.setDevices(botId, access, { listed: view.devices.map((device) => device.node) }))
    } catch (cause) {
      setView(before)
      setError(errorText(cause))
    }
  }
  const saveOffers = async (open: boolean) => {
    const before = view
    setError(null)
    setView({ ...view, offers: open })
    try {
      setView(await client.setOffers(botId, open))
      // The switch also decides what the chat's `@` list offers from other computers.
      void useBotsStore.getState().loadReach(botId)
    } catch (cause) {
      setView(before)
      setError(errorText(cause))
    }
  }
  const { access } = view
  const every = access.mode === 'every_device'
  const chosen = access.mode === 'chosen' ? access.nodes : []
  // Turned off, the devices that reach the bot now keep it, each on its own switch.
  const setEvery = (on: boolean) => void save(on ? { mode: 'every_device' } : accessOf(view.devices.filter((device) => !device.botsOff && botDeviceAllowed(access, device.node)).map((device) => device.node)))
  const tick = (node: string, on: boolean) => void save(accessOf(on ? [...chosen, node] : chosen.filter((id) => id !== node)))
  const tip = view.unreadable ? 'What was saved could not be read, so only this computer reaches this bot until you pick again.' : BOT_DEVICES_TIP
  return <>
    <div className="bot-about-row" data-testid="bot-about-devices">
      <span title={tip}>Devices</span>
      {!every && !view.devices.length && !home && <small className="bot-about-next" title={tip}>Only this computer</small>}
    </div>
    <BotDeviceSwitches name={name} devices={view.devices} every={every} onEvery={setEvery} chosen={chosen} onTick={tick}
      without={view.devices.filter((device) => !botDeviceAllowed(access, device.node)).map((device) => device.name)} {...(home ? { home } : {})} />
    {view.offers !== undefined && !home && <div className="bot-about-row bot-offers-pick" data-testid="bot-about-offers">
      <span title={OFFERS_TIP}>Messages from other computers' bots</span>
      <Switch label={`${name} takes messages your bots on other computers offer`} checked={view.offers} onChange={(on) => void saveOffers(on)} />
    </div>}
    {error ? <p className="bot-about-empty" role="alert">{error}</p> : null}
  </>
}
