import { useEffect } from 'react'
import { openDevice } from '../../lib/settingsNavigation'
import { useAppStore } from '../../stores/appStore'
import { bindProfile } from './PairLinkHost'

/**
 * An invitation the Devices page shows right now: a device that asks on it is answered there, so main raises no
 * notification for it, in any window. Main hears when it stops showing, and notifies then for one still waiting.
 */
export function useShownInvitation(invitation: string | undefined): void {
  const profileId = useAppStore((state) => state.profileId)
  useEffect(() => {
    const bridge = window.mousse?.netEngine
    if (!invitation || !profileId || !bridge?.inviteShown) return
    bridge.inviteShown(profileId, invitation, true)
    return () => bridge.inviteShown(profileId, invitation, false)
  }, [invitation, profileId])
}

/** How the Devices page names a device that asks to be let in and has no pairing yet. */
export const askNode = (request: string): string => `ask-${request}`

/**
 * A notification about a device asking to be let in was clicked (main shows them, once per request across windows):
 * this window switches to its profile, then opens Settings → Devices at that device.
 */
export function InviteAskOpener() {
  useEffect(() => {
    const bridge = window.mousse?.netEngine
    if (!bridge?.onOpenInviteAsk) return
    return bridge.onOpenInviteAsk((target) => {
      void bindProfile(target.profileId).then((bound) => bound && openDevice(askNode(target.request)))
    })
  }, [])
  return null
}
