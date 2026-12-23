import { useEffect, useMemo, useRef, useState } from 'react'
import { faceLookKey, normalizeBotLook, type BotLook, type KnownBotLook } from '../../../shared/bots/personal/look'
import type { GroupBotBindingRecord, GroupInfo } from '../../../shared/groups'
import type { GroupView } from '../../stores/groupsStore'

type Request = (method: string, input: unknown) => Promise<unknown>
const defaultRequest: Request = (method, input) =>
  window.mousse.platformRequest.request(method as never, input as never)

const WIRE_LOOK = /^v1(?:\|[a-z0-9_]{1,16}){5}$/
// Only permanent refusals (e.g. older server) are suppressed across mounts per profile;
// transient errors and stale revisions remain retryable on the next refresh.
const PERMANENT_REFUSALS = new Set([
  'unsupported',
  'invalid_request',
  'invalid_params',
  'access_denied',
  'forbidden',
  'not_found'
])
const refusedLooks = new Set<string>()
const codeOf = (error: unknown) => (error as { code?: string } | null)?.code
const opId = () => 'look-' + crypto.randomUUID().replaceAll('-', '')

/** Encodes a bot's look into the compact ASCII token shared in Group directories (<= 64 bytes). */
export function wireBotLook(look: BotLook): string {
  return faceLookKey(normalizeBotLook(look)).slice(0, -1)
}

/** Parses a shared Group bot look token back into a `KnownBotLook`, or undefined when missing or malformed. */
export function parseWireBotLook(raw: string | undefined): KnownBotLook | undefined {
  if (!raw || raw.length > 64 || !WIRE_LOOK.test(raw)) return undefined
  const [, colour, accessory, kind, eyes, eyeColour] = raw.split('|')
  return normalizeBotLook({ colour, accessory, kind, eyes, eyeColour })
}

/** Builds a `groupBotId -> BotLook` map: local bindings win over directory looks so your own bots stay live. */
export function buildGroupBotLooks(
  bots: GroupInfo['bots'],
  bindings: readonly GroupBotBindingRecord[],
  localBots: readonly { id: string; look?: BotLook }[]
): Map<string, BotLook> {
  const looks = new Map<string, BotLook>()
  for (const bot of bots) {
    const binding = bindings.find((b) => b.botId === bot.botId)
    const localLook = binding ? localBots.find((lb) => lb.id === binding.mousseBotId)?.look : undefined
    const look = localLook ?? parseWireBotLook(bot.look)
    if (look) looks.set(bot.botId, look)
  }
  return looks
}

/** Reads this profile's bot bindings for one Group when bot ops are enabled. */
export function useGroupBotBindings(
  groupId: string,
  revision: string,
  enabled: boolean,
  request: Request = defaultRequest
): GroupBotBindingRecord[] {
  const [state, setState] = useState<{ groupId: string; items: GroupBotBindingRecord[] }>({
    groupId,
    items: []
  })
  useEffect(() => {
    if (!enabled) {
      setState({ groupId, items: [] })
      return
    }
    let active = true
    setState((prev) => (prev.groupId === groupId ? prev : { groupId, items: [] }))
    void (request('groups.bots.bindings.list', {}) as Promise<{ bindings: GroupBotBindingRecord[] }>)
      .then((res) => {
        if (active) setState({ groupId, items: res.bindings.filter((b) => b.groupId === groupId) })
      })
      .catch(() => {
        if (active) setState({ groupId, items: [] })
      })
    return () => {
      active = false
    }
  }, [enabled, groupId, revision, request])
  return state.groupId === groupId ? state.items : []
}

/**
 * Publishes your bound local bots' looks to the Group sequentially when missing or outdated.
 * Deduplication is scoped per profile so another profile on the same machine syncs independently;
 * permanent refusals are remembered so an older server never loops, while transient errors and
 * stale revisions remain retryable.
 */
export function useSyncGroupBotLooks(
  profileId: string,
  view: GroupView,
  bindings: readonly GroupBotBindingRecord[],
  localBots: readonly { id: string; look?: BotLook }[],
  enabled: boolean,
  onSynced: () => void | Promise<void>,
  request: Request = defaultRequest
): void {
  const { group } = view
  const onSyncedRef = useRef(onSynced)
  const lastWrite = useRef(new Map<string, string>())
  onSyncedRef.current = onSynced
  const pending = useMemo(() => {
    if (!enabled || !profileId) return []
    const items: { botId: string; look: string; key: string }[] = []
    for (const bot of group.bots) {
      if (bot.ownerMemberId !== group.myMemberId || bot.inactive) continue
      const binding = bindings.find((b) => b.botId === bot.botId)
      const localLook = binding ? localBots.find((lb) => lb.id === binding.mousseBotId)?.look : undefined
      if (!localLook) continue
      const look = wireBotLook(localLook)
      if (bot.look === look) continue
      const key = `${profileId}|${group.groupId}|${bot.botId}`
      if (refusedLooks.has(`${key}|${look}`)) continue
      items.push({ botId: bot.botId, look, key })
    }
    return items
  }, [enabled, profileId, group.groupId, group.myMemberId, group.bots, bindings, localBots])

  useEffect(() => {
    if (!pending.length) return
    let active = true
    void (async () => {
      let revision = group.revision
      let syncedAny = false
      for (const next of pending) {
        if (!active) return
        // Suppress repeats while the same stale directory is on screen, never a later edit.
        const attempt = `${group.revision}|${next.look}`
        if (lastWrite.current.get(next.key) === attempt) continue
        try {
          const result = (await request('groups.bots.look', {
            groupId: group.groupId,
            opId: opId(),
            expectedRevision: revision,
            botId: next.botId,
            look: next.look
          })) as { revision?: string } | undefined
          lastWrite.current.set(next.key, attempt)
          syncedAny = true
          if (typeof result?.revision === 'string') revision = result.revision
        } catch (error) {
          if (PERMANENT_REFUSALS.has(codeOf(error) ?? '')) refusedLooks.add(`${next.key}|${next.look}`)
          if (codeOf(error) === 'stale_revision') break
        }
      }
      if (active && syncedAny) void onSyncedRef.current()
    })()
    return () => {
      active = false
    }
  }, [pending, group.groupId, group.revision, request])
}
