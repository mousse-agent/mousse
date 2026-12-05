import { useEffect, useState } from 'react'
import type { LanFirewallStatus } from '../../../shared/netEngine/lanFirewall'
import { SettingsRow } from '../settings/SettingsRow'

export function LanFirewallNotice() {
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
    ? 'Your organization manages this setting. Ask your administrator to allow Mousse.'
    : status === 'needs-admin'
      ? 'Ask a Windows administrator to allow Mousse on private networks.'
      : openFailed
        ? 'Open Windows Firewall and choose Allow an app through Windows Firewall.'
        : opened
          ? 'Choose Change settings and allow Mousse on Private. If the block remains, review Mousse’s inbound rules in Advanced settings.'
          : 'Allow Mousse on private networks in Windows Firewall.'

  return (
    <SettingsRow
      title={<span role="status" className="settings-status-warn">Windows Firewall blocks Mousse on private networks</span>}
      description={guidance}
      control={status === 'blocked' && (
        <button type="button" className="settings-btn" disabled={opening} onClick={() => void openSettings()}>
          Open firewall settings
        </button>
      )}
    />
  )
}
