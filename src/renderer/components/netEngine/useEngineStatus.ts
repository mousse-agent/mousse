import { useCallback, useEffect, useRef, useState } from 'react'
import { shownPlusAccount, type NetEngineStatus } from '../../../shared/netEngine/local'
import { useAppStore } from '../../stores/appStore'

/** Reads `netEngine.status` for this window's profile, again whenever the daemon says it changed. */
export function useEngineStatus(): {
  status: NetEngineStatus | undefined
  read: () => void
} {
  const profileId = useAppStore((state) => state.profileId)
  const requested = useRef(0)
  const applied = useRef(0)
  const [status, setStatus] = useState<NetEngineStatus>()
  const read = useCallback(() => {
    const profile = useAppStore.getState().profileId
    // A window without the daemon's requests (a test page, a window still starting) shows nothing.
    const platform = window.mousse?.platformRequest
    if (!platform) return
    const revision = ++requested.current
    void platform
      .request<NetEngineStatus>('netEngine.status', {})
      .then((value) => {
        if (useAppStore.getState().profileId !== profile || revision <= applied.current) return
        applied.current = revision
        setStatus(value)
        const account = shownPlusAccount(value)
        if (account !== undefined && useAppStore.getState().profileReady) useAppStore.setState({ knownAccount: { profileId: profile, account } })
      })
      .catch(() => undefined)
  }, [])
  useEffect(() => {
    setStatus(undefined)
    const off = window.mousse?.netEngine?.onChanged?.((change) => {
      if (!change.profileId || change.profileId === useAppStore.getState().profileId) read()
    })
    read()
    return () => {
      applied.current = requested.current
      off?.()
    }
  }, [profileId, read])
  return { status, read }
}
