import { isInviteApproval } from '../../../shared/netEngine/local'
import { useEffect, useRef, useState } from 'react'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import type { NetEngineInviteApproval as NetEngineApproval, NetEngineInvite, NetEngineStatus } from '../../../shared/netEngine/local'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { Link2 } from '../../lib/icons'
import { openSettingsSection } from '../../lib/settingsNavigation'
import { CopyButton, RemoveButton } from '../settings/IconButtons'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { errorText } from '../devices/useDaemonCall'
import { useAppStore } from '../../stores/appStore'
import { bindProfile } from './PairLinkHost'
import { RequestAllow } from './RequestAllow'
import { clock, toMs, useNow } from './pairingParts'
import { hasFeatures, WAY_LABEL } from './ways'

/** Where Active invites lands, from a notification or settings search. */
export const ACTIVE_INVITES_ANCHOR = 'active-invites'

/**
 * An invitation a Let a device in dialog shows right now: its requests are answered there, so main raises no
 * notification for them, in any window. Main hears when it stops showing, and notifies then for a request still
 * waiting.
 */
export function useShownInDialog(invitation: string | undefined): void {
  const profileId = useAppStore((state) => state.profileId)
  useEffect(() => {
    const bridge = window.mousse?.netEngine
    if (!invitation || !profileId || !bridge?.inviteShown) return
    bridge.inviteShown(profileId, invitation, true)
    return () => bridge.inviteShown(profileId, invitation, false)
  }, [invitation, profileId])
}

/** The request a clicked notification named, for its row to answer first; taken once by Active invites. */
let pendingAsk: { invitation: string; request: string } | undefined
const pendingListeners = new Set<() => void>()
function offerAsk(ask: { invitation: string; request: string }): void {
  pendingAsk = ask
  pendingListeners.forEach((listener) => listener())
}

const tries = (left: number): string => (left === 1 ? '1 try left' : `${left} tries left`)

/** "Link · Same network", "Pair with IP · Tailscale". */
const inviteTitle = (invite: NetEngineInvite): string =>
  `${invite.kind === 'ip' ? 'Pair with IP' : 'Link'}${invite.way ? ` · ${WAY_LABEL[invite.way]}` : ''}`

/** What Copy gives: the link's text, or the code; nothing once it ended. */
async function shareOf(invitation: string): Promise<string> {
  const answer = await window.mousse.platformRequest.request<{ uri?: string; code?: string | null }>(
    'netEngine.invite.code',
    { invitation }
  )
  return answer?.uri ?? answer?.code ?? ''
}

/**
 * Settings → Devices → Active invites: each invitation this computer made that is still open, with its kind and way,
 * the time left, Copy and Revoke. It leaves the list when it is used, expires or is revoked. A device asking in on one
 * whose dialog is closed shows its Allow prompt under its row. Nothing shows when none is open.
 */
export function ActiveInvites({ status, onChanged }: { status: NetEngineStatus; onChanged: () => void }) {
  const invites = status.invites ?? []
  const soonest = invites
    .map((item) => item.expiresAt)
    .filter((at): at is number => at !== undefined)
    .sort((a, b) => a - b)[0]
  const now = useNow(soonest === undefined ? undefined : toMs(soonest))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // By invitation, the request its Allow answers (the first, unless picked or named by a notification); by request,
  // the level picked for it.
  const [picked, setPicked] = useState<Record<string, string>>({})
  const [levels, setLevels] = useState<Record<string, AccessPresetFields>>({})
  useEffect(() => {
    const take = () => {
      const ask = pendingAsk
      if (!ask) return
      pendingAsk = undefined
      setPicked((all) => ({ ...all, [ask.invitation]: ask.request }))
    }
    take()
    pendingListeners.add(take)
    return () => {
      pendingListeners.delete(take)
    }
  }, [])
  if (!status.on || invites.length === 0) return null

  const call = async (method: PlatformRequestMethod, params: Record<string, unknown>) => {
    setBusy(true)
    setError('')
    try {
      await window.mousse.platformRequest.request(method, params)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
      onChanged()
    }
  }
  const answer = (approval: NetEngineApproval, yes: boolean, access?: AccessPresetFields) =>
    void call('netEngine.approve', { request: approval.request, yes, ...(yes && access ? { access } : {}) })

  return (
    <SettingsGroup title="Active invites" icon={Link2} anchor={ACTIVE_INVITES_ANCHOR} className="devices-group">
      {invites.map((invite) => {
        const asking = status.approvals.filter(isInviteApproval).filter((item) => item.invitation === invite.invitation)
        const pending = asking.filter((item) => item.decision !== 'allowed')
        const allowed = asking.find((item) => item.decision === 'allowed')
        const left =
          invite.expiresAt === undefined
            ? undefined
            : `Expires in ${clock(toMs(invite.expiresAt) - now)}`
        const askingLine =
          pending.length > 1
            ? `${pending.length} devices are asking to join`
            : pending[0]
              ? `${pending[0].name || 'A device'} is asking to join`
              : undefined
        const line = [
          askingLine ?? (allowed ? `Waiting for ${allowed.name || 'the device'}` : left),
          invite.kind === 'ip' && invite.attemptsLeft !== undefined && !pending.length ? tries(invite.attemptsLeft) : undefined
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <SettingsRow
            key={invite.invitation}
            title={inviteTitle(invite)}
            description={
              <span role="timer" title={invite.kind === 'ip' ? 'Works for one device.' : 'Used once. Whoever opens it asks you to Allow.'}>
                {line}
              </span>
            }
            control={
              <span className="engine-group-actions">
                <CopyButton
                  text={() => shareOf(invite.invitation)}
                  label={invite.kind === 'ip' ? 'Copy code' : 'Copy link'}
                  tone="neutral"
                />
                <RemoveButton
                  label="Revoke"
                  disabled={busy}
                  onRemove={() => void call('netEngine.invite.cancel', { invitation: invite.invitation })}
                />
              </span>
            }
          >
            {pending.length > 0 && (
              <RequestAllow
                pending={pending}
                picked={picked[invite.invitation]}
                onPick={(request) => setPicked((all) => ({ ...all, [invite.invitation]: request }))}
                levels={levels}
                onLevel={(request, fields) => setLevels((all) => ({ ...all, [request]: fields }))}
                busy={busy}
                showDevice={hasFeatures(status, 'pair-with-ip')}
                onAnswer={answer}
              />
            )}
          </SettingsRow>
        )
      })}
      {error && (
        <p role="alert" className="chat-error">
          {error}
        </p>
      )}
    </SettingsGroup>
  )
}

/**
 * A notification about a device asking in was clicked (main shows them, once per request across windows): this
 * window switches to its profile, then opens Settings → Devices at Active invites with that request picked.
 */
export function InviteAskOpener() {
  useEffect(() => {
    const bridge = window.mousse?.netEngine
    if (!bridge?.onOpenInviteAsk) return
    return bridge.onOpenInviteAsk((target) => {
      void bindProfile(target.profileId).then((bound) => {
        if (!bound) return
        offerAsk({ invitation: target.invitation, request: target.request })
        openSettingsSection('connections', ACTIVE_INVITES_ANCHOR)
      })
    })
  }, [])
  return null
}
