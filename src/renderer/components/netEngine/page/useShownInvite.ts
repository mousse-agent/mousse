import { useEffect, useState, useSyncExternalStore, type RefObject } from 'react'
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

/**
 * The links and codes the Add page made by itself, just to show them. They end when the page goes: nobody asked for
 * them. One that was copied, or that a device asks on, is this person's own from then on: it stays open, and
 * `OpenLinks` lists it.
 */
let onlyShown: ReadonlySet<string> = new Set()
const watching = new Set<() => void>()
/** How many Add pages are open in this window: a link that is only made once the last one went ends at once. */
let pages = 0

function setOnlyShown(next: ReadonlySet<string>): void {
  onlyShown = next
  for (const told of watching) told()
}

/** Its link or code was copied: it may be on its way to someone. */
export const copiedInvite = (invitation: string): void => setOnlyShown(new Set([...onlyShown].filter((item) => item !== invitation)))

/** Ended here: the list may still name them for a moment, and the page never shows them again. */
const ended = new Set<string>()

const end = (invitation: string) => {
  ended.add(invitation)
  void window.mousse.platformRequest.request('netEngine.invite.cancel', { invitation }).catch(() => undefined)
}

/** What this window's Add page only shows. */
export const useOnlyShown = (): ReadonlySet<string> =>
  useSyncExternalStore(
    (told) => {
      watching.add(told)
      return () => void watching.delete(told)
    },
    () => onlyShown
  )

/**
 * While it is mounted the Add page is open. `asked`: the invitations devices ask on, kept by what stays when the page
 * goes: the first device to ask closes the page before the page itself hears of it.
 */
export function useAddPageOpen(asked: RefObject<ReadonlySet<string | undefined>>): void {
  useEffect(() => {
    pages += 1
    return () => {
      pages -= 1
      if (pages) return
      for (const invitation of onlyShown) if (!asked.current.has(invitation)) end(invitation)
      setOnlyShown(new Set())
    }
  }, [asked])
}

const open = (expiresAt: number | undefined) => expiresAt === undefined || toMs(expiresAt) > Date.now()

/** The invitation of this kind and way that is still open here, else a new one: opening the page twice makes one. */
async function make(status: NetEngineStatus, kind: 'link' | 'code', way: NetEngineWay, fresh: boolean): Promise<Made> {
  if (kind === 'link') {
    const held = fresh ? undefined : status.invites?.find((item) => item.kind === 'link' && item.way === way && open(item.expiresAt) && !ended.has(item.invitation))
    const share =
      held && (await request<{ uri?: string }>('netEngine.invite.code', { invitation: held.invitation }).catch(() => undefined))
    if (held && share?.uri) return { invitation: held.invitation, expiresAt: held.expiresAt, uri: share.uri }
    return shown(await request<Made>('netEngine.invite', { way }))
  }
  const held = fresh ? undefined : status.directs?.find((item) => item.way === way && !item.ended && !item.enrolled && open(item.expiresAt) && !ended.has(item.invitation))
  const share =
    held &&
    (await request<{ code: string | null }>('netEngine.invite.code', { invitation: held.invitation }).catch(() => undefined))
  if (held && share?.code) return { ...held, code: share.code }
  return shown(await request<NetEngineDirectInvite & { code: string }>('netEngine.invite', { kind: 'direct', way }))
}

function shown<T extends { invitation: string }>(made: T): T {
  if (pages) setOnlyShown(new Set([...onlyShown, made.invitation]))
  else end(made.invitation)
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
