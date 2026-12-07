/**
 * A phone of the account is put on every bot here when the owner says it may use bots (`offerBotsToPhones`): when its
 * bot access in Settings → Devices goes from Off to Use or Full, and the first time this computer sees a phone that
 * joined through Mousse ID with bot access on. The claim: such a phone then finds every bot, at once, without
 * reconnecting; a bot the owner later turns off for it stays off through reconnects, roster changes and restarts; and
 * nothing is added on a guess (bots not open yet, lists not explicit yet, the offers file unreadable).
 *
 * Inputs, each a row below:
 * - how it is seen: first run on the profile (no offers file), a later join, a reconnect, a restart, leaving and rejoining
 * - its bot access: Off, Use, Full; transitions Off→Use, Off→Full, Use→Full, Full→Use, Use→Off, Off→Off
 * - its state: on no bot, already on a bot, blocked, a computer rather than a phone, a paired phone (asked directly)
 * - the bots: not open, Devices lists not explicit yet (snapshot pending), adding fails
 * - the offers file: missing, not JSON, unreadable
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { newId } from '../../../../src/shared/net'
import type { BotLevel } from '../../../../src/shared/net/local'
import { BotDeviceAccessStore } from '../../../../src/mms/bots/definitions/BotDeviceAccessStore'
import { PhoneBotOffers, PHONE_BOT_OFFERS_FILE } from '../../../../src/mms/bots/definitions/PhoneBotOffers'
import { offerBotsToPhones } from '../../../../src/mms/bridge/remote/phoneBotOffers'
import { accountPhones, createBotReach } from '../../../../src/mms/bridge/remote/botReach'
import { botDeviceAllowed } from '../../../../src/shared/bots/personal/deviceAccess'

const BOTS = ['bot-0123456789aa', 'bot-0123456789bb']
const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close()
})

type PolicyEvent = { node: string; before: { bots: BotLevel }; after: { bots: BotLevel } }

/** This computer's bots folder, with explicit (version 2) Devices lists unless `snapshotted` is false. */
function computer(options: { snapshotted?: boolean; phones?: string[]; paired?: string[]; computers?: string[] } = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'phone-bot-offers-'))
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }))
  if (options.snapshotted !== false) writeFileSync(join(folder, 'device-access.json'), JSON.stringify({ version: 2, bots: {} }))
  const access = new BotDeviceAccessStore(folder)
  const offers = new PhoneBotOffers(folder)
  const phones = [...(options.phones ?? [])]
  const paired = new Set(options.paired ?? [])
  const computers = [...(options.computers ?? [])]
  const levels = new Map<string, BotLevel>()
  const blocked = new Set<string>()
  const policy = new Set<(event: PolicyEvent) => void>()
  const roster = new Set<() => void>()
  let botsOpen = true
  let failing: false | 'before' | 'after' = false
  const added: string[] = []
  const level = (node: string): BotLevel => levels.get(node) ?? 'use'
  const reach = createBotReach({
    access: (botId) => access.get(botId).access,
    choices: () => access.choices(),
    level,
    devices: () => [...phones, ...paired, ...computers],
    changes: [(listener) => access.onChange(listener), (listener) => { roster.add(listener); return () => roster.delete(listener) }]
  })
  cleanup.push(() => reach.close())
  let offer: ReturnType<typeof offerBotsToPhones> | undefined
  const start = () => {
    offer = offerBotsToPhones({
      offers,
      phones: () => [...phones],
      present: () => [...phones, ...paired, ...computers],
      isPhone: (node) => paired.has(node) || phones.includes(node),
      level,
      blocked: (node) => blocked.has(node),
      onAnyBot: (node) => access.choices().bots.some((choice) => botDeviceAllowed(choice, node)),
      ready: () => botsOpen && !access.needsSnapshot(),
      // As `MmsProfileServices.setPhoneBotAccess` does.
      addToEveryBot: (node) => {
        if (!botsOpen || failing === 'before') throw new Error('Bots are unavailable on this computer.')
        added.push(node)
        access.setPhoneAccess(BOTS, node, true)
        if (failing === 'after') throw new Error('A bot could not hear its devices changed.')
      },
      onPolicy: (listener) => { policy.add(listener); return () => policy.delete(listener) },
      changes: [(listener) => access.onChange(listener), (listener) => { roster.add(listener); return () => roster.delete(listener) }]
    })
    cleanup.push(() => offer?.close())
  }
  const rosterChanged = () => { for (const listener of [...roster]) listener() }
  return {
    folder,
    access,
    offers,
    reach,
    added,
    start,
    restart: () => { offer?.close(); start() },
    join: (node: string) => { phones.push(node); rosterChanged() },
    leave: (node: string) => { phones.splice(phones.indexOf(node), 1); rosterChanged() },
    reconnect: rosterChanged,
    setLevel: (node: string, next: BotLevel) => {
      const before = level(node)
      levels.set(node, next)
      for (const listener of [...policy]) listener({ node, before: { bots: before }, after: { bots: next } })
      rosterChanged()
    },
    block: (node: string, on: boolean) => { if (on) blocked.add(node); else blocked.delete(node); rosterChanged() },
    closeBots: () => { botsOpen = false },
    openBots: () => { botsOpen = true; rosterChanged() },
    fail: (when: false | 'before' | 'after') => { failing = when },
    /** The bots `node` finds in its own lists, as `MmsListsSource` filters them. */
    finds: (node: string) => BOTS.filter((botId) => !reach.hiddenFor(node)?.(botId)),
    /** Turns one bot off for `node` in that bot's About → Devices. */
    turnOff: (botId: string, node: string) => {
      const current = access.get(botId).access
      const nodes = current.mode === 'chosen' ? current.nodes.filter((other) => other !== node) : []
      access.set(botId, nodes.length ? { mode: 'chosen', nodes } : { mode: 'this_computer' })
    }
  }
}

