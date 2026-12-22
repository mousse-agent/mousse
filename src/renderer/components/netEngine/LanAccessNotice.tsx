import { useEffect, useState } from 'react'
import type { LanFirewallStatus } from '../../../shared/netEngine/lanFirewall'
import type { NetEngineStatus } from '../../../shared/netEngine/local'
import { SettingsRow } from '../settings/SettingsRow'

/**
 * Platform-aware notice under Same Wi-Fi or network:
 * - Windows: queries Windows Firewall block rules for Mousse / mousse-helper.exe.
 * - macOS: reads structured `status.lanAccess` from the daemon (EHOSTUNREACH on LAN while non-LAN works).
 */
export function LanAccessNotice({ status: engineStatus }: { status: NetEngineStatus }) {
  if (window.mousse?.platform === 'darwin') {
    return <MacLocalNetworkNotice lanAccess={engineStatus.lanAccess} />
  }
  if (window.mousse?.platform === 'win32') {
    return <WindowsFirewallNotice />
  }
  return null
}

function MacLocalNetworkNotice({ lanAccess }: { lanAccess: NetEngineStatus['lanAccess'] }) {
  const [openFailed, setOpenFailed] = useState(false)
  const [opening, setOpening] = useState(false)
  const [restarting, setRestarting] = useState(false)

  if (lanAccess?.state !== 'blocked' || lanAccess.reason !== 'local_network_denied') return null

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
    ? 'Open System Settings › Privacy & Security › Local Network, turn on Mousse (or turn it off and back on), then restart the service.'
    : 'Turn on Mousse in System Settings › Privacy & Security › Local Network, then restart the service. If it is already on, turn it off and back on first.'

  return (
    <SettingsRow
      title={<span role="status" className="settings-status-warn">Local Network access may be blocked</span>}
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
