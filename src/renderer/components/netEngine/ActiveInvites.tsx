import { useEffect, useRef, useState } from 'react'
import type { AccessPresetFields } from '../../../shared/net/accessPresets'
import type { NetEngineApproval, NetEngineInvite, NetEngineStatus } from '../../../shared/netEngine/local'
import type { PlatformRequestMethod } from '../../../shared/platform'
import { Link2 } from '../../lib/icons'
import { openSettingsSection } from '../../lib/settingsNavigation'
import { CopyButton, RemoveButton } from '../settings/IconButtons'
import { SettingsGroup, SettingsRow } from '../settings/SettingsRow'
import { errorText } from '../devices/useDaemonCall'
import { AllowPrompt } from './AllowPrompt'
import { clock, toMs, useNow } from './pairingParts'
import { hasFeatures, WAY_LABEL } from './ways'
import { useEngineStatus } from './useEngineStatus'

/** Where Active invites lands, from a notification or settings search. */
export const ACTIVE_INVITES_ANCHOR = 'active-invites'

/**
 * Invitations a Let a device in dialog shows right now: their requests are answered there, so they raise no
 * notification. Each dialog panel adds its own while it shows it.
 */
const shownInDialog = new Map<string, number>()
export function useShownInDialog(invitation: string | undefined): void {
  useEffect(() => {
    if (!invitation) return
    shownInDialog.set(invitation, (shownInDialog.get(invitation) ?? 0) + 1)
    return () => {
      const left = (shownInDialog.get(invitation) ?? 1) - 1
      if (left > 0) shownInDialog.set(invitation, left)
      else shownInDialog.delete(invitation)
    }
  }, [invitation])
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
        const asking = status.approvals.filter((item) => item.invitation === invite.invitation)
        const pending = asking.find((item) => item.decision !== 'allowed')
        const allowed = asking.find((item) => item.decision === 'allowed')
        const left =
          invite.expiresAt === undefined
            ? undefined
            : `Expires in ${clock(toMs(invite.expiresAt) - now)}`
        const line = [
          pending ? `${pending.name || 'A device'} is asking to join` : allowed ? `Waiting for ${allowed.name || 'the device'}` : left,
          invite.kind === 'ip' && invite.attemptsLeft !== undefined && !pending ? tries(invite.attemptsLeft) : undefined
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
            {pending && (
              <AllowPrompt
                key={pending.request}
                approval={pending}
                busy={busy}
                showDevice={hasFeatures(status, 'pair-with-ip')}
                onAnswer={(yes, access) => answer(pending, yes, access)}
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
 * A device asks in on an open invitation no dialog shows (its dialog was closed): a notification, once per request,
 * that opens Settings → Devices at Active invites, where its Allow prompt waits.
 */
export function InviteAskNotifier() {
  const { status } = useEngineStatus()
  const told = useRef(new Set<string>())
  const open = new Set((status?.invites ?? []).map((item) => item.invitation))
  const asks = (status?.on ? status.approvals : []).filter(
    (item) => open.has(item.invitation) && item.decision !== 'allowed' && !shownInDialog.has(item.invitation)
  )
  const key = asks.map((item) => item.request).join(',')
  useEffect(() => {
    for (const ask of asks) {
      if (told.current.has(ask.request)) continue
      told.current.add(ask.request)
      notifyAsk(ask)
    }
    // Each request once, by its id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return null
}

function notifyAsk(ask: NetEngineApproval): void {
  if (typeof Notification !== 'function') return
  try {
    const notification = new Notification(`${ask.name || 'A device'} wants to join`, {
      body: 'Allow it in Settings → Devices.'
    })
    notification.onclick = () => {
      void window.mousse.window.focusMain().catch(() => undefined)
      openSettingsSection('connections', ACTIVE_INVITES_ANCHOR)
    }
  } catch {
    // A notification is a convenience: Active invites still shows the request.
  }
}
