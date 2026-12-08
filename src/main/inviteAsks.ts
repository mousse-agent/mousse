/**
 * Devices asking in on an open invitation (Settings → Devices → Active invites). Main decides, for every window at
 * once, which asks get a notification: each request once per profile, and none while a Let a device in dialog in any
 * window shows its invitation (the request is answered there). When the last dialog showing one closes with its
 * request still waiting, it is notified then. A click opens that profile's Active invites at that request.
 */

/** One device asking, as the daemon lists it: names and ids only, never a link or a code. */
export interface InviteAsk {
  invitation: string
  request: string
  name: string
}

/** The IPC a window sends while its dialog shows an invitation, and the event that opens a request's row. */
export const INVITE_ASK_IPC = {
  shown: 'netEngine:inviteShown',
  open: 'netEngine:openInviteAsk'
} as const

/** What a click opens: the profile, the invitation and the request, so the row answers the device named. */
export interface InviteAskTarget {
  profileId: string
  invitation: string
  request: string
}

export interface InviteAskNotices {
  /** The asks the daemon listed for `profileId` now (each window's stream says the same: told once). */
  note(profileId: string, asks: readonly InviteAsk[]): void
  /** A window's dialog shows (or stopped showing) `invitation` of `profileId`. */
  shown(window: number, profileId: string, invitation: string, on: boolean): void
  /** A window closed: what its dialogs showed is shown no more. */
  windowGone(window: number): void
}

/** Reads the `asks` of a `ui.notify` `net-engine` event; anything else is none. */
export function asksOf(data: unknown): InviteAsk[] | undefined {
  const asks = (data as { asks?: unknown } | null)?.asks
  if (!Array.isArray(asks)) return undefined
  return asks.filter(
    (item): item is InviteAsk =>
      !!item &&
      typeof (item as InviteAsk).invitation === 'string' &&
      typeof (item as InviteAsk).request === 'string' &&
      typeof (item as InviteAsk).name === 'string'
  )
}

export function createInviteAskNotices(notify: (target: InviteAskTarget, name: string) => void): InviteAskNotices {
  const asks = new Map<string, readonly InviteAsk[]>()
  const told = new Map<string, Set<string>>()
  /** By window: `<profile>\n<invitation>` its dialogs show, with how many show each. */
  const shown = new Map<number, Map<string, number>>()
  const key = (profileId: string, invitation: string) => `${profileId}\n${invitation}`
  const isShown = (profileId: string, invitation: string): boolean =>
    [...shown.values()].some((keys) => (keys.get(key(profileId, invitation)) ?? 0) > 0)

  const run = (profileId: string): void => {
    const listed = asks.get(profileId) ?? []
    const before = told.get(profileId) ?? new Set<string>()
    // A request no longer listed was answered or ended: forgotten, so its id is never held on to.
    const kept = new Set([...before].filter((request) => listed.some((ask) => ask.request === request)))
    told.set(profileId, kept)
    for (const ask of listed) {
      if (kept.has(ask.request) || isShown(profileId, ask.invitation)) continue
      kept.add(ask.request)
      notify({ profileId, invitation: ask.invitation, request: ask.request }, ask.name)
    }
  }

  return {
    note(profileId, list) {
      asks.set(profileId, [...list])
      run(profileId)
    },
    shown(window, profileId, invitation, on) {
      const keys = shown.get(window) ?? new Map<string, number>()
      shown.set(window, keys)
      const name = key(profileId, invitation)
      const count = (keys.get(name) ?? 0) + (on ? 1 : -1)
      if (count > 0) keys.set(name, count)
      else keys.delete(name)
      if (!on) run(profileId)
    },
    windowGone(window) {
      const keys = shown.get(window)
      shown.delete(window)
      for (const name of keys?.keys() ?? []) run(name.slice(0, name.indexOf('\n')))
    }
  }
}
