import type { BotReachPort } from '../../protocol/botReachPort'
import { HIDDEN_BOT_NAME } from '../../../shared/bots/personal/hiddenBot'
import type { NodeDelegation, NodeId, Roster } from '../../../shared/net'
import type { NetIdentityService } from '../../net/identity/NetIdentityService'
import type { BotPrivacyStore } from '../../bots/definitions/BotSwitchStore'

/**
 * The owner's other devices on the account now: every node of the signed roster that is not revoked, but this one.
 * Undefined when the roster can't be read, which every caller takes as "not every device may see this".
 */
export function accountDevices(
  identity: Pick<NetIdentityService, 'self' | 'pinnedRootKey' | 'roster' | 'verifySigned'>
): NodeId[] | undefined {
  return accountDelegations(identity)?.map((node) => node.subject)
}

/** The last roster checked for each identity: the same signed words need no second check, and any others get one. */
const checkedRosters = new WeakMap<object, { of: string; devices: NodeDelegation[] }>()

function accountDelegations(
  identity: Pick<NetIdentityService, 'self' | 'pinnedRootKey' | 'roster' | 'verifySigned'>
): NodeDelegation[] | undefined {
  try {
    const self = identity.self()
    const root = self && identity.pinnedRootKey(self.user)
    const signed = self && identity.roster(self.user)
    if (!self || !root || !signed) return undefined
    const of = JSON.stringify([self.node, root, signed])
    const checked = checkedRosters.get(identity)
    if (checked?.of === of) return checked.devices
    const roster = identity.verifySigned<Roster>(signed, root)
    const current = new Map<NodeId, NodeDelegation>()
    for (const row of roster.nodes) {
      const node = identity.verifySigned<NodeDelegation>(row, root)
      const old = current.get(node.subject)
      if (!old || node.keyEpoch > old.keyEpoch || (node.keyEpoch === old.keyEpoch && node.issuedAt > old.issuedAt)) current.set(node.subject, node)
    }
    const devices = [...current.values()].filter(
      (node) => node.subject !== self.node && !roster.revoked.some((row) => row.subject === node.subject && row.throughKeyEpoch >= node.keyEpoch)
    )
    checkedRosters.set(identity, { of, devices })
    return devices
  } catch {
    return undefined
  }
}

/**
 * The one test of who sees which bot here from another device: `full`, whether the device has Full here, and
 * whether the bot is shared with it. `devices`: the account's other devices, when they can be read. Each of `changes` may fire
 * for more than this (a connection that came or went): `onChange` is called only when one of these did change.
 */
export function createBotReach(options: {
  privacy: Pick<BotPrivacyStore, 'allows' | 'none' | 'standing'>
  /** Every pairing with the device `node` is one of: a bot is shared with a device, not with one pairing. */
  pairings?(node: string): readonly string[]
  full(node: string): boolean
  devices(): readonly string[] | undefined
  changes: Array<(listener: () => void) => () => void>
}): BotReachPort & { close(): void } {
  const allows = (botId: string, node: string): boolean => options.privacy.allows(botId, node, options.pairings)
  const listeners = new Set<() => void>()
  /** All that decides who sees what, or undefined when it can't be read: then anything may have changed. */
  const standing = (): string | undefined => {
    try {
      const devices = options.devices()
      return devices && JSON.stringify([options.privacy.standing(), devices.filter(options.full)])
    } catch {
      return undefined
    }
  }
  let last: string | undefined
  const changed = (): void => {
    const now = standing()
    if (now !== undefined && now === last) return
    last = now
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // A listener that fails does not keep the others from repushing.
      }
    }
  }
  const offs = options.changes.map((subscribe) => subscribe(changed))
  const canReach = (botId: string, node: string): boolean => options.full(node) && allows(botId, node)
  return {
    canReach,
    stillReaches: (botId, node) => options.devices()?.includes(node) !== false && canReach(botId, node),
    hiddenFor: (reader) => {
      if (reader === undefined || !options.full(reader)) return () => true
      return options.privacy.none() ? undefined : (botId) => !allows(botId, reader)
    },
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    close: () => {
      for (const off of offs) off()
      listeners.clear()
    }
  }
}

type Json = unknown

/** Keys whose values never hold a thread's record, so a large transcript is not walked. */
const SKIPPED = new Set(['messages', 'content', 'text', 'images', 'scrollback'])

/**
 * A thread one of the owner's bots started names the bot (`Thread.startedByBot`, and its launcher, the bot's chat thread,
 * `createdByThreadId`). Where `hidden` says the reader may not see that bot, the thread says "a bot" instead, with no
 * bot id and no launcher, so the app shows "Started by a bot". A bot of another computer (`startedByBot.node`) is always
 * "a bot": this computer cannot tell which devices may see it (its own computer names it again, `MergedLists.withBot`).
 * Everything else is left as it is; a value with nothing to change is returned as it was.
 */
export function withHiddenBots<T>(value: T, hidden: ((botId: string) => boolean) | undefined, omitAnsweredAs = false): T {
  const walk = (item: Json, depth: number): Json => {
    if (depth > 32 || item === null || typeof item !== 'object') return item
    if (Array.isArray(item)) {
      let copy: Json[] | undefined
      item.forEach((entry, index) => {
        const next = walk(entry, depth + 1)
        if (next !== entry) (copy ??= [...item])[index] = next
      })
      return copy ?? item
    }
    const record = item as Record<string, Json>
    let copy: Record<string, Json> | undefined
    const started = record.startedByBot as { botId?: unknown; node?: unknown } | undefined
    if (started && typeof started === 'object' && typeof started.botId === 'string' && started.botId !== '' && (started.node !== undefined || hidden?.(started.botId))) {
      const { createdByThreadId: _launcher, ...rest } = record
      copy = { ...rest, startedByBot: { botId: '', name: HIDDEN_BOT_NAME } }
    }
    const answer = record.answeredAs as { botId?: unknown } | undefined
    if (answer && typeof answer.botId === 'string' && (omitAnsweredAs || hidden?.(answer.botId))) {
      copy ??= { ...record }
      delete copy.answeredAs
    }
    if (Object.hasOwn(record, 'answeredAsJournaled')) {
      copy ??= { ...record }
      delete copy.answeredAsJournaled
    }
    for (const [key, entry] of Object.entries(record)) {
      if (SKIPPED.has(key) || key === 'startedByBot' || key === 'answeredAs') continue
      const next = walk(entry, depth + 1)
      if (next !== entry) (copy ??= { ...record })[key] = next
    }
    return copy ?? item
  }
  return walk(value, 0) as T
}
