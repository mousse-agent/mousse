import { useState } from 'react'
import { Monitor, Users } from '../../lib/icons'
import { readSelfNickname } from '../../lib/deviceNicknames'
import { useAppStore } from '../../stores/appStore'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { refreshComputers } from '../../lib/computers'
import { openAddDevice } from '../../lib/settingsNavigation'
import { EditorSshSettings } from '../devices/EditorSshSettings'
import { WorkHereRow } from '../devices/WorkHereRow'
import { errorText } from '../devices/useDaemonCall'
import { Modal } from '../ui/Modal'
import { SettingsGroup, SettingsRow, Switch } from '../settings/SettingsRow'
import { DeviceNickname, saveDeviceNickname } from './DeviceNickname'
import { CloudflareSetup } from './CloudflareSetup'
import { legacyOn, useLegacyNet } from './legacyRows'
import { LegacyAddonRows, legacyAddonsOn, LegacyRelayRows, legacyRelaysSet, LegacyServeRow } from './LegacyRelayRows'
import { ReachSection } from './ReachSection'
import { useEngineStatus } from './useEngineStatus'
import '../../styles/devices.css'
import './engine.css'

/**
 * Settings → This computer: how the user's other devices reach the computer running this window and what they may do
 * here. Always this computer, whichever computer Devices last showed. Networking is the switch for all of it, Who can
 * connect the computer-wide permission, Reach this computer the ways in. Pairing and each device's own access stay on
 * Devices.
 */
export function ThisComputerSection() {
  const { status, read } = useEngineStatus()
  const legacy = useLegacyNet()
  const v1 = legacy.status
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [tunnelSetup, setTunnelSetup] = useState(false)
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
  const workHere = status?.workOnThreads
  // The old networking's ways in and relays, only where they are on or set today.
  const oldWays = legacyAddonsOn(legacy) || legacy.records.tailscale?.action === 'serve'
  const relays = legacyRelaysSet(legacy)
  const run = (method: PlatformRequestMethod, params: unknown) => action(method, params)
  const networking = !!status?.enabled || legacyOn(v1)
  const inBuild = !!status && status.helper.state !== 'not_in_build'
  const setNetworking = async (next: boolean) => {
    if (next) return void action('netEngine.enable', {})
    await action('netEngine.disable', {})
    if (legacyOn(v1)) await action('net.disable', {})
  }

  return (
    <>
      {nameGroup}

      {(inBuild || networking) && (
        <SettingsGroup title="Who can connect" icon={Users} className="devices-group">
          <SettingsRow
            anchor="devices-networking"
            title="Networking"
            description={networking ? 'On · your devices and this computer can use each other' : 'Off · nothing can reach this computer. Your devices are kept.'}
            control={<Switch checked={networking} label="Networking" disabled={busy} onChange={(next) => void setNetworking(next)} />}
          />
          {networking && workHere !== undefined && (
            <WorkHereRow
              anchor="devices-inbound"
              on={workHere}
              busy={busy}
              onChange={(next) => void action('netEngine.workOnThreads', { enabled: next })}
            />
          )}
        </SettingsGroup>
      )}

      {status && (
        <ReachSection
          status={status}
          onChanged={read}
          onSendLink={() => openAddDevice('tunnel')}
          onCloudflareSetup={() => setTunnelSetup(true)}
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

      <EditorSshSettings />

      {error && (
        <p role="alert" className="chat-error devices-error">
          {error}
        </p>
      )}

      {tunnelSetup && (
        <Modal open title="Cloudflare Tunnel" onClose={() => setTunnelSetup(false)}>
          <CloudflareSetup
            connection={status?.cloudflare}
            reach={status?.reach}
            ready={status?.helper.state === 'running'}
            onMake={() => {
              setTunnelSetup(false)
              openAddDevice('tunnel')
            }}
          />
        </Modal>
      )}
    </>
  )
}
