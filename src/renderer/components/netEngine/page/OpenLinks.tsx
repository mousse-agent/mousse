import { useState } from 'react'
import type { NetEngineInvite, NetEngineStatus } from '../../../../shared/netEngine/local'
import { usePage } from './pageApi'
import { TextButton } from './parts'
import { WayIcon } from './marks'
import { inWayName } from '../../../../shared/netEngine/pairWays'
import { copiedInvite, useOnlyShown } from './useShownInvite'

const minutes = (expiresAt: number, now: number): string => {
  const left = Math.max(1, Math.ceil(((expiresAt < 1e12 ? expiresAt * 1000 : expiresAt) - now) / 60_000))
  return left < 60 ? `${left} min left` : `${Math.round(left / 60)} h left`
}

async function copy(invitation: string): Promise<void> {
  const share = await window.mousse.platformRequest.request<{ uri?: string; code?: string | null }>('netEngine.invite.code', { invitation })
  copiedInvite(invitation)
  await navigator.clipboard.writeText(share.uri ?? share.code ?? '')
}

/**
 * The links and codes this computer gave out that still work, each with Copy and Cancel. The ones Add a device made
 * only to show them are not among them: they end by themselves.
 */
export function OpenLinks({ status }: { status: NetEngineStatus }) {
  const page = usePage()
  const [shown, setShown] = useState(false)
  const [copied, setCopied] = useState<{ invitation: string; word: string }>()
  const onlyShown = useOnlyShown()
  const invites = (status.on ? (status.invites ?? []) : []).filter((invite) => !onlyShown.has(invite.invitation))
  if (!invites.length) return null
  if (!shown)
    return (
      <div data-settings-anchor="active-invites">
        <TextButton onClick={() => setShown(true)}>{invites.length === 1 ? '1 open link' : `${invites.length} open links`}</TextButton>
      </div>
    )
  const now = Date.now()
  const name = (invite: NetEngineInvite) => `${invite.kind === 'ip' ? 'Code' : 'Link'}${invite.way ? `, ${inWayName(invite.way).toLowerCase()}` : ''}`
  return (
    <section className="dp-links" aria-label="Open links" data-settings-anchor="active-invites">
      <div className="dp-panel-head">
        <b>Open links</b>
        <TextButton onClick={() => setShown(false)}>Hide</TextButton>
      </div>
      {invites.map((invite) => (
        <div key={invite.invitation} className="dp-line">
          <span>
            {invite.way && <WayIcon way={invite.way} ownRelay />} {name(invite)}
            <span className="dp-muted">
              {' '}
              works once{invite.expiresAt === undefined ? '' : `, ${minutes(invite.expiresAt, now)}`}
            </span>
          </span>
          <span className="dp-actions">
            <TextButton
              onClick={() =>
                void copy(invite.invitation).then(
                  () => setCopied({ invitation: invite.invitation, word: 'Copied' }),
                  () => setCopied({ invitation: invite.invitation, word: 'Couldn’t copy' })
                )
              }
            >
              {copied?.invitation === invite.invitation ? copied.word : 'Copy'}
            </TextButton>
            <TextButton disabled={page.busy} onClick={() => void page.act('netEngine.invite.cancel', { invitation: invite.invitation })}>
              Cancel {invite.kind === 'ip' ? 'code' : 'link'}
            </TextButton>
          </span>
        </div>
      ))}
    </section>
  )
}
