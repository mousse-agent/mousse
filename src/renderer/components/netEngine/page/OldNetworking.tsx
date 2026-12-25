import { useState } from 'react'
import type { SshRecordView } from '../../../../shared/net/local'
import { heldDevices, passLapsed } from '../../../lib/netDevices'
import { SettingsGroup, SettingsRow } from '../../settings/SettingsRow'
import { Modal } from '../../ui/Modal'
import {
  LegacyHeldRow,
  LegacyJoinRow,
  LegacyUnfinishedSshRow,
  LegacyUnlockRow,
  type LegacyNet
} from '../legacyRows'
import { asSomebody } from './accessWords'
import { usePage } from './pageApi'

/** What the old networking needs from this owner, for devices paired under it. Nothing shows for anyone else. */
export function OldNetworking({ legacy, onUndo }: { legacy: LegacyNet; onUndo: (record: SshRecordView, name: string) => void }) {
  const { busy, act, remove, reload } = usePage()
  const [notNow, setNotNow] = useState<string[]>([])
  const [givingUp, setGivingUp] = useState(false)
  const v1 = legacy.status
  const locked = v1?.keystore === 'locked'
  const join = v1 && !v1.self ? v1.unfinishedJoin : undefined
  const name = join?.name ?? 'the other computer'
  const unfinished = legacy.ssh.filter((record) => record.phase !== 'done' && !record.node)
  const held = heldDevices(legacy.devices).filter(({ device }) => !notNow.includes(device.node))
  const lapsed = passLapsed(v1)
  const rows = [
    v1?.self && locked && (
      <LegacyUnlockRow key="unlock" busy={busy} onUnlock={(passphrase) => void act('net.unlock', { passphrase })} />
    ),
    v1?.computerIdentity === 'missing' && <SettingsRow key="identity" title="This computer’s identity file is missing" />,
    join && (
      <LegacyJoinRow
        key="join"
        name={join.name}
        locked={!!locked}
        busy={busy}
        onRetry={(passphrase) => void act('net.join.retry', passphrase ? { passphrase } : {})}
        onGiveUp={() => setGivingUp(true)}
      />
    ),
    ...unfinished.map((record) => (
      <LegacyUnfinishedSshRow key={record.id} record={record} busy={busy} onUndo={() => onUndo(record, record.endpoint)} />
    )),
    ...held.map(({ device, side }) => (
      <LegacyHeldRow
        key={`held-${device.node}`}
        device={device}
        side={side}
        busy={busy}
        canRemove={!!v1?.self?.isAuthority}
        onAllow={() => void act('bridge.allow', { node: device.node, whose: asSomebody(device.name, 'read') })}
        onNotNow={() => setNotNow((list) => [...list, device.node])}
        onRemove={() => remove(device.node)}
      />
    )),
    lapsed && (
      <SettingsRow
        key="lapsed"
        title="This computer was away too long"
        description="Open Mousse on your other computer and it comes back by itself, usually within a minute."
        control={
          <button type="button" className="settings-btn" disabled={busy} onClick={reload}>
            Check now
          </button>
        }
      />
    )
  ].filter(Boolean)
  return (
    <>
      {rows.length > 0 && <SettingsGroup className="dp-old">{rows}</SettingsGroup>}
      {givingUp && (
        <Modal
          open
          title={`Give up connecting to ${name}?`}
          onClose={() => setGivingUp(false)}
          footer={
            <button
              type="button"
              className="settings-btn devices-dialog-btn danger-fill"
              disabled={busy}
              onClick={() => {
                setGivingUp(false)
                void act('net.join.abandon', {})
              }}
            >
              Give up
            </button>
          }
        >
          <p>{join?.name ?? 'The other computer'} may already list this computer. If it does, remove it there.</p>
        </Modal>
      )}
    </>
  )
}
