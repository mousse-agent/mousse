import { useEffect } from 'react'
import { ExternalLink, Smartphone } from '../../lib/icons'
import { openSettingsSection } from '../../lib/settingsNavigation'
import { phonePlatformLabel } from '../../../shared/netEngine/accountPhones'
import type { NetEngineAccount, NetEngineAccountPhone, NetEngineStatus } from '../../../shared/netEngine/local'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { bindProfile } from './PairLinkHost'

/** Where a "phone joined" notification lands. */
export const ACCOUNT_PHONES_ANCHOR = 'devices-account-phones'

/** The Plus dashboard, where a phone leaves the account (it is not removed here: the account manages its access). */
export const PLUS_DASHBOARD_URL = 'https://dash.mousse.work'

/** A phone's row name: the name its grant carries, else "Android phone", "iPhone". */
export function phoneName(phone: NetEngineAccountPhone): string {
  if (phone.name && phone.name.toLowerCase() !== phone.platform.toLowerCase()) return phone.name
  const label = phonePlatformLabel(phone.platform)
  if (!label) return 'Phone'
  return label === 'iPhone' || label === 'iPad' ? label : `${label} phone`
}

const time = (secs: number): string =>
  new Date(secs * 1000).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })

/** The one status line for account access, with its tone. */
export function accountLine(
  account: NetEngineAccount,
  now = Date.now()
): { line: string; tone: 'ok' | 'warn' | 'danger' | 'muted' } {
  if (account.state === 'active') return { line: 'Full access from your Plus account', tone: 'ok' }
  if (account.state === 'unsupported')
    return { line: "Your Plus server doesn't support phones on your account yet.", tone: 'muted' }
  if (account.state === 'key_changed' || /link Plus again/i.test(account.why ?? ''))
    return { line: 'Sign in to Mousse Plus again to let your phones in.', tone: 'danger' }
  if (account.state === 'signed_out') return { line: 'Signed out of Mousse Plus.', tone: 'muted' }
  // `error`: the last round with Plus failed; the list in force counts until its expiry, then no phone gets in.
  if (account.notAfter && account.notAfter * 1000 > now)
    return { line: `Can't reach Mousse Plus. Phones keep access until ${time(account.notAfter)}.`, tone: 'warn' }
  return { line: "Can't reach Mousse Plus. Phones on your account can't connect.", tone: 'danger' }
}

const TONE_CLASS = {
  ok: 'settings-status-ok',
  warn: 'settings-status-warn',
  danger: 'settings-status-bad',
  muted: 'settings-muted'
} as const

/**
 * Phones on your Plus account, under Mousse Plus on Settings → Devices (mousse-net docs/account-trust-design.md §8.3):
 * a phone signed in to the same Mousse Plus account uses this computer with full access and no pairing. Each shows
 * its name, platform and whether it is connected; a phone that joined while this computer watched is marked new.
 * There is no Remove: the account manages its access, so it leaves in the Plus dashboard.
 */
export function AccountPhonesGroup({ status }: { status: NetEngineStatus }) {
  const account = status.account
  if (!status.on || !account || account.state === 'off' || account.state === 'signed_out') return null
  const { line, tone } = accountLine(account)
  const openDashboard = () => void window.mousse.providers?.openLoginUrl?.(PLUS_DASHBOARD_URL)
  return (
    <SettingsGroup
      anchor="devices-account-phones"
      title="Phones on your Plus account"
      icon={Smartphone}
      className="devices-group engine-group"
      description={<span className={TONE_CLASS[tone]} data-account-status={account.state}>{line}</span>}
    >
      {account.phones.length === 0 ? (
        // Only a current list says there are none; otherwise the status line says what is wrong.
        account.state === 'active' && (
          <p className="settings-muted devices-note">No phones yet. Sign in to Mousse Plus on your phone and it shows here.</p>
        )
      ) : (
        account.phones.map((phone) => (
          <SettingsRow
            key={phone.identity}
            leading={<Smartphone size={16} aria-hidden="true" />}
            title={phoneName(phone)}
            description={
              <span data-account-phone={phone.identity}>
                {phone.connected ? (
                  <span className="settings-status-ok">Connected</span>
                ) : (
                  'Not connected'
                )}
                {phone.paired ? ' · Also paired' : ''}
                {phone.joinedAt !== undefined && (
                  <>
                    {' · '}
                    <span className="settings-status-warn" title="It joined your Mousse Plus account recently.">
                      New
                    </span>
                  </>
                )}
              </span>
            }
            control={
              <button
                type="button"
                className="settings-icon-btn"
                title="Manage in dashboard"
                aria-label={`Manage ${phoneName(phone)} in dashboard`}
                onClick={openDashboard}
              >
                <ExternalLink size={14} />
              </button>
            }
          />
        ))
      )}
    </SettingsGroup>
  )
}

/**
 * A "phone joined your Plus account" notification was clicked (main shows them, once per join): this window switches
 * to its profile, then opens Settings → Devices at Phones on your Plus account.
 */
export function AccountPhonesOpener() {
  useEffect(() => {
    const bridge = window.mousse?.netEngine
    if (!bridge?.onOpenAccountPhones) return
    return bridge.onOpenAccountPhones((target) => {
      void bindProfile(target.profileId).then((bound) => {
        if (bound) openSettingsSection('connections', ACCOUNT_PHONES_ANCHOR)
      })
    })
  }, [])
  return null
}
