import { useEffect, useState } from 'react'
import type { NetEngineDirectInvite, NetEngineStatus, NetEngineWay } from '../../../../shared/netEngine/local'
import { errorText } from '../../devices/useDaemonCall'
import { useShownInvitation } from '../inviteAsks'
import { toMs, useNow, type TakeInvite } from '../pairingParts'

/** What the Add page shows for a new device: a link (and its QR code), or an address and a code to type. */
export type ShownInvite =
  | { is: 'making' }
  | { is: 'failed'; error: string }
  /** Used, cancelled or run out: a new one is made only when asked for. */
  | { is: 'ended' }
  | { is: 'link'; invitation: string; uri: string }
  | { is: 'code'; invitation: string; address: string; hostName?: string; code: string }

type Made = { invitation: string; expiresAt?: number } & ({ uri: string } | { address: string; hostName?: string; code: string })

const request = <T,>(method: 'netEngine.invite' | 'netEngine.invite.code', params: Record<string, unknown>) =>
  window.mousse.platformRequest.request<T>(method, params)

/** What this window made just to show it, that nobody copied yet. */
const onlyShown = new Set<string>()
/** Its link or code was copied: it may be on its way to someone, so it stays open until it runs out. */
export const copiedInvite = (invitation: string): void => void onlyShown.delete(invitation)
/** A device was added: the open links and codes nobody copied or asks on have done their work. */
export function endOnlyShown(status: Pick<NetEngineStatus, 'invites'>, asking: ReadonlySet<string | undefined>): void {
  for (const { invitation } of status.invites ?? [])
    if (onlyShown.has(invitation) && !asking.has(invitation))
      void window.mousse.platformRequest.request('netEngine.invite.cancel', { invitation }).then(
        () => onlyShown.delete(invitation),
        () => undefined
      )
}

const open = (expiresAt: number | undefined) => expiresAt === undefined || toMs(expiresAt) > Date.now()

/** The invitation of this kind and way that is still open here, else a new one: opening the page twice makes one. */
async function make(status: NetEngineStatus, kind: 'link' | 'code', way: NetEngineWay, fresh: boolean): Promise<Made> {
  if (kind === 'link') {
    const held = fresh ? undefined : status.invites?.find((item) => item.kind === 'link' && item.way === way && open(item.expiresAt))
    const share =
      held && (await request<{ uri?: string }>('netEngine.invite.code', { invitation: held.invitation }).catch(() => undefined))
    if (held && share?.uri) return { invitation: held.invitation, expiresAt: held.expiresAt, uri: share.uri }
    return shown(await request<Made>('netEngine.invite', { way }))
  }
  const held = fresh ? undefined : status.directs?.find((item) => item.way === way && !item.ended && !item.enrolled && open(item.expiresAt))
  const share =
    held &&
    (await request<{ code: string | null }>('netEngine.invite.code', { invitation: held.invitation }).catch(() => undefined))
  if (held && share?.code) return { ...held, code: share.code }
  return shown(await request<NetEngineDirectInvite & { code: string }>('netEngine.invite', { kind: 'direct', way }))
}

function shown<T extends { invitation: string }>(made: T): T {
  onlyShown.add(made.invitation)
  return made
}

/** The invitation the Add page shows for `kind` and `way`, and `again` to make a new one once it ended. */
export function useShownInvite({
  status,
  ready,
  kind,
  way,
  take
}: {
  status: NetEngineStatus
  ready: boolean
  kind: 'link' | 'code'
  way: NetEngineWay | undefined
  take: TakeInvite
}): { invite: ShownInvite; again: () => void } {
  const key = way && `${kind}:${way}`
  const [round, setRound] = useState(0)
  const [made, setMade] = useState<{ key: string; value?: Made; error?: string }>()
  useEffect(() => {
    if (!ready || !way || !key) return
    let live = true
    // Read once when a link is needed, not each time the open ones change.
    void take(key, () => make(status, kind, way, round > 0), round > 0).then(
      (value) => live && setMade({ key, value }),
      (cause) => live && setMade({ key, error: errorText(cause) })
    )
    return () => {
      live = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, key, round, take])

  const held = made?.key === key ? made : undefined
  const value = held?.value
  // A device that asks on it is answered on this page: no notification for it.
  useShownInvitation(value?.invitation)
  const expiresAt = value?.expiresAt === undefined ? undefined : toMs(value.expiresAt)
  const now = useNow(expiresAt)
  const listed = !!value && !!status.invites?.some((item) => item.invitation === value.invitation)
  const [seen, setSeen] = useState<string>()
  useEffect(() => {
    if (listed && value) setSeen(value.invitation)
  }, [listed, value])
  const again = () => {
    setMade(undefined)
    setRound((value) => value + 1)
  }
  if (held?.error) return { invite: { is: 'failed', error: held.error }, again }
  if (!value) return { invite: { is: 'making' }, again }
  // Gone once it was listed and no longer is; one just made isn't taken for gone before the list has it.
  if ((expiresAt !== undefined && now >= expiresAt) || (seen === value.invitation && !listed)) return { invite: { is: 'ended' }, again }
  return {
    invite:
      'uri' in value
        ? { is: 'link', invitation: value.invitation, uri: value.uri }
        : { is: 'code', invitation: value.invitation, address: value.address, code: value.code, ...(value.hostName ? { hostName: value.hostName } : {}) },
    again
  }
}
