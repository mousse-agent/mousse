import { useId } from 'react'
import {
  BOT_SANDBOX_SERVERS_CHOICES, BOT_SANDBOX_SERVERS_NAMES, BOT_SANDBOX_SERVERS_TIPS, forwardText, serversHoldText,
  type BotLocalServersView, type BotSandboxServers
} from '../../../shared/bots/personal/localServers'
import { Segmented } from '../settings/SettingsRow'
import { RemoveButton } from '../settings/IconButtons'
import { BotSandboxItem } from './BotSandboxItem'

/**
 * The Sandbox dialog's Local servers (docs/plans/bot-sandbox-setting.md "Local servers"), read on the bot's computer
 * (`BotSandboxView.servers`): where its sandbox keeps them apart, the owner's choice, Inside only or Ask to open; where
 * it can't, what holds instead, in the tooltip. Under it, each forward the owner opened, with its remove button.
 */
export function BotSandboxServers({ view, value, on, locked, blocked, onChange, onClose }: {
  view: BotLocalServersView
  value: BotSandboxServers
  on: boolean
  locked: boolean
  blocked?: string
  onChange(servers: BotSandboxServers): void
  onClose(forwardId: string): void
}) {
  const titleId = useId()
  const held = on && view.hold === 'inside'
  const shown = serversHoldText(view.hold)
  // The work's own commands on a provider's sandbox don't share the network: said once, in the tooltip.
  const apart = view.apart ? ` Its ${view.apart} commands keep their own: it starts servers as background commands.` : ''
  return <>
    {held
      ? <BotSandboxItem title="Local servers" titleId={titleId} testId="bot-sandbox-servers"
        control={<span title={blocked}><Segmented<BotSandboxServers> value={value} ariaLabelledBy={titleId} disabled={locked}
          options={BOT_SANDBOX_SERVERS_CHOICES.map((choice) => ({ value: choice, label: BOT_SANDBOX_SERVERS_NAMES[choice], title: `${BOT_SANDBOX_SERVERS_TIPS[choice]}${apart}` }))}
          onChange={onChange} /></span>} />
      : <BotSandboxItem title="Local servers" dimmed={!on} value={shown.text} tip={view.note ?? shown.tip} warn={view.hold === 'unavailable'} testId="bot-sandbox-servers" />}
    {view.forwards.map((forward) => {
      const text = forwardText(forward)
      return <BotSandboxItem key={forward.id} title={text.title} testId="bot-sandbox-forward"
        control={<span className="bot-sandbox-forward"><span className="bot-sandbox-value" title={text.tip}>{text.value}</span>
          <RemoveButton label={`Close port ${forward.port}`} disabled={locked} onRemove={() => onClose(forward.id)} /></span>} />
    })}
  </>
}
