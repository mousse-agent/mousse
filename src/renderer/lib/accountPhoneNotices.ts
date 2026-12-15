import { useEffect } from 'react'
import type { NetEngineStatus } from '../../shared/netEngine/local'
import { accountPhonesShown, isNewPhone } from '../components/netEngine/accountPhones'
import { showToast } from '../components/ui/Toast'
import { useAppStore } from '../stores/appStore'
import { openSettingsSection } from './settingsNavigation'

/** Phones this window already asked about, by id and when they joined. */
const asked = new Set<string>()

/** Forgets the phones asked about (tests). */
export function forgetAccountPhoneNotices(): void {
  asked.clear()
}

/** The notice for a phone that joined the Plus account (design §8.3): short, and never a prompt. */
export function accountPhoneNotice(name: string): string {
  return `New phone on your Plus account: ${name}`
}

/**
 * One non-blocking notice per phone that joined this computer's Plus account while the daemon ran. The daemon marks
 * such a phone with `joinedAt` and grants one window the right to show it (`netEngine.accountPhoneNotice.claim`), so
 * it shows once, in one window.
 */
export function tellAccountPhones(status: NetEngineStatus | undefined): void {
  const account = accountPhonesShown(status)
  if (!account) return
  const now = Date.now()
  for (const phone of account.phones) {
    if (phone.joinedAt === undefined || !isNewPhone(phone, now)) continue
    const key = `${phone.id}@${phone.joinedAt}`
    if (asked.has(key)) continue
    asked.add(key)
    void window.mousse.platformRequest
      .request<{ show?: boolean }>('netEngine.accountPhoneNotice.claim', { id: phone.id })
      .then((answer) => {
        if (!answer?.show) return
        showToast({
          key: `account-phone-${phone.id}`,
          message: accountPhoneNotice(phone.name),
          action: { label: 'Show', run: () => openSettingsSection('connections', 'devices-account-phones') }
        })
      })
      .catch(() => undefined)
  }
}

/** How long after networking's last change the window reads its status for new phones. */
export const ACCOUNT_PHONE_READ_MS = 1_000

/**
 * App-wide, in every main window: reads `netEngine.status` shortly after networking says it changed (at most once per
 * `ACCOUNT_PHONE_READ_MS`) and tells about phones that joined, wherever the window is.
 */
export function useAccountPhoneNotices(): void {
  useEffect(() => {
    const platform = window.mousse?.platformRequest
    if (!platform) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = () => {
      timer = undefined
      const profile = useAppStore.getState().profileId
      void platform
        .request<NetEngineStatus>('netEngine.status', {})
        .then((status) => {
          if (useAppStore.getState().profileId === profile) tellAccountPhones(status)
        })
        .catch(() => undefined)
    }
    const off = window.mousse?.netEngine?.onChanged?.((change) => {
      if (change.profileId && change.profileId !== useAppStore.getState().profileId) return
      timer ??= setTimeout(read, ACCOUNT_PHONE_READ_MS)
    })
    return () => {
      off?.()
      if (timer) clearTimeout(timer)
    }
  }, [])
}
