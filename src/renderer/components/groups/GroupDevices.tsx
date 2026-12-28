import { useCallback, useEffect, useRef, useState } from 'react'
import type { DeviceList } from '../../../shared/groups'
import { Trash2 } from '../../lib/icons'
import { useGroupsStore, type GroupView } from '../../stores/groupsStore'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { CopyButton } from '../settings/IconButtons'

/** A comparison code, grouped in fours so two people can read it to each other. */
const grouped = (code: string) => code.toUpperCase().match(/.{1,4}/g)?.join(' ') ?? code

/**
 * This member's devices in a Group (private server or hosted), and devices asking to be added on private servers
 * (issue #3287, D4). Shown when the client offers `groups.devices` (Rule 7). The store freezes each approval and
 * removal with its opId until the client answers it, so trying again never sends a different request (Rule 4).
 */
export function GroupDevices({ view }: { view: GroupView }) {
  return <MemberDevices key={view.group.groupId + ':' + view.group.myMemberId} view={view} />
}

function MemberDevices({ view }: { view: GroupView }) {
  const { group } = view
  const devices = useGroupsStore((s) => s.devices)
  const online = useGroupsStore((s) => s.online)
  const [list, setList] = useState<DeviceList>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const groupId = group.groupId
  const [link, setLink] = useState<{ locator: string; expires: number }>()
  const generation = useRef(0)
  const latestRead = useRef(0)

  const load = useCallback(async () => {
    if (!devices) return
    const turn = generation.current
    const read = ++latestRead.current
    try {
      const result = await devices({ action: 'list', groupId })
      if (turn !== generation.current || read !== latestRead.current) return
      if ('devices' in result && result.groupId === groupId && result.memberId === group.myMemberId)
        setList(result)
      else setList(undefined)
    } catch {
      if (turn !== generation.current || read !== latestRead.current) return
      // Not offered for this Group (a hosted Group, or no access): the section stays hidden.
      setList(undefined)
    }
  }, [devices, groupId, group.myMemberId])
  useEffect(() => {
    const turn = generation.current
    setList(undefined)
    setLink(undefined)
    setBusy(false)
    setError('')
    if (online) void load()
    return () => { generation.current = turn + 1 }
  }, [load, online, group.revision])

  useEffect(() => {
    if (!link) return
    const timer = setTimeout(() => setLink(undefined), Math.max(0, link.expires - Date.now()))
    return () => clearTimeout(timer)
  }, [link])

  async function requestLink() {
    if (!devices || busy || !online || group.hosted || !list?.server) return
    const turn = generation.current
    setBusy(true)
    setError('')
    try {
      const result = await devices({ groupId, action: 'link' })
      if (turn !== generation.current) return
      if (!('locator' in result) || result.groupId !== groupId || result.expires <= Date.now()) throw Error()
      setLink(result)
    } catch {
      if (turn === generation.current) setError('Could not make a device link. Try again.')
    } finally {
      if (turn === generation.current) setBusy(false)
    }
  }

  async function write(input: { action: 'approve'; requestId: string } | { action: 'revoke'; deviceId: string }) {
    if (!devices || busy) return
    latestRead.current++
    const turn = generation.current
    setBusy(true)
    setError('')
    try {
      await useGroupsStore.getState().deviceWrite(view, input)
      if (turn !== generation.current) return
      setLink(undefined)
      await useGroupsStore.getState().reread()
      if (turn === generation.current) await load()
    } catch (error) {
      if (turn !== generation.current) return
      setError(
        (error as { code?: string })?.code === 'uncertain'
          ? 'Can’t confirm this yet. Try again in a moment.'
          : input.action === 'approve'
            ? 'Could not add this device. Try again.'
            : 'Could not remove this device. Try again.'
      )
    } finally {
      if (turn === generation.current) setBusy(false)
    }
  }

  if (!devices || !list) return null
  const disabled = busy || !online
  return (
    <SettingsGroup title={'Your devices · ' + list.devices.length}>
      {!group.hosted && list.server && (
        <SettingsRow
          title="Your other devices"
          description={link ? <>
            Paste this link in Join a Group on your phone or other computer. Check that the codes match before you approve.
            <span className="group-invite-field">
              <input readOnly aria-label="Device link" value={link.locator} onFocus={e => e.target.select()} />
              <CopyButton label="Copy device link" announce text={async () => Date.now() < link.expires ? link.locator : ''} />
            </span>
            Its server has this fingerprint: <code dir="ltr">{list.server}</code>
          </> : 'Use this Group on another device.'}
          control={link
            ? <button className="settings-btn" disabled={disabled} onClick={() => void load()}>Check requests</button>
            : <button className="settings-btn" disabled={disabled} onClick={() => void requestLink()}>Add a device</button>}
        />
      )}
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
