import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { SshRecordView } from '../../../../shared/net/local'
import { levelThere } from '../../../lib/levelThere'
import { versionTag, type Device } from '../../../lib/netDevices'
import { RemoteUpdateDialog } from '../../devices/RemoteUpdateDialog'
import { UpdateRemoteDialog } from '../../devices/SshRecordDialogs'
import { computerUpdateWay } from '../computerUpdate'
import type { VersionAction } from './DetailsBox'
import type { DeviceRow, DeviceView } from './deviceView'
import { updateCall } from './updateCall'
import { shortVersion } from './versions'

/** What can be done about a device's version from here. */
export interface DeviceUpdate {
  /** Beside the version on its card. */
  button?: { title: string; run: () => void }
  /** The same in Details, or going back, or asking it again. */
  action?: VersionAction
  /** Where it is updated when not from here. */
  note?: string
}

type UpdateRow = DeviceRow & Pick<Device, 'node' | 'name' | 'state'>

/**
 * Updating other computers from the page: over SSH, by asking their app, or where to do it by hand. On the page of
 * another computer (`at`), that one asks them, for its own version `current`.
 */
export function useDeviceUpdates(devices: readonly UpdateRow[], current: string | undefined, reload: () => void, at?: string) {
  const [updating, setUpdating] = useState<{ node: string; name: string; version: string; runs?: string; rollback?: boolean }>()
  const [overSsh, setOverSsh] = useState<{ record: SshRecordView; name: string }>()
  const [checks, setChecks] = useState<Record<string, 'checking' | 'same' | 'failed'>>({})
  // One that updates itself but did not say it takes requests may have opened its app since: asked once per visit.
  const asked = useRef(new Set<string>())
  useEffect(() => {
    const quiet = devices.filter(
      (device) =>
        device.state === 'open' &&
        device.update?.self &&
        !device.update.requests &&
        !asked.current.has(device.node) &&
        versionTag(device, current)?.label === 'Behind'
    )
    if (!quiet.length) return
    for (const device of quiet) asked.current.add(device.node)
    void Promise.allSettled(quiet.map((device) => updateCall(at, { node: device.node, step: 'refresh' }))).then(reload)
  }, [devices, current, reload, at])

  const check = async (node: string) => {
    setChecks((now) => ({ ...now, [node]: 'checking' }))
    const answer = await updateCall(at, { node, step: 'version' }).then(
      () => 'same' as const,
      () => 'failed' as const
    )
    reload()
    setChecks((now) => ({ ...now, [node]: answer }))
  }

  const updateOf = (view: DeviceView, row: UpdateRow | undefined, record?: SshRecordView): DeviceUpdate => {
    const { name, node } = view
    const cut = view.engine?.needsUpdate
    if (!row || view.phone || cut?.who === 'here') return {}
    // From afar, one known to give that computer less than Full isn't asked: it would refuse.
    const level = at && view.engine?.access.there && levelThere(view.engine.access.there)
    const canAsk = view.outside === 'on' && (!level || level === 'full')
    const way = computerUpdateWay(row, { name, current, record, canAsk, refused: !!cut })
    const kept = canAsk && row.state === 'open' && row.update?.requests ? row.update.rollback : undefined
    const back: VersionAction | undefined = kept
      ? {
          label: `Go back to ${shortVersion(kept)}`,
          title: `Puts back ${kept}, which ${name} kept, after a 10-second countdown there`,
          run: () => setUpdating({ node, name, version: kept, rollback: true, ...(row.version ? { runs: row.version } : {}) })
        }
      : undefined
    if (!way) return back ? { action: back } : {}
    if (way.kind === 'there') {
      const state = checks[node]
      return {
        note: state === 'failed' ? `${name} didn’t answer. ${way.hint}` : way.hint,
        ...(way.check && state !== 'checking'
          ? { action: { label: 'Check again', title: `Asks ${name} whether it can be updated from here now`, run: () => void check(node) } }
          : back
            ? { action: back }
            : {})
      }
    }
    const title = way.kind === 'ssh' ? `Updates ${name} over SSH, as this computer installed it` : `Installs ${current} on ${name} after a 10-second countdown there`
    const run =
      way.kind === 'ssh'
        ? () => setOverSsh({ record: way.record, name })
        : () => setUpdating({ node, name, version: current!, ...(row.version ? { runs: row.version } : {}) })
    return { button: { title, run }, action: { label: current ? `Update to ${shortVersion(current)}` : 'Update', title, primary: true, run } }
  }

  const dialogs: ReactNode = (
    <>
      {updating && (
        <RemoteUpdateDialog
          node={updating.node}
          name={updating.name}
          version={updating.version}
          runs={devices.find((item) => item.node === updating.node)?.version}
          rollback={updating.rollback}
          at={at}
          onClose={() => {
            setUpdating(undefined)
            reload()
          }}
        />
      )}
      {overSsh && <UpdateRemoteDialog record={overSsh.record} name={overSsh.name} onClose={() => setOverSsh(undefined)} onDone={reload} />}
    </>
  )
  /** A device cut off for its version can't answer an update any more: what was open for it closes, or for any without `nodes`. */
  const cut = (nodes?: ReadonlySet<string>) => updating && nodes?.has(updating.node) !== false && setUpdating(undefined)
  return { updateOf, dialogs, cut }
}
