import type { BotReachPort } from '../../protocol/botReachPort'
import { botDeviceAllowed, HIDDEN_BOT_NAME, type StoredBotDeviceAccess } from '../../../shared/bots/personal/deviceAccess'
import type { NodeDelegation, NodeId, Roster } from '../../../shared/net'
import { isBotLevel, type BotLevel } from '../../../shared/net/local'
import type { PermissionMode } from '../../../shared/permissionMode'
import type { NetIdentityService } from '../../net/identity/NetIdentityService'
import type { BotDeviceAccessStore } from '../../bots/definitions/BotDeviceAccessStore'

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
 * `BotReachPort.turnLimit`: the most device `node` may run a bot turn of `botId` in here now, or null once it may not
 * reach that bot at all: blocked here, gone from the account (`present`, when it can be read), or left out by its bot
 * level or the bot's Devices (`canReach`).
 */
export function botTurnLimit(gate: {
  blocked(node: string): boolean
  present(): readonly string[] | undefined
  canReach(botId: string, node: string): boolean
  limit(node: string): PermissionMode
}): (botId: string, node: string) => PermissionMode | null {
  return (botId, node) => {
    if (gate.blocked(node)) return null
    const present = gate.present()
    if (present && !present.includes(node)) return null
    if (!gate.canReach(botId, node)) return null
    return gate.limit(node)
  }
}

/**
 * The one test of which device reaches which bot here. `access` is the bot's Devices choice (About), `level` the
 * device's bot level (Settings, Devices), `devices` the account's other devices that may read this computer's
 * streams (not blocked here). The devices are read at every question and never kept for the next one: a list that can no
 * longer be read lets no device in on what it said before, whether or not anything fired. `changes` only tells the listeners to ask again.
 */
export function createBotReach(options: {
  access(botId: string): StoredBotDeviceAccess
  choices(): { others: StoredBotDeviceAccess; bots: StoredBotDeviceAccess[] }
  level(node: string): BotLevel
  devices(): readonly string[] | undefined
  /**
   * The owner's devices that can be read now, blocked ones too; `complete` when that is all of them
   * (`PeerDirectory.membership`). Asked for a bot on every device.
   */
  owned(): { devices: readonly string[]; complete: boolean }
  changes: Array<(listener: () => void) => () => void>
}): Omit<BotReachPort, 'devices'> & {
  /**
   * Whether `node` can no longer reach `botId`, for what is dropped for good then (a queued message, a staged file).
   * Not the opposite of `canReach`: while it can't be told whether the device is still the owner's, it is refused a bot on
   * every device, and nothing of it is dropped.
   */
  lost(botId: string, node: string): boolean
  close(): void
} {
  const listeners = new Set<() => void>()
  type Owned = ReturnType<typeof options.owned>
  /** Whether `node` is one of the owner's devices; undefined when that can't be told now. */
  const member = (node: string, owned: () => Owned = options.owned): boolean | undefined => {
    const { devices, complete } = owned()
    return devices.includes(node) || (complete ? false : undefined)
  }
  const changed = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // A listener that fails does not keep the others from repushing.
      }
    }
  }
  const offs = options.changes.map((subscribe) => subscribe(changed))
  const level = (node: string): BotLevel => {
    try {
      const read = options.level(node)
      return isBotLevel(read) ? read : 'off'
    } catch {
      return 'off'
    }
  }
  const deviceOn = (node: string): boolean => level(node) !== 'off'
  const access = (botId: string): StoredBotDeviceAccess => {
    try {
      return options.access(botId)
    } catch {
      return { mode: 'this_computer' }
    }
  }
  const canReach = (botId: string, node: string, owned?: () => Owned): boolean => {
    if (!deviceOn(node)) return false
    const choice = access(botId)
    // No list names the device for a bot on every device, so it must be known here to be one of the owner's.
    return botDeviceAllowed(choice, node) && (choice.mode !== 'every_device' || member(node, owned) === true)
  }
  const lost = (botId: string, node: string): boolean => {
    if (canReach(botId, node)) return false
    const choice = access(botId)
    return !(deviceOn(node) && botDeviceAllowed(choice, node) && choice.mode === 'every_device' && member(node) === undefined)
  }
  const everyone = (botId: string): boolean => {
    const all = options.devices()
    const owned = options.owned()
    return all !== undefined && all.every((node) => canReach(botId, node, () => owned))
  }
  /** `hides` for one question about many bots (a list being made): each bot is looked at once. */
  const once = (hides: (botId: string) => boolean): ((botId: string) => boolean) => {
    const answers = new Map<string, boolean>()
    return (botId) => {
      let answer = answers.get(botId)
      if (answer === undefined) answers.set(botId, (answer = hides(botId)))
      return answer
    }
  }
  /** Whether no stored choice holds a bot from `node` (from every device, without one): then nothing needs looking at. */
  const noneHeld = (node?: string): boolean => {
    let choices: { others: StoredBotDeviceAccess; bots: StoredBotDeviceAccess[] }
    try {
      choices = options.choices()
    } catch {
      return false
    }
    const allows = (choice: StoredBotDeviceAccess): boolean => {
      if (node !== undefined) return botDeviceAllowed(choice, node)
      return choice.mode === 'all' || (choice.mode === 'every_device' && !choice.except?.length)
    }
    return allows(choices.others) && choices.bots.every(allows)
  }
  return {
    canReach: (botId, node) => canReach(botId, node),
    lost,
    level,
    everyone,
    hiddenFor: (reader) => {
      if (reader !== undefined) {
        if (!deviceOn(reader)) return () => true
        return noneHeld(reader) && member(reader) ? undefined : once((botId) => !canReach(botId, reader))
      }
      const all = options.devices()
      if (all === undefined) return () => true
      return noneHeld() && all.every(deviceOn) ? undefined : once((botId) => !everyone(botId))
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

/**
 * `remoteBotMethods`' `madeBy`: a bot a device just made, which that device can't reach, gains that device, so it is not
 * locked out of what it made (a bot made without a choice where what is stored can't be read stands at this computer
 * alone). A bot with a choice of its own saved, the one the device asked for at creation or one set since, is never
 * widened: it stays as it was chosen.
 */
export function keepMakerInReach(
  store: Pick<BotDeviceAccessStore, 'saved' | 'set'>,
  reach: Pick<BotReachPort, 'canReach' | 'level'>,
  changed?: (botId: string) => void
): (botId: string, node: string) => void {
  return (botId, node) => {
    if (store.saved(botId) || reach.canReach(botId, node) || reach.level(node) === 'off') return
    store.set(botId, { mode: 'chosen', nodes: [node] })
    changed?.(botId)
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
