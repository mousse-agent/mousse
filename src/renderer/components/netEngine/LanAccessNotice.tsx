import { useEffect, useState } from 'react'
import type { LanFirewallStatus } from '../../../shared/netEngine/lanFirewall'
import { LOCAL_NETWORK_DENIED_DETAIL, LOCAL_NETWORK_DENIED_SUMMARY, lanInUse, type NetEngineStatus } from '../../../shared/netEngine/local'
import { SettingsRow } from '../settings/SettingsRow'

/**
 * Platform-aware notice under Same Wi-Fi or network:
 * - Windows: queries Windows Firewall block rules for Mousse / mousse-helper.exe.
 * - macOS: reads structured `status.lanAccess` from the daemon (EHOSTUNREACH on LAN while non-LAN works). No warning
 *   while a device is connected over this network: only looking for new ones is affected then.
 */
export function LanAccessNotice({ status: engineStatus }: { status: NetEngineStatus }) {
  if (window.mousse?.platform === 'darwin') {
    return <MacLocalNetworkNotice lanAccess={engineStatus.lanAccess} works={lanInUse(engineStatus)} />
  }
  if (window.mousse?.platform === 'win32') {
    return <WindowsFirewallNotice />
  }
  return null
}

function MacLocalNetworkNotice({ lanAccess, works }: { lanAccess: NetEngineStatus['lanAccess']; works: boolean }) {
  const [openFailed, setOpenFailed] = useState(false)
  const [opening, setOpening] = useState(false)
  const [restarting, setRestarting] = useState(false)

  if (lanAccess?.state !== 'blocked' || lanAccess.reason !== 'local_network_denied') return null
  if (works)
    return (
      <SettingsRow
        title="Connections on this network work"
        description="macOS stops Mousse from looking for more devices here, so some may not be found by themselves."
      />
    )

  const openSettings = async () => {
    setOpening(true)
    setOpenFailed(false)
    try {
      const ok = await window.mousse.lanAccess.openLocalNetworkSettings()
      setOpenFailed(!ok)
    } catch {
      setOpenFailed(true)
    } finally {
      setOpening(false)
    }
  }

  const restartService = async () => {
    setRestarting(true)
    try {
      // Not ok: a window kept the app open (unsaved edits), and nothing was restarted.
      const { ok } = await window.mousse.lanAccess.restartService()
      if (!ok) setRestarting(false)
    } catch {
      setRestarting(false)
    }
  }

  const guidance = openFailed
    ? 'Open System Settings › Privacy & Security › Local Network yourself. If Mousse is off there, turn it on and restart the service. If it is on, the block has another cause.'
    : LOCAL_NETWORK_DENIED_DETAIL

  return (
    <SettingsRow
      title={<span role="status" className="settings-status-warn">{LOCAL_NETWORK_DENIED_SUMMARY}</span>}
      description={guidance}
      control={
        <span style={{ display: 'inline-flex', gap: 8 }}>
          <button type="button" className="settings-btn" disabled={opening} onClick={() => void openSettings()}>
            Open Local Network settings
          </button>
          <button type="button" className="settings-btn" disabled={restarting} onClick={() => void restartService()}>
            Restart service
          </button>
        </span>
      }
    />
  )
}

function WindowsFirewallNotice() {
  const [status, setStatus] = useState<LanFirewallStatus>('unknown')
  const [opened, setOpened] = useState(false)
  const [opening, setOpening] = useState(false)
  const [openFailed, setOpenFailed] = useState(false)

  useEffect(() => {
    const firewall = window.mousse?.lanFirewall
    if (!firewall) return
    let active = true
    let checking = false
    let refreshRequested = false
    const check = async () => {
      if (checking) {
        refreshRequested = true
        return
      }
      checking = true
      do {
        refreshRequested = false
        let result: LanFirewallStatus
        try {
          result = await firewall.status()
        } catch {
          result = 'unknown'
        }
        if (active && !refreshRequested) setStatus(result)
      } while (active && refreshRequested)
      checking = false
    }
    const onFocus = () => { void check() }
    onFocus()
    window.addEventListener('focus', onFocus)
    return () => {
      active = false
      window.removeEventListener('focus', onFocus)
    }
  }, [])

  if (status === 'clear' || status === 'unknown') return null

  const openSettings = async () => {
    setOpening(true)
    setOpenFailed(false)
    try {
      const success = await window.mousse.lanFirewall.openSettings()
      setOpened(success)
      setOpenFailed(!success)
    } catch {
      setOpenFailed(true)
    } finally {
      setOpening(false)
    }
  }

  const guidance = status === 'managed'
    ? 'Your organization manages this setting. Ask your administrator to allow Mousse and mousse-helper.exe.'
    : status === 'needs-admin'
      ? 'Ask a Windows administrator to allow Mousse and mousse-helper.exe on this network.'
      : openFailed
        ? 'Open Windows Firewall, choose Allow an app through Windows Firewall, and review Advanced settings → Inbound Rules for any Block rule on Mousse or mousse-helper.exe.'
        : opened
          ? 'Choose Change settings and allow Mousse. If the block remains, open Advanced settings → Inbound Rules and remove or allow any Block rule for Mousse or mousse-helper.exe on Private or Public.'
          : 'Allow Mousse and mousse-helper.exe in Windows Firewall (remove any Block rule in Advanced settings → Inbound Rules).'

  return (
    <SettingsRow
      title={<span role="status" className="settings-status-warn">Windows Firewall blocks Mousse on this network</span>}
      description={guidance}
      control={status === 'blocked' && (
        <button type="button" className="settings-btn" disabled={opening} onClick={() => void openSettings()}>
          Open firewall settings
        </button>
      )}
    />
  )
}
