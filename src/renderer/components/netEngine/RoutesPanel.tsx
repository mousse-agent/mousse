import { useState, type FormEvent, type ReactNode } from 'react'
import type { GrantWay, NetEngineDevice } from '../../../shared/netEngine/local'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { parseRoute, routeText } from '../../../shared/netEngine/routes'
import { Plus, X } from '../../lib/icons'
import { RowMenu, type RowMenuItem } from '../integrations/RowMenu'
import {
  classOf,
  deviceDirectNote,
  deviceRoutes,
  engineLink,
  inboundWayRows,
  ROUTE_KIND,
  type DeviceRoute,
  type WayHere
} from './engineRows'
import { SshAddSteps } from './SshAddSteps'
import { useDaemonCall } from '../devices/useDaemonCall'

type Adding = 'tailnet' | 'ssh' | 'address'

/** The state word at a route's right edge. A route standing by says nothing: its row is dimmed instead. */
const STATE_WORDS: Partial<Record<DeviceRoute['state'], string>> = {
  'in use': 'In use',
  'not confirmed': 'Not confirmed',
  failed: 'Failed'
}

const STATE_CLASS: Partial<Record<DeviceRoute['state'], string>> = {
  'in use': 'settings-status-ok',
  failed: 'settings-status-warn'
}

/**
 * A device's routes in its open row, as two lists, one per direction.
 *
 * "This computer reaches it at": the routes this computer dials it on, in the route selector's cost order (same
 * network, Tailscale, internet and Direct QUIC, tunnel and SSH, relay). Each line has its kind, its address with any
 * note, and its state; the cheapest route that works is the one in use, and the others are dimmed. A line's menu uses
 * it (pins the route selector to it), copies its address or removes it. Add address adds a kind (Tailscale, a port
 * forward or tunnel, SSH, Direct QUIC). An address is tried before it is kept: one the other computer doesn't let this
 * one in over, or one nothing answers on, is not added, and the add line says why under it. The helper's refusal of
 * Direct QUIC (it needs a relay route) shows as the section's error. A route the other computer turned off later says
 * so and offers no Use. A device this computer doesn't dial lists only how it is connected, under "Connected over".
 *
 * "It may connect here over", for a device that uses this computer (a phone, a computer let in): the ways its grant
 * allows, which the helper enforces, each with this computer's own address for that way, or "Not set up here".
 * Allow a way in adds one; a line's menu stops allowing it, which closes its connections over that way only. This
 * computer's own tunnels and relays stay as they are for every other device (Reach this computer manages them).
 */
