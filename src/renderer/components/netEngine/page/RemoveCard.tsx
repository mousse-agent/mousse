import { useEffect, useState } from 'react'
import type { NetEngineRemovalHost } from '../../../../shared/netEngine/local'
import { ExternalLink } from '../../../lib/icons'
import { openPlusDevices } from '../usePlusAccount'
import type { DeviceView } from './deviceView'
import { usePage } from './pageApi'

const list = (names: readonly string[]): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/**
 * The page's one Remove: "I don't want this device any more". It ends the link here and on the device; where other
 * computers of this owner have the device too, one tick takes it off them as well. Stopping only one direction is what
 * the two switches are for.
 */
export function RemoveCard({ view, onClose }: { view: DeviceView; onClose: () => void }) {
  const page = usePage()
  const { name, node } = view
  const hand = !!view.engine && !view.fromAccount
  const [hosts, setHosts] = useState<Array<NetEngineRemovalHost & { grant: number }>>([])
  const [also, setAlso] = useState(true)
  const identity = !!page.status?.identity
  useEffect(() => {
    if (!hand || !identity) return
    let live = true
    void window.mousse.platformRequest
      .request<{ hosts: NetEngineRemovalHost[] }>('netEngine.removeEverywhere.plan', { node })
      .then((plan) => live && setHosts(plan.hosts.filter((host): host is NetEngineRemovalHost & { grant: number } => host.grant !== null)))
      .catch(() => undefined)
    return () => {
      live = false
    }
  }, [hand, identity, node])

  if (view.fromAccount)
    return (
      <section className="dp-remove" aria-label={`Remove ${name}`}>
        <h3>Remove {name}?</h3>
        <p className="dp-muted">It leaves your Mousse ID, so every computer drops it. To use it again, sign in on it again.</p>
        <div className="dp-actions end">
          <button type="button" className="settings-btn" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="settings-btn danger"
            onClick={() => {
              openPlusDevices(page.status?.plus)
              onClose()
            }}
          >
            <ExternalLink size={14} aria-hidden="true" /> Remove on the website
          </button>
        </div>
      </section>
    )

  const remove = async () => {
    onClose()
    if (view.legacy) return void page.change(`${name} is removed`, { method: 'bridge.revoke', params: { node } })
    if (also && hosts.length)
      await page.act('netEngine.removeEverywhere', { node, hosts: hosts.map(({ host, grant }) => ({ host, grant })) })
    for (const other of view.others) await page.act('netEngine.remove', { node: other })
    await page.change(`${name} is removed`, { method: 'netEngine.remove', params: { node } })
  }
  return (
    <section className="dp-remove" aria-label={`Remove ${name}`}>
      <h3>Remove {name}?</h3>
      <p className="dp-muted">
        {view.online ? 'It disconnects now, here and on it.' : 'It’s gone from here now. It drops this computer when it’s next online.'} To use it again, pair it
        again.
      </p>
      {hosts.length > 0 && (
        <label className="dp-tick">
          <input type="checkbox" checked={also} onChange={(event) => setAlso(event.target.checked)} />
          Also from {list(hosts.map((host) => host.name || host.host.slice(0, 8)))}
        </label>
      )}
      <div className="dp-actions end">
        <button type="button" className="settings-btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="settings-btn danger-fill" disabled={page.busy} onClick={() => void remove()}>
          Remove
        </button>
      </div>
    </section>
  )
}
