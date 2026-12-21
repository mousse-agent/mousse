import { useState, type FormEvent } from 'react'
import type { NetEngineDevice } from '../../../shared/netEngine/local'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { parseRoute, routeText } from '../../../shared/netEngine/routes'
import { RowMenu } from '../integrations/RowMenu'
import { SettingsRow, Switch } from '../settings/SettingsRow'
import { classOf, deviceDirectNote, deviceRoutes, engineLink, inboundWayRows, ROUTE_KIND } from './engineRows'
import { SshAddSteps } from './SshAddSteps'

type Adding = 'tailnet' | 'ssh' | 'address' | 'quic'

const STATE_WORDS = { 'in use': 'In use', available: 'Available', 'not confirmed': 'Not confirmed', failed: 'Failed' } as const

/**
 * A device's routes in its open row. The routes this computer dials it on, in the route selector's cost order (same
 * network, Tailscale, internet and Direct QUIC, tunnel and SSH, relay): each with its kind, address and state, and a
 * route that failed with why, in plain words. The cheapest route that works is the one in use. Add route adds a kind
 * (Tailscale, SSH, a port forward or tunnel, Direct QUIC); the helper's refusal (Direct QUIC needs a relay route) shows
 * as the section's error. Remove removes a route for good.
 *
 * Apart from those, for a device that uses this computer (a phone, a computer let in): the ways it may reach this
 * computer over, each with a switch (its grant's ways, which the helper enforces). Turning one off closes its
 * connections over that way only; this computer's own tunnels and relays stay as they are for every other device
 * (Reach this computer manages them). A phone, or a computer only let in, shows only those ways once they are known.
 */
