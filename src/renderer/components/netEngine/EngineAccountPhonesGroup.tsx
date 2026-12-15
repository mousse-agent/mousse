import { useEffect, useState } from 'react'
import { Smartphone } from '../../lib/icons'
import { formatAgo } from '../../lib/formatAgo'
import type { NetEngineAccountPhone, NetEngineStatus } from '../../../shared/netEngine/local'
import { accountPhonesShown, isNewPhone, platformLabel } from './accountPhones'
import { tellAccountPhones } from '../../lib/accountPhoneNotices'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'

/** The row's second line: platform and when it was last seen, when known. */
function phoneLine(phone: NetEngineAccountPhone, now: number): string {
  const parts = [platformLabel(phone.platform)].filter(Boolean)
  if (phone.lastSeenAt !== undefined) {
    const ago = formatAgo(phone.lastSeenAt, now)
    if (ago) parts.push(ago === 'just now' ? 'Seen just now' : `Seen ${ago}`)
  }
  return parts.join(' · ')
}

/** Ticks once a minute, for "Seen 5m ago" and the New mark. */
function useMinute(): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}

/**
 * Phones on your account, after the Mousse Plus card in Settings → Devices (account trust, design §8.3): each phone
 * signed in to this computer's Plus account has full access here. Hidden when networking is off, Plus is not linked,
 * or the helper has no account access.
 */
export function EngineAccountPhonesGroup({ status }: { status: NetEngineStatus }) {
  const now = useMinute()
  const account = accountPhonesShown(status)
  // The window tells each new phone once wherever it is; with Devices open, from here too.
  useEffect(() => tellAccountPhones(status), [status])
  if (!account) return null
  return (
    <SettingsGroup
      title="Phones on your account"
      anchor="devices-account-phones"
      className="devices-group engine-account-phones"
    >
      {account.phones.length === 0 ? (
        <SettingsRow description="Phones signed in to the same Mousse Plus account show up here." />
      ) : (
        account.phones.map((phone) => (
          <SettingsRow
            key={phone.id}
            leading={<Smartphone size={18} aria-hidden="true" />}
            title={
              <>
                {phone.name}
                {isNewPhone(phone, now) && <span className="engine-account-new">New</span>}
              </>
            }
            description={phoneLine(phone, now) || undefined}
          />
        ))
      )}
    </SettingsGroup>
  )
}
