import type { ReactNode } from 'react'
import { ArrowRight, ArrowUp, Info, Trash2 } from '../../../lib/icons'
import { useBotsStore } from '../../../stores/botsStore'
import { Switch } from '../../settings/SettingsRow'
import { accessThereWords } from './accessWords'
import type { DeviceAsk } from './asks'
import type { DeviceView } from './deviceView'
import type { PanelId } from './HereCard'
import { DeviceIcon, MousseMark } from './marks'
import { usePage } from './pageApi'
import { CardHead, IconButton, Line, TextButton } from './parts'
import { offThere, useAccessThere } from './useAccessThere'

/** The line under "You can use it" while that is off: what turning it on does, or why it can't be turned on now. */
export function notUsedLine(view: DeviceView): string {
  const { name, outside, fromAccount } = view
  const other = view.engine?.other
  if (outside === 'asking') return fromAccount ? `Connecting. Someone may have to say yes on ${name}.` : `Someone has to say yes on ${name}.`
  if (other?.offer !== 'ask') return `${name} can’t be asked right now.`
  if (other.blocked) return `${name} isn’t connected right now.`
  if (other.asked === 'away') return `Couldn’t reach ${name}. Open Mousse on it and try again.`
  if (other.asked === 'expired') return `No one said yes on ${name}.`
  if (outside === 'stopped') return 'You stopped using it.'
  if (outside === 'refused') return fromAccount ? `${name} doesn’t let this computer in right now.` : `${name} said no.`
  return fromAccount ? `Someone may have to say yes on ${name}.` : `${name} is asked first.`
}

/** The right card: the device, and what this computer can do on it. The device decides that, so nothing here edits it. */
export function ThereCard({
  view,
  panel,
  onPanel,
  update
}: {
  view: DeviceView
  panel?: PanelId
  onPanel: (panel: PanelId | undefined) => void
  /** Update, beside a version that is behind. */
  update?: { title: string; run: () => void }
}) {
  const page = usePage()
  const { name, phone, node, outside } = view
  const there = useAccessThere(!phone && outside === 'on' && view.online ? node : undefined, view.online, `${view.engine?.accessSaid} ${view.engine?.listsError}`)
  // Just let in and not connected yet: whether it is a phone or a computer is for it to say, or for the Mousse ID.
  const unmet = !phone && !view.fromAccount && outside === 'never' && !view.platform && !view.version
  const words = accessThereWords(there)
  const off = offThere(there)
  const bots = useBotsStore((state) => state.bots.filter((bot) => bot.lives?.node === node).length)
  const flip = (next: boolean) => {
    if (next) return void page.act('netEngine.access.ask', { node })
    // This was the only direction: there is nothing left to keep, so it is a Remove.
    if (view.inside === 'never') return page.remove(node)
    void page.change(`You stopped using ${name}`, { method: 'netEngine.remove', params: { node, direction: 'out' } })
  }
  const other = view.engine?.other
  const sub: ReactNode = view.behind ? (
    <>
      <span className="dp-warn" title={view.versionDetail}>
        {view.behind}
      </span>
      {update && (
        <TextButton className="accent dp-update" title={update.title} disabled={page.busy} onClick={update.run}>
          <ArrowUp size={12} aria-hidden="true" /> Update
        </TextButton>
      )}
    </>
  ) : (
    <span title={view.versionDetail}>{[view.platform, view.version && `Mousse ${view.version}`].filter(Boolean).join(' · ') || (phone ? 'Phone' : unmet ? 'Not connected yet' : 'Computer')}</span>
  )
  return (
    <section className="dp-card" aria-label={phone ? name : `What you can do on ${name}`} data-device-node={node}>
      <CardHead
        icon={<DeviceIcon phone={phone} size={17} />}
        name={name}
        mark={
          view.fromAccount && (
            <span className="dp-mark" role="img" aria-label="From your Mousse ID" title="From your Mousse ID">
              <MousseMark size={15} />
            </span>
          )
        }
        sub={sub}
      >
        <IconButton label={`Name, version and ID of ${name}`} open={panel === 'details'} onClick={() => onPanel(panel === 'details' ? undefined : 'details')}>
          <Info size={15} />
        </IconButton>
        {view.removable && (
          <IconButton label={`Remove ${name}…`} danger onClick={() => page.remove(node)}>
            <Trash2 size={15} />
          </IconButton>
        )}
      </CardHead>
      {phone ? (
        <p className="dp-muted">Nothing to use on a phone.</p>
      ) : unmet ? null : (
        <>
          <Line
            big
            label={
              <>
                <ArrowRight size={15} aria-hidden="true" /> You can use it
              </>
            }
            title={off ? `Turned off on ${name}` : undefined}
          >
            {outside === 'asking' ? (
              <span className="dp-value">
                <span className="dp-muted">Asking…</span>
                <TextButton title="Takes the request back" disabled={page.busy} onClick={() => void page.act('netEngine.access.cancel', { node })}>
                  Cancel
                </TextButton>
              </span>
            ) : (
              <Switch
                checked={outside === 'on' && !off}
                label={`You can use ${name}`}
                disabled={page.busy || off || !!view.legacy || (outside !== 'on' && (other?.offer !== 'ask' || !!other.blocked))}
                onChange={flip}
              />
            )}
          </Line>
          {off ? (
            <p className="dp-muted">{name} turned this off. It can be turned on there.</p>
          ) : outside === 'on' ? (
            <>
              {words && (
                <>
                  <Line label="Access" title={`${name} decides this`}>
                    <b>{words}</b>
                  </Line>
                  <Line label="Bots" title={`${name} decides which of its bots you can use`}>
                    <b>{bots || 'None'}</b>
                  </Line>
                </>
              )}
              {view.legacy && <p className="dp-muted">{view.removable ? 'Remove it to stop using it.' : 'Remove it on the computer that paired it to stop using it.'}</p>}
            </>
          ) : (
            <p className="dp-muted">{notUsedLine(view)}</p>
          )}
        </>
      )}
    </section>
  )
}

/** The right card of a device that isn't let in yet: only what it said about itself. */
export const AskingDevice = ({ ask }: { ask: DeviceAsk }) => (
  <section className="dp-card" aria-label={ask.name}>
    <CardHead
      icon={<DeviceIcon phone={ask.phone} size={17} />}
      name={ask.name}
      mark={
        ask.kind === 'account' && (
          <span className="dp-mark" role="img" aria-label="From your Mousse ID" title="From your Mousse ID">
            <MousseMark size={15} />
          </span>
        )
      }
      sub={ask.platform ?? 'Not let in yet'}
    />
    {ask.shortId && (
      <Line label="ID" title="It shows the same one, so you can tell it’s yours.">
        <code>{ask.shortId}</code>
      </Line>
    )}
    <p className="dp-muted">{ask.kind === 'account' ? 'It signed in with your Mousse ID.' : 'It used a code or link from this computer.'}</p>
  </section>
)