export function RoutesPanel({
  device,
  busy,
  action,
  onChanged
}: {
  device: NetEngineDevice
  busy: boolean
  /** Runs a daemon call; answers undefined when it failed (the section shows the error). */
  action: (method: PlatformRequestMethod, params: unknown) => Promise<unknown>
  onChanged: () => void
}) {
  const [adding, setAdding] = useState<Adding>()
  const [text, setText] = useState('')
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

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    const address = withPort(text.trim(), device)
    if (await action('netEngine.address.add', { node: device.node, address })) {
      setText('')
      setAdding(undefined)
    }
  }

  return (
    <>
    {listsRoutes && (
    <div className="engine-routes" role="group" aria-label={dials ? `Routes to ${device.name}` : `Routes used by ${device.name}`}>
      {choice && (
        <SettingsRow
          indent
          title="Route selection"
          description={!choice.preferred ? 'Automatic' : selected?.state === 'in use'
            ? 'Using the route you chose'
            : selected?.state === 'failed' || choice.checks.find(check => check.key === choice.preferred)?.failed || !selected
              ? 'Your route is unavailable. Using automatic selection until it reconnects.'
              : 'Waiting for your chosen route. Automatic selection is active.'}
          control={choice.preferred && (
            <button type="button" className="settings-btn" disabled={busy} onClick={() => choose('automatic')}>
              Automatic
            </button>
          )}
        />
      )}
      {directNote && (
        <SettingsRow
          indent
          data-route-note="direct"
          title="Direct"
          description={
            <span className="engine-row-line" title={directNote.reason}>
              {directNote.why}
            </span>
          }
        />
      )}
      {routes.map((route) => (
        <SettingsRow
          key={route.key}
          indent
          data-route-state={route.state}
          data-route-key={route.key}
          title={ROUTE_KIND[route.cls]}
          description={
            <span className="engine-row-line">
              {route.address && (
                <>
                  <span title={route.full}>{route.address}</span>
                  {' · '}
                </>
              )}
              <span
                className={route.state === 'failed' ? 'settings-status-warn' : route.state === 'in use' ? 'engine-route-live' : undefined}
                title={route.reason}
              >
                {route.state === 'failed' && route.why ? route.why : STATE_WORDS[route.state]}
              </span>
              {route.state !== 'failed' && route.why && <span title={route.reason}>{` · ${route.why}`}</span>}
              {route.link && <span>{` · ${route.link}`}</span>}
              {choice && route.cls === 'quic' && <span> · Automatic only</span>}
            </span>
          }
          control={
            <>
            {choice?.checks.some(check => check.key === route.key) && (
              <button type="button" className="settings-btn" disabled={busy || choice.preferred === route.key}
                onClick={() => choose(route.key)}>
                {choice.preferred === route.key ? 'Chosen' : 'Use'}
              </button>
            )}
            {route.remove ? (
              <RowMenu
                label={`Actions for ${ROUTE_KIND[route.cls]} ${route.address ?? ''}`.trim()}
                disabled={busy}
                items={[
                  {
                    label: 'Remove route',
                    danger: true,
                    action: 'engine-route-remove',
                    onSelect: () => void action(route.remove!.method, route.remove!.params)
                  }
                ]}
              />
            ) : undefined}
            </>
          }
        />
      ))}

      {!dials ? null : !adding ? (
        <SettingsRow
          indent
          title={
            <button
              type="button"
              className="settings-btn"
              disabled={busy}
              title="The cheapest route that works is used; a cheaper one takes over as soon as it works."
              onClick={() => setAdding('tailnet')}
            >
              Add route
            </button>
          }
        />
      ) : (
        <div className="engine-route-add" role="group" aria-label="Add route">
          <div className="engine-route-kinds" role="radiogroup" aria-label="Kind">
            {(
              [
                ['tailnet', 'Tailscale'],
                ['ssh', 'SSH'],
                ['address', 'Port forward or tunnel'],
                ['quic', 'Direct QUIC']
              ] as const
            ).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                role="radio"
                aria-checked={adding === kind}
                className={`settings-btn${adding === kind ? ' engine-route-kind-on' : ''}`}
                onClick={() => {
                  setAdding(kind)
                  setText('')
                }}
              >
                {label}
              </button>
            ))}
            <button type="button" className="settings-btn" onClick={() => setAdding(undefined)}>
              Cancel
            </button>
          </div>
          {adding === 'quic' ? (
            <div className="engine-paste">
              <span className="engine-row-line">Punched through a relay route; it needs one.</span>
              <button
                type="button"
                className="settings-btn primary"
                disabled={busy}
                onClick={() =>
                  void action('netEngine.address.add', { node: device.node, address: 'quic' }).then((done) => {
                    // Only this form closes: another kind picked meanwhile stays open.
                    if (done) setAdding((current) => (current === 'quic' ? undefined : current))
                  })
                }
              >
                Add
              </button>
            </div>
          ) : adding === 'ssh' ? (
            <SshAddSteps
              onDone={() => {
                setAdding(undefined)
                onChanged()
              }}
            />
          ) : (
            <form className="engine-paste" onSubmit={(event) => void submit(event)}>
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
                onChange={(event) => setText(event.target.value)}
              />
              {adding === 'tailnet' && !!tailnetOffered.length && (
                <datalist id={`tailnet-${device.node}`}>
                  {tailnetOffered.map((route) => (
                    <option key={route} value={routeText(route)} />
                  ))}
                </datalist>
              )}
              <button
                type="submit"
                className="settings-btn primary"
                disabled={busy || !text.trim()}
                title="Adding it allows it."
              >
                Add
              </button>
            </form>
          )}
        </div>
      )}
    </div>
    )}
    {waysIn.length > 0 && (
      <div className="engine-routes" role="group" aria-label={`Ways ${device.name} may reach this computer`}>
        <SettingsRow title="Can reach this computer over" />
        {waysIn.map((row) => {
          const label = ROUTE_KIND[row.way]
          const link = row.inUse ? engineLink(device) : undefined
          return (
            <SettingsRow
              key={row.way}
              indent
              data-way={row.way}
              disabled={row.blocked === 'needs-relay'}
              title={label}
              description={
                row.blocked === 'needs-relay' ? (
                  <span className="engine-row-line">Needs Relay</span>
                ) : row.inUse ? (
                  <span className="engine-row-line">
                    <span className="engine-route-live">In use</span>
                    {link && ` · ${link}`}
                  </span>
                ) : undefined
              }
              control={
                <span
                  title={
                    row.blocked === 'last-way'
                      ? 'At least one way stays on. Remove the device to stop it using this computer.'
                      : row.blocked === 'needs-relay'
                        ? 'Direct QUIC starts through a relay connection. Turn Relay on first.'
                        : row.on && row.inUse
                          ? `Turning it off disconnects ${device.name} now.`
                          : undefined
                  }
                >
                  <Switch
                    checked={row.on}
                    label={`${device.name} may reach this computer over ${label}`}
                    disabled={busy || !!row.blocked}
                    onChange={() => void action('netEngine.grant.setWays', { node: device.node, ways: row.next })}
                  />
                </span>
              }
            />
          )
        })}
      </div>
    )}
    </>
  )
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
