import { useEffect, useMemo, useRef, useState } from 'react'
import { faceLookKey, normalizeBotLook, type BotLook, type KnownBotLook } from '../../../shared/bots/personal/look'
import type { GroupBotBindingRecord, GroupInfo } from '../../../shared/groups'
import type { GroupView } from '../../stores/groupsStore'

type Request = (method: string, input: unknown) => Promise<unknown>
const defaultRequest: Request = (method, input) =>
  window.mousse.platformRequest.request(method as never, input as never)

const WIRE_LOOK = /^v1(?:\|[a-z0-9_]{1,16}){5}$/
const syncedAttempts = new Set<string>()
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
  const [bindings, setBindings] = useState<GroupBotBindingRecord[]>([])
  useEffect(() => {
    if (!enabled) {
      setBindings([])
      return
    }
    let active = true
    void (request('groups.bots.bindings.list', {}) as Promise<{ bindings: GroupBotBindingRecord[] }>)
      .then((res) => {
        if (active) setBindings(res.bindings.filter((b) => b.groupId === groupId))
      })
      .catch(() => {
        if (active) setBindings([])
      })
    return () => {
      active = false
    }
  }, [enabled, groupId, revision, request])
  return bindings
}

/**
 * Publishes your bound local bots' looks to the Group when missing or outdated.
 * Each `(groupId, botId, look)` is attempted at most once per window so an older server never loops.
 */
export function useSyncGroupBotLooks(
  view: GroupView,
  bindings: readonly GroupBotBindingRecord[],
  localBots: readonly { id: string; look?: BotLook }[],
  enabled: boolean,
  onSynced: () => void,
  request: Request = defaultRequest
): void {
  const { group } = view
  const syncing = useRef(false)
  const pending = useMemo(() => {
    if (!enabled) return []
    const items: { botId: string; look: string }[] = []
    for (const bot of group.bots) {
      if (bot.ownerMemberId !== group.myMemberId) continue
      const binding = bindings.find((b) => b.botId === bot.botId)
      const localLook = binding ? localBots.find((lb) => lb.id === binding.mousseBotId)?.look : undefined
      if (!localLook) continue
      const look = wireBotLook(localLook)
      if (bot.look === look) continue
      if (syncedAttempts.has(`${group.groupId}|${bot.botId}|${look}`)) continue
      items.push({ botId: bot.botId, look })
    }
    return items
  }, [enabled, group.groupId, group.myMemberId, group.bots, bindings, localBots])

  useEffect(() => {
    if (!pending.length || syncing.current) return
    const next = pending[0]!
    syncedAttempts.add(`${group.groupId}|${next.botId}|${next.look}`)
    syncing.current = true
    void request('groups.bots.look', {
      groupId: group.groupId,
      opId: opId(),
      expectedRevision: group.revision,
      botId: next.botId,
      look: next.look
    })
      .then(() => onSynced(), () => undefined)
      .finally(() => {
        syncing.current = false
      })
  }, [pending, group.groupId, group.revision, onSynced, request])
}