describe('a phone that joined through Mousse ID', () => {
  it('finds every bot the first time it is seen with bot access on, and its lists hear it at once', () => {
    const c = computer()
    c.start()
    const phone = newId('node')
    let heard = 0
    c.reach.onChange(() => { heard += 1 })
    expect(c.finds(phone)).toEqual([])
    c.join(phone)
    expect(c.finds(phone)).toEqual(BOTS)
    // The lists stream listens to the reach (`MmsListsSource`): it heard the Devices lists change.
    expect(heard).toBeGreaterThan(0)
  })

  it('keeps a bot the owner turned off for it off through reconnects, a later join of another phone and a restart', () => {
    const c = computer()
    c.start()
    const phone = newId('node')
    c.join(phone)
    c.turnOff(BOTS[0], phone)
    c.reconnect()
    c.join(newId('node'))
    c.restart()
    expect(c.finds(phone)).toEqual([BOTS[1]])
    // Use to Full is not Off to on: still off.
    c.setLevel(phone, 'full')
    expect(c.finds(phone)).toEqual([BOTS[1]])
  })

  it('is only remembered when seen with bot access Off, and finds every bot once it is turned to Use or Full', () => {
    for (const to of ['use', 'full'] as const) {
      const c = computer()
      const phone = newId('node')
      c.start()
      // Joined, then Off before this computer saw it with bot access on.
      c.setLevel(phone, 'off')
      c.join(phone)
      expect(c.added).toEqual([])
      c.setLevel(phone, 'off')
      expect(c.added).toEqual([])
      c.setLevel(phone, to)
      expect(c.finds(phone), to).toEqual(BOTS)
    }
  })

  it('finds every bot again when its bot access goes Off then on, after the owner turned some off', () => {
    const c = computer()
    c.start()
    const phone = newId('node')
    c.join(phone)
    c.turnOff(BOTS[0], phone)
    c.turnOff(BOTS[1], phone)
    c.setLevel(phone, 'off')
    expect(c.finds(phone)).toEqual([])
    c.setLevel(phone, 'use')
    expect(c.finds(phone)).toEqual(BOTS)
  })

  it('waits while blocked, and is offered the bots once unblocked', () => {
    const c = computer()
    c.start()
    const phone = newId('node')
    c.block(phone, true)
    c.join(phone)
    expect(c.added).toEqual([])
    c.block(phone, false)
    expect(c.finds(phone)).toEqual(BOTS)
  })

  it('counts as new when it leaves the account and is linked again', () => {
    const c = computer()
    c.start()
    const phone = newId('node')
    c.join(phone)
    c.turnOff(BOTS[0], phone)
    c.leave(phone)
    // Leaving takes it off every list (`dropDevices`, done by Bridge); here only the offers forget it.
    expect(c.offers.state()).toMatchObject({ kind: 'listed', nodes: new Set() })
    c.join(phone)
    expect(c.finds(phone)).toEqual(BOTS)
  })
})

describe('the first run on a profile (no offers file yet)', () => {
  it('only remembers the phones already on the account, whatever bots they are on, and Off to Use still gives them every bot', () => {
    // Taken off every bot by the owner, or never put on one: the two look the same, so neither is put on any.
    const lost = newId('node')
    const chosen = newId('node')
    const off = newId('node')
    const laptop = newId('node')
    const c = computer({ phones: [lost, chosen, off], computers: [laptop] })
    c.access.set(BOTS[0], { mode: 'chosen', nodes: [chosen] })
    c.setLevel(off, 'off')
    c.start()
    expect(c.added).toEqual([])
    expect(c.finds(lost)).toEqual([])
    expect(c.finds(chosen)).toEqual([BOTS[0]])
    expect(JSON.parse(readFileSync(join(c.folder, PHONE_BOT_OFFERS_FILE), 'utf8')).nodes.sort()).toEqual([lost, chosen, off].sort())
    c.restart()
    expect(c.added).toEqual([])
    c.setLevel(lost, 'off')
    c.setLevel(lost, 'use')
    expect(c.finds(lost)).toEqual(BOTS)
    expect(c.finds(laptop)).toEqual([])
  })

  it('writes the file with no phone, so a phone already on a bot that joins later still gets every bot', () => {
    const c = computer()
    c.start()
    expect(c.offers.state()).toMatchObject({ kind: 'listed' })
    const phone = newId('node')
    c.access.set(BOTS[0], { mode: 'chosen', nodes: [phone] })
    c.join(phone)
    expect(c.finds(phone)).toEqual(BOTS)
  })
})