export function RoutesPanel({
  device,
  busy,
  action,
  onChanged,
  here = {}
}: {
  device: NetEngineDevice
  busy: boolean
  /** Runs a daemon call; answers undefined when it failed (the section shows the error). */
  action: (method: PlatformRequestMethod, params: unknown) => Promise<unknown>
  onChanged: () => void
  /** This computer's own side of each way in (`waysHere`). */
  here?: Partial<Record<GrantWay, WayHere>>
}) {
  const [adding, setAdding] = useState<Adding>()
  const [text, setText] = useState('')
  // An address is tried before it is kept, which takes a few seconds; its refusal shows under the add line.
  const adder = useDaemonCall()
  const routes = deviceRoutes(device)
  const phone = device.deviceKind === 'phone'
  const choice = phone ? undefined : device.routeChoice
  const selected = (choice?.preferred === 'local' && !device.dialledThere
    ? routes.find(row => row.cls === 'lan' && row.state === 'in use')
    : undefined) ?? routes.find(row => row.key === choice?.preferred)
  const choose = (key: string) => void action('netEngine.route.choose', { node: device.node, key })
  // A direct search where nothing came up: about none of the rows, said once.
  const directNote = deviceDirectNote(device)
  // Tailscale addresses it offered (they wait for Use), to pick from.
  const tailnetOffered = (device.offered ?? []).filter((route) => classOf(route) === 'tailnet')
  // The ways it may reach this computer over, and whether this computer dials it (then its own routes show too).
  const waysIn = inboundWayRows(device)
  const dials = !phone && device.direction !== 'in'
  const listsRoutes = dials || !waysIn.length
  // While a chosen route isn't the one in use, the line says so, with the way back to automatic selection.
  const choiceNote = !choice?.preferred || selected?.state === 'in use'
    ? undefined
    : selected?.state === 'failed' || choice.checks.find(check => check.key === choice.preferred)?.failed || !selected
      ? 'Your route is unavailable. Using automatic selection until it reconnects.'
      : 'Waiting for your chosen route. Automatic selection is active.'

  const open = (kind: Adding) => {
    setAdding(kind)
    setText('')
    adder.setError('')
  }
  const cancel = () => {
    setAdding(undefined)
    adder.setError('')
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const address = withPort(text.trim(), device)
    if (await adder.call('netEngine.address.add', { node: device.node, address })) {
      setText('')
      setAdding(undefined)
      onChanged()
    }
  }

  const routeLine = (route: DeviceRoute) => {
    const live = route.state === 'in use'
    // A same-network preference is the automatic search: the line it found stands for it.
    const chosen = !!choice?.preferred && (choice.preferred === route.key || route === selected)
    const where = [
      route.address,
      route.why,
      route.link,
      chosen ? 'Chosen' : undefined,
      choice && route.cls === 'quic' ? 'Automatic only' : undefined
    ].filter(Boolean).join(' · ')
    const copy = copyText(route, device)
    const items: RowMenuItem[] = []
    // A route the other computer turned off can't be used from here, so nothing offers it.
    if (!route.off && choice?.preferred !== route.key && choice?.checks.some(check => check.key === route.key))
      items.push({ label: 'Use this route', action: 'engine-route-use', onSelect: () => choose(route.key) })
    if (chosen) items.push({ label: 'Choose automatically', action: 'engine-route-automatic', onSelect: () => choose('automatic') })
    if (copy)
      items.push({ label: 'Copy address', action: 'engine-route-copy', onSelect: () => void navigator.clipboard?.writeText(copy) })
    if (route.remove) {
      const { method, params } = route.remove
      items.push({ label: 'Remove route', danger: true, action: 'engine-route-remove', onSelect: () => void action(method, params) })
    }
    return (
      <Line
        key={route.key}
        live={live}
        kind={ROUTE_KIND[route.cls]}
        where={where}
        whereTitle={[route.full, route.reason].filter(Boolean).join('\n') || undefined}
        state={route.off ? undefined : STATE_WORDS[route.state]}
        stateClass={STATE_CLASS[route.state]}
        menu={items.length ? (
          <RowMenu label={`Actions for ${ROUTE_KIND[route.cls]} ${route.address ?? ''}`.trim()} disabled={busy} items={items} />
        ) : undefined}
        data={{ 'data-route-state': route.state, 'data-route-key': route.key }}
      />
    )
  }

  // Kinds Add address offers. Direct QUIC has no address, so it is added as soon as it is picked.
  const quicAdded = routes.some((route) => route.key === 'quic' && route.remove)
  const kinds: RowMenuItem[] = [
    { label: 'Tailscale', detail: `${device.name}'s Tailscale address`, action: 'engine-route-add-tailnet', onSelect: () => open('tailnet') },
    { label: 'Port forward or tunnel', detail: 'A public address or an https:// link', action: 'engine-route-add-address', onSelect: () => open('address') },
    { label: 'SSH', detail: 'Sign in as user@host', action: 'engine-route-add-ssh', onSelect: () => open('ssh') },
    ...(quicAdded ? [] : [{
      label: 'Direct QUIC',
      detail: 'Through a relay route, no address',
      action: 'engine-route-add-quic',
      onSelect: () => void action('netEngine.address.add', { node: device.node, address: 'quic' })
    }])
  ]

  const addForm = adding === 'ssh' ? (
    <div className="engine-route-adding">
      <div className="engine-route-line engine-route-form">
        <span className="engine-route-lead" aria-hidden="true"><Plus size={14} /></span>
        <span className="engine-route-kind">SSH</span>
        <span />
        <CancelButton onClick={cancel} />
      </div>
      <div className="engine-route-ssh">
        <SshAddSteps
          onDone={() => {
            setAdding(undefined)
            onChanged()
          }}
        />
      </div>
    </div>
  ) : adding ? (
    <div className="engine-route-adding">
      <form className="engine-route-line engine-route-form" onSubmit={(event) => void submit(event)} aria-label="Add address">
        <span className="engine-route-lead" aria-hidden="true"><Plus size={14} /></span>
        <span className="engine-route-kind">{adding === 'tailnet' ? 'Tailscale' : 'Address'}</span>
        <input
          className="settings-input"
          value={text}
          autoFocus
          list={adding === 'tailnet' && tailnetOffered.length ? `tailnet-${device.node}` : undefined}
          placeholder={adding === 'tailnet' ? '100.101.7.2:47100' : '203.0.113.7:47100 or https://…'}
          aria-label={adding === 'tailnet' ? 'Tailscale address' : 'Address'}
          title={
            adding === 'tailnet'
              ? `${device.name}'s Tailscale address, as Tailscale shows it.`
              : `Your router's public address for ${device.name}, or its tunnel's https:// address.`
          }
          readOnly={adder.busy}
          aria-invalid={adder.error ? true : undefined}
          aria-describedby={adder.error ? `route-add-error-${device.node}` : undefined}
          onChange={(event) => {
            setText(event.target.value)
            adder.setError('')
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            cancel()
          }}
        />
        {adding === 'tailnet' && !!tailnetOffered.length && (
          <datalist id={`tailnet-${device.node}`}>
            {tailnetOffered.map((route) => (
              <option key={route} value={routeText(route)} />
            ))}
          </datalist>
        )}
        <span className="engine-route-form-actions">
          <button
            type="submit"
            className="settings-btn"
            disabled={busy || adder.busy || !text.trim()}
            title={`Adding it allows it. It is tried first, and kept only if ${device.name} answers on it.`}
          >
            {adder.busy ? 'Checking…' : 'Add'}
          </button>
          <CancelButton onClick={cancel} />
        </span>
      </form>
      {adder.error && (
        <p id={`route-add-error-${device.node}`} role="alert" className="chat-error engine-route-add-error">
          {adder.error}
        </p>
      )}
    </div>
  ) : (
    <AddLine label="Add address" menuLabel={`Add an address for ${device.name}`} items={kinds} disabled={busy} />
  )

  // The ways in: the ones its grant allows as lines, the others under Allow a way in.
  const allowed = waysIn.filter((row) => row.on)
  const notAllowed = waysIn.filter((row) => !row.on)
  const quicOn = allowed.some((row) => row.way === 'quic')
  const setWays = (ways: GrantWay[]) => void action('netEngine.grant.setWays', { node: device.node, ways })

  return (
    <div className="engine-routes">
      {listsRoutes && (
        <div role="group" aria-label={dials ? `Routes to ${device.name}` : `Routes used by ${device.name}`}>
          <div className="engine-routes-head" aria-hidden="true">{dials ? 'This computer reaches it at' : 'Connected over'}</div>
          {choiceNote && (
            <div className="engine-routes-note" data-route-note="choice">
              <span>{choiceNote}</span>
              <button type="button" className="settings-btn" disabled={busy} onClick={() => choose('automatic')}>
                Automatic
              </button>
            </div>
          )}
          <div role="list">{routes.map(routeLine)}</div>
          {directNote && (
            <div className="engine-routes-note" data-route-note="direct">
              <span title={directNote.reason}>{directNote.why}</span>
            </div>
          )}
          {dials && addForm}
        </div>
      )}
      {waysIn.length > 0 && (
        <div role="group" aria-label={`Ways ${device.name} may reach this computer`}>
          <div className="engine-routes-head" aria-hidden="true">It may connect here over</div>
          <div role="list">
            {allowed.map((row) => {
              const label = ROUTE_KIND[row.way]
              const mine = here[row.way]
              const link = row.inUse ? engineLink(device) : undefined
              const where = mine?.missing ? 'Not set up here' : [mine?.text, link].filter(Boolean).join(' · ')
              const items: RowMenuItem[] = []
              if (mine?.text && row.way !== 'quic')
                items.push({ label: "Copy this computer's address", action: 'engine-way-copy', onSelect: () => void navigator.clipboard?.writeText(mine.full ?? mine.text!) })
              items.push({
                label: 'Stop allowing',
                danger: true,
                disabled: row.blocked === 'last-way',
                detail: row.blocked === 'last-way'
                  ? 'At least one way stays on'
                  : row.inUse
                    ? `Disconnects ${device.name} now`
                    : row.way === 'relay' && quicOn
                      ? 'Direct QUIC stops too'
                      : undefined,
                action: 'engine-way-off',
                ariaLabel: `Stop letting ${device.name} reach this computer over ${label}`,
                onSelect: () => setWays(row.next)
              })
              return (
                <Line
                  key={row.way}
                  live={row.inUse}
                  kind={label}
                  where={where}
                  whereClass={mine?.missing ? 'settings-status-warn' : undefined}
                  whereTitle={mine?.missing
                    ? `Nothing is set up on this computer for ${label} yet, so allowing it lets nothing in for now.`
                    : mine?.full}
                  state={row.inUse ? 'In use' : undefined}
                  stateClass="settings-status-ok"
                  menu={<RowMenu label={`Actions for ${label}`} disabled={busy} items={items} />}
                  data={{ 'data-way': row.way }}
                />
              )
            })}
          </div>
          {notAllowed.length > 0 && (
            <AddLine
              label="Allow a way in"
              menuLabel={`Let ${device.name} connect here over`}
              disabled={busy}
              items={notAllowed.map((row) => {
                const label = ROUTE_KIND[row.way]
                const mine = here[row.way]
                return {
                  label,
                  disabled: row.blocked === 'needs-relay',
                  detail: row.blocked === 'needs-relay'
                    ? 'Needs Relay first'
                    : mine?.missing
                      ? 'Not set up here yet'
                      : mine?.text,
                  action: 'engine-way-on',
                  ariaLabel: `Let ${device.name} reach this computer over ${label}`,
                  onSelect: () => setWays(row.next)
                }
              })}
            />
          )}
        </div>
      )}
    </div>
  )
}

