import { useEffect, useState } from 'react'
import type { NetEngineRemovalHost } from '../../../../shared/netEngine/local'
import { useEnds } from '../../../lib/access'
import type { DeviceView } from './deviceView'
import { usePage } from './pageApi'
import { deliberate } from './parts'
import { Checkbox } from '../../ui/Tick'

const list = (names: readonly string[]): string =>
  names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`

/** Whether the answer to a Remove still lists the device: the page shows it as Removing until it is gone. */
const stillThere = (answer: unknown, node: string): boolean =>
  !!(answer as { devices?: Array<{ node?: string; device?: string }> }).devices?.some((item) => (item.node ?? item.device) === node)

/**
 * The page's one Remove: "I don't want this device any more". It ends the link here and on the device; where other
 * computers of this owner have the device too, one tick takes it off them as well. A device of the Mousse ID leaves
 * that too.
 */
export function RemoveBox({ view, onClose }: { view: DeviceView; onClose: () => void }) {
  const page = usePage()
  const { name, node } = view
  const hand = !!view.engine && !view.fromAccount
  const [hosts, setHosts] = useState<Array<NetEngineRemovalHost & { grant: number }>>([])
  const [also, setAlso] = useState(true)
  const { place } = page
  const identity = !!page.status?.identity
  const ends = useEnds({ device: node, remove: true }, place.node)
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

  const remove = () => {
    onClose()
    const everywhere = also && hosts.length ? { hosts: hosts.map(({ host, grant }) => ({ host, grant })) } : {}
    void page.change(
      (answer) => (stillThere(answer, node) ? undefined : `${name} is removed`),
      place.node ? { method: 'deviceAccess.remove', params: { node: place.node, device: node } } : view.legacy ? { method: 'bridge.revoke', params: { node } } : { method: 'netEngine.remove', params: { node, ...everywhere } }
    )
  }

  if (view.fromAccount)
    return (
      <>
        <b>Unlink {name}?</b>
        <p className="dp-muted">It leaves your Mousse ID, so every computer drops it. To use it again, sign in on it again.</p>
        {ends && <p>{ends}</p>}
        <div className="dp-actions end">
          <button type="button" className="settings-btn" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="settings-btn danger-fill" disabled={page.busy || ends === undefined} onClick={deliberate(remove)}>
            Unlink
          </button>
        </div>
      </>
    )

  return (
    <>
      <b>Remove {name}?</b>
      <p className="dp-muted">
        {view.online ? `It disconnects now, ${place.at} and on it.` : `It’s gone from ${place.node ? place.name : 'here'} now. It drops ${place.name} when it’s next online.`}
        {view.engine?.onAccount && ' It leaves your Mousse ID too, so every computer drops it.'} To use it again, pair it again.
      </p>
      {ends && <p>{ends}</p>}
      {hosts.length > 0 && (
        <label className="dp-tick">
          <Checkbox checked={also} onChange={(event) => setAlso(event.target.checked)} />
          Also from {list(hosts.map((host) => host.name || host.host.slice(0, 8)))}
        </label>
      )}
      <div className="dp-actions end">
        <button type="button" className="settings-btn" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="settings-btn danger-fill" disabled={page.busy || ends === undefined} onClick={deliberate(remove)}>
          Remove
        </button>
      </div>
    </>
  )
}

/** The same on its own, for a device the page doesn't show beside this computer. */
export const RemoveCard = ({ view, onClose }: { view: DeviceView; onClose: () => void }) => (
  <section className="dp-remove" aria-label={`Remove ${view.name}`}>
    <RemoveBox view={view} onClose={onClose} />
  </section>
)
