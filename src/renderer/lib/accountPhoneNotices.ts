import type { NetEngineStatus } from '../../shared/netEngine/local'
import { accountPhonesShown, isNewPhone, platformLabel } from '../components/netEngine/accountPhones'
import { showToast } from '../components/ui/Toast'
import { openSettingsSection } from './settingsNavigation'

/** Phones this window already told about, by id and when they joined. */
const told = new Set<string>()

/** Forgets the phones told about (tests). */
export function forgetAccountPhoneNotices(): void {
  told.clear()
}

/** The notice for a phone that joined the Plus account (design §8.3): never a prompt. */
export function accountPhoneNotice(platform: string): string {
  const label = platformLabel(platform)
  return `A phone${label ? ` (${label})` : ''} joined your Plus account and can use this computer.`
}

/**
 * One non-blocking notice per phone that joined this computer's Plus account while the daemon ran, wherever the
 * window is. The daemon marks such a phone with `joinedAt`; phones already there at start have none.
 */
export function tellAccountPhones(status: NetEngineStatus | undefined): void {
  const account = accountPhonesShown(status)
  if (!account) return
  const now = Date.now()
  for (const phone of account.phones) {
    if (phone.joinedAt === undefined || !isNewPhone(phone, now)) continue
    const key = `${phone.id}@${phone.joinedAt}`
    if (told.has(key)) continue
    told.add(key)
    showToast({
      key: `account-phone-${phone.id}`,
      message: accountPhoneNotice(phone.platform),
      action: { label: 'Show', run: () => openSettingsSection('connections', 'devices-account-phones') }
    })
  }
}