/** One route or way: its kind, where (an address and notes), its state, and its menu. Lines not in use are dimmed. */
function Line({
  live,
  kind,
  where,
  whereClass,
  whereTitle,
  state,
  stateClass,
  menu,
  data
}: {
  live: boolean
  kind: string
  where: string
  whereClass?: string
  whereTitle?: string
  state?: string
  stateClass?: string
  menu?: ReactNode
  data: Record<string, string>
}) {
  return (
    <div className={`engine-route-line${live ? ' is-live' : ''}`} role="listitem" {...data}>
      <span className="engine-route-lead" aria-hidden="true">{live && <span className="engine-route-dot" />}</span>
      <span className="engine-route-kind">{kind}</span>
      <span className={`engine-route-where${whereClass ? ` ${whereClass}` : ''}`} title={whereTitle}>{where}</span>
      <span className={`engine-route-state${state && stateClass ? ` ${stateClass}` : ''}`}>{state}</span>
      <span className="engine-route-more">{menu}</span>
    </div>
  )
}

/** The last line of a list: a + and what it adds, opening the menu of what can be added. */
function AddLine({ label, menuLabel, items, disabled }: { label: string; menuLabel: string; items: RowMenuItem[]; disabled: boolean }) {
  return (
    <RowMenu
      label={menuLabel}
      items={items}
      disabled={disabled}
      placement="below-start"
      buttonClassName="engine-route-add"
      trigger={<><span className="engine-route-lead" aria-hidden="true"><Plus size={14} /></span><span>{label}</span></>}
    />
  )
}

function CancelButton({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="settings-icon-btn" aria-label="Cancel" title="Cancel (Esc)" onClick={onClick}>
      <X size={14} aria-hidden="true" />
    </button>
  )
}

/** What Copy address copies: the address of an address or SSH route, as typed to add it. None for the others. */
function copyText(route: DeviceRoute, device: NetEngineDevice): string | undefined {
  if (route.key === 'ssh') return device.ssh
  const parsed = parseRoute(route.key)
  return parsed?.kind === 'tcp' || parsed?.kind === 'ssh' ? routeText(route.key) : undefined
}

/**
 * An address typed without a port gets the port of one already known for the device (its other routes listen on
 * the same one); a URL or an address with a port is left as it is.
 */
export function withPort(text: string, device: NetEngineDevice): string {
  if (/^[a-z]+:\/\//i.test(text) || /:\d+$/.test(text) || text.includes(']:')) return text
  const known = [...(device.addresses ?? []), ...(device.offered ?? [])]
    .map((route) => parseRoute(route))
    .find((route) => route?.kind === 'tcp')
  if (!known) return text
  return text.includes(':') ? `[${text}]:${known.port}` : `${text}:${known.port}`
}
