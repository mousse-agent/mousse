import { create } from 'zustand'

/** An answer on a phone's card that failed after its card was gone (`stale`, `no_request`, `store_failed`). */
export interface AccountAnswerNotice {
  request: string
  name: string
  text: string
}

/**
 * Those failures, kept in this window until dismissed: shown in Phones on your account, so a toast pushed out by newer
 * ones never loses one.
 */
export const useAccountAnswerNotices = create<{ notices: AccountAnswerNotice[] }>(() => ({ notices: [] }))

export function addAccountAnswerNotice(notice: AccountAnswerNotice): void {
  useAccountAnswerNotices.setState(({ notices }) => ({
    notices: [...notices.filter((item) => item.request !== notice.request), notice]
  }))
}

export function dismissAccountAnswerNotice(request: string): void {
  useAccountAnswerNotices.setState(({ notices }) => ({ notices: notices.filter((item) => item.request !== request) }))
}
