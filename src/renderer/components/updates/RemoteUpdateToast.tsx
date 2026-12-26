import { useEffect, useReducer, useState } from 'react'
import type { RemoteUpdateToast as Toast } from '../../../shared/remoteUpdates'
import { ToastNotice } from '../ui/Toast'

export const secondsUntilUpdate = (installAt: number, now: number): number =>
  Math.max(0, Math.ceil((installAt - now) / 1000))

/** A display clock for scheduled updates. The deadline still belongs to the service. */
export function useUpdateCountdownClock(installAt: number | undefined): number {
  const [, tick] = useReducer((count: number) => count + 1, 0)
  useEffect(() => {
    if (installAt === undefined) return
    if (installAt <= Date.now()) {
      tick()
      return
    }
    const timer = setInterval(() => {
      tick()
      if (Date.now() >= installAt) clearInterval(timer)
    }, 250)
    return () => clearInterval(timer)
  }, [installAt])
  return Date.now()
}

/** "Updating from Agigo in 10 s · Cancel", or, while more turns run than were confirmed, that it waits for them. */
export function remoteUpdateText(toast: Toast, now: number): string {
  if (toast.waiting) return `Updating from ${toast.from} when turns finish`
  const seconds = secondsUntilUpdate(toast.installAt, now)
  return seconds > 0 ? `Updating from ${toast.from} in ${seconds} s` : `Updating from ${toast.from}…`
}

export function RemoteUpdateToastView({ toast, now, onCancel }: { toast: Toast | null; now: number; onCancel: () => void }) {
  if (!toast) return null
  return (
    <ToastNotice
      message={remoteUpdateText(toast, now)}
      detail="Mousse stops here, with every turn and other Mousse homes sharing this install, and starts again on the new version."
      actions={[{ label: 'Cancel', dataAction: 'cancel', onClick: onCancel }]}
    />
  )
}

/** Another of the user's computers is updating this one: the countdown, in every window, with Cancel. */
export function RemoteUpdateToast() {
  const [toast, setToast] = useState<Toast | null>(null)
  const now = useUpdateCountdownClock(toast?.waiting ? undefined : toast?.installAt)
  useEffect(() => {
    const updates = window.mousse?.updates
    if (!updates?.onRemoteToast) return
    let live = true
    void updates.remoteToast().then((current) => live && setToast(current), () => undefined)
    const off = updates.onRemoteToast((next) => setToast(next))
    return () => {
      live = false
      off()
    }
  }, [])
  return (
    <RemoteUpdateToastView
      toast={toast}
      now={now}
      onCancel={() => {
        if (!toast) return
        setToast(null)
        void window.mousse?.updates?.cancelRemote(toast.job)
      }}
    />
  )
}
