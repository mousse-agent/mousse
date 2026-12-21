import { useCallback, useEffect, useState } from 'react'
import type { DeviceList } from '../../../shared/groups'
import { Trash2 } from '../../lib/icons'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'

/** A comparison code, grouped in fours so two people can read it to each other. */
const grouped = (code: string) => code.toUpperCase().match(/.{1,4}/g)?.join(' ') ?? code

/**
 * This member's devices in a Group (private server or hosted), and devices asking to be added on private servers
 * (issue #3287, D4). Shown when the client offers `groups.devices` (Rule 7). The store freezes each approval and
 * removal with its opId until the client answers it, so trying again never sends a different request (Rule 4).
 */
export function GroupDevices({ view }: { view: GroupView }) {
  const { group } = view
  const devices = useGroupsStore((s) => s.devices)
  const online = useGroupsStore((s) => s.online)
  const [list, setList] = useState<DeviceList>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const groupId = group.groupId

  const load = useCallback(async () => {
    if (!devices) return
    try {
      const result = await devices({ action: 'list', groupId })
      if ('devices' in result && result.groupId === groupId) setList(result)
    } catch {
      // Not offered for this Group (a hosted Group, or no access): the section stays hidden.
      setList(undefined)
    }
  }, [devices, groupId])
  useEffect(() => {
    setList(undefined)
    setError('')
    void load()
  }, [load])

  async function write(input: { action: 'approve'; requestId: string } | { action: 'revoke'; deviceId: string }) {
    if (!devices || busy) return
    setBusy(true)
    setError('')
    try {
      await useGroupsStore.getState().deviceWrite(view, input)
      await useGroupsStore.getState().refresh()
      await load()
    } catch (error) {
      setError(
        (error as { code?: string })?.code === 'uncertain'
          ? 'Can’t confirm this yet. Try again in a moment.'
          : input.action === 'approve'
            ? 'Could not add this device. Try again.'
            : 'Could not remove this device. Try again.'
      )
    } finally {
      setBusy(false)
    }
  }

  if (!devices || !list) return null
  const disabled = busy || !online
  return (
    <SettingsGroup title={'Your devices · ' + list.devices.length}>
      {list.requests.map((r) => (
        <SettingsRow
          key={r.requestId}
          title="New device"
          description={'Code ' + grouped(r.comparison) + ' · check it matches on that device'}
          control={
            <button
              className="settings-btn"
              aria-label={'Add device with code ' + grouped(r.comparison)}
              disabled={disabled}
              onClick={() => void write({ action: 'approve', requestId: r.requestId })}
            >
              Add
            </button>
          }
        />
      ))}
      {list.devices.map((d) => (
        <SettingsRow
          key={d.deviceId}
          title={d.current ? 'This device' : 'Device ' + d.deviceId.slice(0, 8)}
          description={d.addedAt !== undefined ? 'Added ' + new Date(d.addedAt).toLocaleDateString() : undefined}
          control={
            d.current ? null : (
              <button
                className="settings-icon-btn"
                title="Remove device"
                aria-label={'Remove device ' + d.deviceId.slice(0, 8)}
                disabled={disabled}
                onClick={() => void write({ action: 'revoke', deviceId: d.deviceId })}
              >
                <Trash2 size={14} />
              </button>
            )
          }
        />
      ))}
      {error && <p role="alert">{error}</p>}
    </SettingsGroup>
  )
}
