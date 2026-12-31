import { useEffect } from 'react'
import { accountPhonesShown } from '../../shared/netEngine/asks'
import type { NetEngineAccountNotice, NetEngineStatus } from '../../shared/netEngine/local'
import { isNewPhone } from '../components/netEngine/accountPhones'
import { showToast } from '../components/ui/Toast'
import { useAppStore } from '../stores/appStore'
import { openSettingsSection } from './settingsNavigation'

/** Phones this window already asked about, by id and when they joined. */
const asked = new Set<string>()

/** Forgets the phones asked about (tests). */
export function forgetAccountPhoneNotices(): void {
  asked.clear()
}

/** The notice's second line, under the phone's name: short enough to fit, and never a prompt (design §8.3). */
export const ACCOUNT_PHONE_NOTICE = 'New on your Mousse ID account'

/** The same notice for a phone that waits for Allow here (its card asks), when it asks to connect. */
export const ACCOUNT_PHONE_WAITING = 'Waiting for your Allow'

/** What a notice about a phone says under its name (account trust §16). */
export function accountNoticeText(notice: NetEngineAccountNotice): string {
  if (notice.kind === 'shared_sent') return 'Allowed here. Mousse Plus received the approval for the selected computers.'
  if (notice.kind === 'shared_failed') return 'Allowed here. Your other computers will still ask.'
  return `Allowed by ${notice.by ?? 'another of your computers'}`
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
    // The answer is for the profile asked under: a window that switched meanwhile shows nothing.
    const profile = useAppStore.getState().profileId
    void window.mousse.platformRequest
      .request<{ show?: boolean }>('netEngine.accountPhoneNotice.claim', { id: phone.id })
      .then((answer) => {
        if (!answer?.show || useAppStore.getState().profileId !== profile) return
        showToast({
          key: `account-phone-${phone.id}`,
          title: phone.name,
          message: phone.waiting ? ACCOUNT_PHONE_WAITING : ACCOUNT_PHONE_NOTICE,
          action: { label: 'Show', run: () => openSettingsSection('connections', 'devices-list') }
        })
      })
      // A claim that did not go through (not connected, say) is asked again on a later status.
      .catch(() => asked.delete(key))
  }
  // A phone another computer allowed here, or an Allow whose other computers still ask: once, in one window.
  for (const notice of account.notices ?? []) {
    const key = `notice:${notice.id}`
    if (asked.has(key)) continue
    asked.add(key)
    const profile = useAppStore.getState().profileId
    void window.mousse.platformRequest
      .request<{ show?: boolean }>('netEngine.accountPhoneNotice.claim', { id: notice.id })
      .then((answer) => {
        if (!answer?.show || useAppStore.getState().profileId !== profile) return
        showToast({
          key: `account-notice-${notice.id}`,
          title: notice.name,
          message: accountNoticeText(notice),
          action: { label: 'Show', run: () => openSettingsSection('connections', 'devices-list') }
        })
      })
      .catch(() => asked.delete(key))
  }
}

/** Reads `netEngine.status` and tells its new phones, if the window's profile is still the one read for. */
function readAccountPhones(): void {
  const platform = window.mousse?.platformRequest
  if (!platform) return
  const profile = useAppStore.getState().profileId
  void platform
    .request<NetEngineStatus>('netEngine.status', {})
    .then((status) => {
      if (useAppStore.getState().profileId === profile) tellAccountPhones(status)
    })
    .catch(() => undefined)
}

/** How long after networking's last change the window reads its status for new phones. */
export const ACCOUNT_PHONE_READ_MS = 1_000

/**
 * App-wide, in every main window: reads `netEngine.status` shortly after networking says it changed (at most once per
 * `ACCOUNT_PHONE_READ_MS`) and tells about phones that joined, wherever the window is.
 */
export function useAccountPhoneNotices(): void {
  const profileId = useAppStore((state) => state.profileId)
  const profileReady = useAppStore((state) => state.profileReady)
  // Once the window's profile is active: a phone that joined while the window started is told too.
  useEffect(() => {
    if (profileReady) readAccountPhones()
  }, [profileId, profileReady])
  useEffect(() => {
    const platform = window.mousse?.platformRequest
    if (!platform) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const read = () => {
      timer = undefined
      readAccountPhones()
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
