import { useState } from 'react'
import { Monitor, Users } from '../../lib/icons'
import { readSelfNickname } from '../../lib/deviceNicknames'
import { useAppStore } from '../../stores/appStore'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { refreshComputers } from '../../lib/computers'
import { WorkHereRow } from '../devices/WorkHereRow'
import { errorText } from '../devices/useDaemonCall'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { DeviceNickname, saveDeviceNickname } from './DeviceNickname'
import { LetDeviceInDialog, type LetDeviceInStart } from './LetDeviceInDialog'
import { legacyOn, useLegacyNet } from './legacyRows'
import { LegacyAddonRows, legacyAddonsOn, LegacyRelayRows, legacyRelaysSet, LegacyServeRow } from './LegacyRelayRows'
import { ReachSection } from './ReachSection'
import { useEngineStatus } from './useEngineStatus'
import '../../styles/devices.css'
import './engine.css'

/** Brings Reach this computer into view, where a way that needs setting up is set up. */
export function showReach(): void {
  window.setTimeout(
    () => document.querySelector('[data-settings-anchor="devices-engine-reach"]')?.scrollIntoView?.({ block: 'center' }),
    0
  )
}

/**
 * Settings → This computer: how the user's other devices reach the computer running this window and what they may do
 * here. Always this computer, whichever computer Devices last showed. Who can connect holds the computer-wide
 * permission; Reach this computer the ways in. Pairing and each device's own access stay on Devices.
 */
export function ThisComputerSection() {
  const { status, read } = useEngineStatus()
  const legacy = useLegacyNet()
  const v1 = legacy.status
  const v1Ready = legacyOn(v1) && !!v1?.self && v1?.keystore === 'unlocked'
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // Let a device in, opened from a way in here: the tunnel's setup, or a link over it.
  const [letInFrom, setLetInFrom] = useState<LetDeviceInStart>()
  // Its name in this computer's windows and CLI only (the name it gives other computers stays its own).
  const selfName = useAppStore((state) => state.appInfo?.deviceName)
  const realSelfName = useAppStore((state) => state.appInfo?.realDeviceName)
  const selfNickname = useAppStore((state) => state.selfNickname)
  const rename = async (name: string | undefined) => {
    await saveDeviceNickname('self', name)
    await Promise.allSettled([refreshComputers(), readSelfNickname()])
  }
  const nameGroup = (
    <SettingsGroup title="Name" icon={Monitor} className="devices-group">
      <SettingsRow
        anchor="devices-this-name"
        title="Shown on this computer as"
        control={
          <DeviceNickname
            name={selfName ?? 'This computer'}
            realName={selfNickname ? realSelfName : undefined}
            disabled={busy}
            onSave={rename}
          />
        }
      />
    </SettingsGroup>
  )

  const action = async (method: PlatformRequestMethod, params: unknown): Promise<unknown> => {
    setBusy(true)
    setError('')
    try {
      return (await window.mousse.platformRequest.request(method, params)) ?? true
    } catch (cause) {
      setError(errorText(cause))
      return undefined
    } finally {
      setBusy(false)
      read()
      void refreshComputers()
      void legacy.reload().catch(() => undefined)
    }
  }

  if (!status && !v1) return nameGroup
  // Saved by the new networking while v1 is off, and by v1 while it is on.
  const engineWorkHere = status?.workOnThreads !== undefined
  const workHere = engineWorkHere ? status?.workOnThreads : v1Ready ? v1?.workOnThreads : undefined
  // The old networking's ways in and relays, only where they are on or set today.
  const oldWays = legacyAddonsOn(legacy) || legacy.records.tailscale?.action === 'serve'
  const relays = legacyRelaysSet(legacy)
  const run = (method: PlatformRequestMethod, params: unknown) => action(method, params)
  // ReachSection shows nothing without one of these.
  const reaches = !!status && ((status.on && !!(status.reach || status.relays)) || oldWays || relays)
  const networkingOff = !status?.enabled && !legacyOn(v1) && status?.helper.state !== 'not_in_build'

  return (
    <>
      {nameGroup}

      {workHere !== undefined && (
        <SettingsGroup title="Who can connect" icon={Users} className="devices-group">
          <WorkHereRow
            anchor="devices-inbound"
            on={workHere}
            busy={busy}
            onChange={(next) =>
              void action(engineWorkHere ? 'netEngine.workOnThreads' : 'bridge.workOnThreads', { enabled: next })
            }
          />
        </SettingsGroup>
      )}

      {status && (
        <ReachSection
          status={status}
          onChanged={read}
          onSendLink={() => setLetInFrom({ kind: 'link', way: 'tunnel' })}
          onCloudflareSetup={() => setLetInFrom({ kind: 'tunnel' })}
          moreWays={
            oldWays ? (
              <>
                <LegacyAddonRows net={legacy} busy={busy} run={run} />
                <LegacyServeRow net={legacy} busy={busy} run={run} onError={setError} />
              </>
            ) : undefined
          }
          trailing={relays ? <LegacyRelayRows net={legacy} busy={busy} run={run} /> : undefined}
        />
      )}

      {workHere === undefined && !reaches && networkingOff && (
        <p className="settings-muted devices-note">Turn on Networking in Devices to let your other devices reach this computer.</p>
      )}

      {error && (
        <p role="alert" className="chat-error devices-error">
          {error}
        </p>
      )}

      {letInFrom && (
        <LetDeviceInDialog
          status={status}
          initial={letInFrom}
          onSetUp={() => {
            setLetInFrom(undefined)
            showReach()
          }}
          onClose={() => setLetInFrom(undefined)}
        />
      )}
    </>
  )
}