describe('nothing is added on a guess', () => {
  it('waits for the bots to open, and tries again after adding failed', () => {
    const c = computer()
    // An earlier run wrote the offers file; this one starts before the bots open.
    c.start()
    c.closeBots()
    c.restart()
    const phone = newId('node')
    c.join(phone)
    expect(c.finds(phone)).toEqual([])
    // Off to Use while the bots are closed changes nothing either.
    c.setLevel(phone, 'off')
    c.setLevel(phone, 'use')
    expect(c.added).toEqual([])
    c.fail('before')
    c.openBots()
    expect(c.finds(phone)).toEqual([])
    c.fail(false)
    c.reconnect()
    expect(c.finds(phone)).toEqual(BOTS)
  })

  it('never puts a phone back on a bot the owner turned off when putting it on the bots wrote the lists and then failed', () => {
    const c = computer()
    c.start()
    const phone = newId('node')
    c.fail('after')
    c.join(phone)
    expect(c.finds(phone)).toEqual(BOTS)
    c.fail(false)
    c.turnOff(BOTS[0], phone)
    c.reconnect()
    c.restart()
    expect(c.finds(phone)).toEqual([BOTS[1]])
  })

  it('writes no Devices list before they are explicit (the one-time snapshot), and then only remembers the phones there', () => {
    const phone = newId('node')
    const c = computer({ snapshotted: false, phones: [phone] })
    c.start()
    expect(c.added).toEqual([])
    expect(c.access.needsSnapshot()).toBe(true)
    c.access.snapshot(BOTS, [])
    expect(c.added).toEqual([])
    expect(c.offers.state()).toMatchObject({ kind: 'listed', nodes: new Set([phone]) })
  })

  it('adds nothing while the offers file cannot be read, not even on Off to Use', () => {
    const phone = newId('node')
    const c = computer({ phones: [phone] })
    // A folder where the file should be: reading it fails with something other than "not there".
    mkdirSync(join(c.folder, PHONE_BOT_OFFERS_FILE))
    c.start()
    c.setLevel(phone, 'off')
    c.setLevel(phone, 'use')
    expect(c.added).toEqual([])
    expect(c.offers.state()).toEqual({ kind: 'unavailable' })
  })

  for (const [name, text] of [['not JSON', '{not json'], ['a version this build does not know', '{"version":2,"nodes":[]}']] as const)
    it(`treats an offers file that is ${name} as the first run: a phone taken off every bot stays off through a restart`, () => {
      const phone = newId('node')
      const c = computer()
      c.start()
      c.join(phone)
      c.turnOff(BOTS[0], phone)
      c.turnOff(BOTS[1], phone)
      writeFileSync(join(c.folder, PHONE_BOT_OFFERS_FILE), text)
      // A fresh store, as after a restart.
      const d = computer({ phones: [phone] })
      writeFileSync(join(d.folder, PHONE_BOT_OFFERS_FILE), text)
      d.start()
      expect(d.added).toEqual([])
      expect(d.finds(phone)).toEqual([])
    })
})

describe('which devices are phones (`accountPhones`)', () => {
  /** A roster this computer can read, with each delegation already verified. */
  const identity = (devices: Array<{ node: string; caps: string[] }>) => {
    const self = { node: newId('node'), user: 'usr_x' }
    const node = (subject: string, caps: string[]) => ({ subject, caps, keyEpoch: 1, issuedAt: 1 })
    const roster = { nodes: [node(self.node, ['settings']), ...devices.map((d) => node(d.node, d.caps))], revoked: [] }
    return { self: () => self, pinnedRootKey: () => 'root', roster: () => roster, verifySigned: (value: unknown) => value } as never
  }

  it('is only what the authority recorded as a phone: a device without "Works on threads" whose kind is not recorded here is not one', () => {
    const phone = newId('node')
    const laptop = newId('node')
    const unknown = newId('node')
    const kinds = new Map<string, 'phone' | 'computer'>([[phone, 'phone'], [laptop, 'computer']])
    const found = accountPhones(identity([{ node: phone, caps: ['read', 'chat'] }, { node: laptop, caps: ['read'] }, { node: unknown, caps: ['read', 'chat'] }]), (node) => kinds.get(node))
    expect(found).toEqual([phone])
  })
})

describe('a paired phone (asked the bot access question directly)', () => {
  it('is never offered the bots by joining, but is when its bot access goes Off to on', () => {
    const phone = newId('node')
    const c = computer({ paired: [phone] })
    c.start()
    c.reconnect()
    expect(c.added).toEqual([])
    c.setLevel(phone, 'off')
    c.setLevel(phone, 'full')
    expect(c.finds(phone)).toEqual(BOTS)
  })

  it('and a computer is never offered them', () => {
    const laptop = newId('node')
    const c = computer({ computers: [laptop] })
    c.start()
    c.setLevel(laptop, 'off')
    c.setLevel(laptop, 'use')
    expect(c.added).toEqual([])
  })
})
