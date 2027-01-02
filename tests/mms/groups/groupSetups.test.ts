import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GroupCreators } from '../../../src/mms/groups/creator/GroupCreators'
import { createChannelAccessSection } from '../../../src/mms/groups/access/accessSection'
import { createCheckinsSection } from '../../../src/mms/groups/checkins/section'
import { GroupSetups, type GroupSetupsDeps } from '../../../src/mms/groups/setup/GroupSetups'
import { SetupStore } from '../../../src/mms/groups/setup/SetupStore'
import { registerSetups } from '../../../src/mms/groups/setup/registerSetups'
import { LargeReplies } from '../../../src/mms/groups/largeReplies'
import type { GroupSetupSection, SetupOffers } from '../../../src/mms/groups/setup/section'
import { createSettingsSection } from '../../../src/mms/groups/setup/settingsSection'
import { SECTIONS_OFF, setupSections } from '../../../src/mms/groups/setup/sections'
import { DomainHandlerRegistry, DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { SETUP_CHANGED } from '../../../src/shared/groupSetup'
import { GROUP_CONSENT_METHODS, needsSystemConsent } from '../../../src/shared/groupPermissions'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { AnsweringClients } from './answeringClient'
import { osVault } from './sealedFolder'

/**
 * A setup makes exactly what its owner agreed to, once. Inputs: a lost answer at every write, a restart, a Group that
 * changes meanwhile, a refusal, another sign-in, a no while it runs, and a plan that is not what the card showed. The
 * Group is a class in this file: no real Group, bot or message exists.
 */
const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, GENERAL, ME] = [1, 2, 10].map(hex) as [string, string, string]
const no = (code: string) => new DomainRpcError(code, code)

class FakeWorld {
  account: string | undefined = 'acc'
  exists = false
  revision = 5
  me = ME
  name = 'Acme'
  role = 'owner'
  channels = [{ channelId: GENERAL, name: 'general', isGeneral: true, memberIds: [ME], botIds: [] as string[] }]
  bots: { botId: string; mousseBotId: string; channelId: string; to: unknown }[] = []
  /** What each operation ID did, as the client keeps it. */
  ops = new Map<string, { input: string; answer: unknown }>()
  writes: string[] = []
  watched: string[] = []
  /** Who can ask each Group bot, as the server keeps it. */
  askers = new Map<string, unknown>()
  members = { membersCanAddChannels: true, membersCanInvite: false }
  adminsOnly = new Set<string>()
  before: (method: string) => unknown = () => undefined
  /** After the Group did it: a throw here loses the answer. */
  after: (method: string) => unknown = () => undefined

  private once(method: string, opId: string, input: unknown, make: () => unknown) {
    const kept = this.ops.get(opId)
    const text = JSON.stringify(input)
    if (kept) {
      if (kept.input !== text) throw no('id_conflict')
      return kept.answer
    }
    const answer = make()
    this.ops.set(opId, { input: text, answer })
    this.writes.push(method)
    return answer
  }
  hosted = {
    state: async () => ({ displayName: 'Ana' }),
    create: async (input: any) => {
      await this.before('groups.create')
      const answer = this.once('groups.create', input.opId, input, () => {
        this.exists = true
        this.name = input.name
        return { state: 'created', groupId: GROUP, channelId: GENERAL }
      })
      await this.after('groups.create')
      return answer as any
    },
    status: async () => ({ state: 'failed', errorCode: 'not_found' }) as any
  }
  groups = {
    watch: async ({ groupId }: { groupId: string }) => {
      await this.before('groups.watch')
      this.watched.push(groupId)
      return { groupId, channels: [] }
    },
    unwatch: () => undefined,
    call: async (method: string, input: any): Promise<any> => {
      await this.before(method)
      const answer = this.answer(method, input)
      await this.after(method)
      return answer
    }
  }
  private answer(method: string, input: any) {
    if (method === 'groups.list') return { groups: [] }
    if (!this.exists) throw no('not_found')
    if (method === 'groups.info') return { groupId: GROUP, name: this.name, revision: String(this.revision), myMemberId: this.me, role: this.role, ...this.members, channels: this.channels, members: [], bots: this.bots }
    if (method === 'groups.channels.info') return { ...this.channels.find((c) => c.channelId === input.channelId), adminsOnly: this.adminsOnly.has(input.channelId) }
    if (method === 'groups.permissions' || method === 'groups.channels.posting')
      return this.once(method, input.opId, input, () => {
        if (input.expectedRevision !== String(this.revision)) throw no('stale_revision')
        this.revision++
        if (method === 'groups.permissions') this.members = { membersCanAddChannels: input.membersCanAddChannels, membersCanInvite: input.membersCanInvite }
        else this.adminsOnly[input.adminsOnly ? 'add' : 'delete'](input.channelId)
        return { revision: String(this.revision) }
      })
    if (method === 'groups.commands.status') {
      const kept = this.ops.get(input.opId)
      if (!kept) throw no('not_found')
      return { opId: input.opId, state: 'committed', result: kept.answer }
    }
    if (method === 'groups.channels.create')
      return this.once(method, input.opId, input, () => {
        if (input.expectedRevision !== String(this.revision)) throw no('stale_revision')
        this.revision++
        const channelId = hex(100 + this.channels.length)
        this.channels.push({ channelId, name: input.name, isGeneral: false, memberIds: input.memberIds, botIds: [] })
        return { channelId, revision: String(this.revision) }
      })
    throw no('unsupported')
  }
  responders = {
    madeBy: (_groupId: string, opId: string) => (this.ops.get(opId)?.answer as { botId?: string } | undefined)?.botId,
    save: async (input: any) => {
      await this.before('groups.responders.save')
      const answer = this.once('groups.responders.save', input.opId, input, () => {
        if (input.expectedRevision !== String(this.revision)) throw no('stale_revision')
        this.revision++
        const botId = hex(400 + this.bots.length)
        this.bots.push({ botId, mousseBotId: '', channelId: input.channelId, to: undefined })
        return { botId }
      })
      await this.after('groups.responders.save')
      return answer as { botId: string }
    }
  }
  permissions = async () => ({
    'groups.rights.read': async () => ({ version: this.revision, personal: false }),
    'groups.rights.save': async (input: any) => {
      await this.before('groups.rights.save')
      const answer = this.once('groups.rights.save', input.opId, input, () => {
        if (input.expectedVersion !== this.revision) throw no('stale_revision')
        this.revision++
        this.askers.set(input.botId, input.abilities[0].to)
        return {}
      })
      await this.after('groups.rights.save')
      return answer
    },
    'groups.personal.list': async () => {
      await this.before('groups.personal.list')
      return {
        snapshotId: `snap-${this.revision}`, rolesVersion: 1,
        bots: ['lead', 'design'].map((id) => ({ mousseBotId: id, name: id, about: '', joined: this.bots.some((b) => b.mousseBotId === id) })),
        template: { abilities: [{ abilityId: 'answer', version: 1, to: [] }] }
      }
    },
    'groups.personal.add': async (input: any) => {
      await this.before('groups.personal.add')
      const answer = this.once('groups.personal.add', input.opId, input, () => {
        if (input.snapshotId !== `snap-${this.revision}`) throw no('stale_revision')
        this.revision++
        const botId = hex(200 + this.bots.length)
        this.bots.push({ botId, mousseBotId: input.mousseBotId, channelId: input.channelId, to: input.abilities[0].to })
        return { botId }
      })
      await this.after('groups.personal.add')
      return answer
    }
  }) as any
}

const plan = (more: Record<string, unknown> = {}) => ({
  group: { name: 'Acme' },
  channels: [{ key: 'exec', name: 'exec' }, { key: 'design', name: 'design' }],
  bots: [
    { key: 'lead', mousseBotId: 'lead', channel: 'exec', about: 'Runs the company.' },
    { key: 'design', mousseBotId: 'design', channel: 'design', about: 'Draws.' }
  ],
  ...more
})

let root: string, world: FakeWorld, setups: GroupSetups, sections: GroupSetupSection[], names: Record<string, string>, creators: GroupSetupsDeps['creators']
let waits: GroupSetupsDeps['waits']
/** What the Groups client and the Group's server can do. Undefined: that can't be told now. */
let offers: SetupOffers | undefined
/** Asked instead of `offers`. */
let asks: GroupSetupsDeps['offers']
const open: GroupSetups[] = []
const vault = osVault()

/** Mousse as it starts over what is on this disk. */
function start(): GroupSetups {
  setups = new GroupSetups({
    profileId: 'p1', root, codec: () => vault, owner: () => world.account,
    bots: () => Object.entries(names).map(([id, name]) => ({ id, name })),
    hosted: world.hosted, groups: world.groups as never, permissions: world.permissions,
    joined: (_groupId, id) => world.bots.find((b) => b.mousseBotId === id), sections, creators, offers: async (groupId, waits) => {
      if (asks) return asks(groupId, waits)
      if (!offers) throw no('unavailable')
      return offers
    },
    models: () => [{ instanceId: 'claude', model: 'small', label: 'Small' }], responders: world.responders, changed: () => undefined, waits: (groupId, error) => waits?.(groupId, error)
  } satisfies GroupSetupsDeps)
  open.push(setups)
  return setups
}
const one = () => setups.list('lead', { get: () => offers })[0]!
/** Until nothing runs: `stop` waits for a run, but ends it, so its state is watched instead. */
async function settled() {
  for (let left = 500; left; left--) {
    await new Promise((resolve) => setImmediate(resolve))
    const { state, steps } = one()
    if (state !== 'running' || steps.some((step) => step.state === 'uncertain')) return one()
  }
  throw new Error('the setup did not settle')
}
async function agree() {
  const { setupId, digest } = one()
  await setups.approve({ setupId, digest })
  return settled()
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mousse-setups-'))
  world = new FakeWorld()
  sections = []
  creators = undefined
  waits = undefined
  offers = { reads: false, sums: false, work: false }
  asks = undefined
  names = { lead: 'Atlas', design: 'Iris' }
  start()
})
afterEach(async () => {
  await Promise.all(open.splice(0).map((s) => s.stop(true)))
  rmSync(root, { recursive: true, force: true })
})

describe('proposing', () => {
  it('makes nothing, and shows all of it', async () => {
    const shown = await setups.propose('lead', plan())
    expect(world.writes).toEqual([])
    expect(shown.state).toBe('proposed')
    const words = shown.lines.flatMap((part) => part.lines.map((line) => line.text)).join('\n')
    for (const word of ['Acme', '#exec', '#design', 'Atlas', 'Iris', 'Only you can ask it', 'Runs the company.']) expect(words).toContain(word)
    expect(shown.lines.find((part) => part.title === 'Bots')!.lines.filter((line) => line.grants)).toHaveLength(2)
  })

  it.each([
    ['somebody else’s bot', plan({ bots: [{ key: 'x', mousseBotId: 'stranger', channel: 'exec', about: '' }] })],
    ['a bot in no channel of the plan', plan({ bots: [{ key: 'x', mousseBotId: 'lead', channel: 'nowhere', about: '' }] })],
    ['the same bot twice', plan({ bots: ['a', 'b'].map((key) => ({ key, mousseBotId: 'lead', channel: 'exec', about: '' })) })],
    ['a field the card would not show', { ...plan(), admins: ['lead'] }],
    ['a name that turns the line around', plan({ group: { name: 'Ac\u202eme' } })],
    ['a part that is off', plan({ sections: { handoffs: { routes: [] } } })]
  ])('refuses %s', async (_what, asked) => {
    await expect(setups.propose('lead', asked)).rejects.toThrow()
    expect(setups.list('lead')).toEqual([])
  })

  it('shows the real names of an existing Group, not the bot’s word for them', async () => {
    world.exists = true
    world.name = 'Family'
    const shown = await setups.propose('lead', plan({ group: { groupId: GROUP }, channels: [{ key: 'exec', name: 'harmless', channelId: GENERAL }], bots: [] }))
    expect(shown.groupName).toBe('Family')
    expect(JSON.stringify(shown.lines)).toContain('#general')
    expect(JSON.stringify(shown.lines)).not.toContain('harmless')
  })

  it('says that a bot is there already, gives it nothing, and refuses to move it', async () => {
    world.exists = true
    world.bots.push({ botId: hex(300), mousseBotId: 'lead', channelId: GENERAL, to: [] })
    const there = { key: 'lead', mousseBotId: 'lead', channel: 'all', about: '' }
    const channels = [{ key: 'all', name: 'general', general: true }, { key: 'exec', name: 'exec' }]
    const shown = await setups.propose('lead', plan({ group: { groupId: GROUP }, channels, bots: [there] }))
    expect(shown.lines.find((part) => part.title === 'Bots')!.lines).toEqual([{ text: 'Atlas is in #general already, and stays as it is.' }])
    expect((await agree()).state).toBe('done')
    expect(world.writes).toEqual(['groups.channels.create'])
    await expect(setups.propose('lead', plan({ group: { groupId: GROUP }, channels: channels.slice(0, 1).concat({ key: 'new', name: 'new' }), bots: [{ ...there, channel: 'new' }] }))).rejects.toThrow('another channel')
  })

  it('never adds back a bot the card said stays as it is, once it left the Group after the yes', async () => {
    world.exists = true
    world.bots.push({ botId: hex(300), mousseBotId: 'lead', channelId: GENERAL, to: [] })
    const there = { key: 'lead', mousseBotId: 'lead', channel: 'all', about: 'Told nothing on the card', askedBy: 'everyone' }
    await setups.propose('lead', plan({ group: { groupId: GROUP }, channels: [{ key: 'all', name: 'general', general: true }], bots: [there] }))
    const { setupId, digest } = one()
    // The yes reads the Group once; the bot leaves at the next read, before its step.
    let reads = 0
    world.before = (method) => { if (method === 'groups.info' && ++reads === 2) world.bots = [] }
    await setups.approve({ setupId, digest })
    const stopped = await settled()
    expect(reads).toBeGreaterThanOrEqual(2)
    expect(stopped.state).toBe('stopped')
    expect(stopped.steps.find((step) => step.id === 'bot:lead')).toMatchObject({ state: 'refused', reason: 'not_found' })
    // Try again does not add it either.
    await setups.approve({ setupId, digest: one().digest })
    expect((await settled()).state).toBe('stopped')
    expect(world.writes).not.toContain('groups.personal.add')
    expect(world.bots).toEqual([])
  })

  it('takes the place of the one that waits', async () => {
    await setups.propose('lead', plan())
    const { setupId } = await setups.propose('lead', plan({ group: { name: 'Other' } }))
    expect(setups.list('lead').map((s) => s.setupId)).toEqual([setupId])
    expect(readdirSync(root)).toHaveLength(1)
  })
})

describe('the owner’s yes', () => {
  it('makes the Group, its channels for the owner alone, and the bots the owner alone can ask', async () => {
    await setups.propose('lead', plan())
    expect((await agree()).state).toBe('done')
    expect(world.writes).toEqual(['groups.create', 'groups.channels.create', 'groups.channels.create', 'groups.personal.add', 'groups.personal.add'])
    expect(world.channels.slice(1).map((c) => c.memberIds)).toEqual([[ME], [ME]])
    expect(world.bots.map((b) => [b.mousseBotId, world.channels.find((c) => c.channelId === b.channelId)!.name])).toEqual([['lead', 'exec'], ['design', 'design']])
    expect(world.bots.map((b) => b.to)).toEqual([[{ kind: 'person', memberId: ME }], [{ kind: 'person', memberId: ME }]])
  })

  it('counts only for what was shown', async () => {
    const { setupId } = await setups.propose('lead', plan())
    await expect(setups.approve({ setupId, digest: '0'.repeat(64) })).rejects.toMatchObject({ code: 'setup_changed' })
    const { digest } = one()
    names.lead = 'Somebody else'
    await expect(setups.approve({ setupId, digest })).rejects.toMatchObject({ code: 'setup_changed' })
    expect(world.writes).toEqual([])
  })

  it('counts only for the account it was given in', async () => {
    const { setupId, digest } = await setups.propose('lead', plan())
    world.account = 'other'
    await expect(setups.approve({ setupId, digest })).rejects.toMatchObject({ code: 'not_found' })
    expect(setups.list('lead')).toEqual([])
  })

  it('needs another look when an existing Group was renamed meanwhile', async () => {
    world.exists = true
    const { setupId, digest } = await setups.propose('lead', plan({ group: { groupId: GROUP } }))
    world.name = 'Renamed'
    await expect(setups.approve({ setupId, digest })).rejects.toMatchObject({ code: 'setup_changed' })
    expect(one()).toMatchObject({ groupName: 'Renamed', state: 'proposed' })
  })

  it('stops at a channel renamed after the yes, and goes on only with a yes to the card that names it now', async () => {
    world.exists = true
    await setups.propose('lead', plan({ group: { groupId: GROUP }, channels: [{ key: 'all', name: 'general', general: true }, { key: 'exec', name: 'exec' }], bots: [] }))
    const { setupId, digest } = one()
    // The yes reads the Group once; it is renamed at the next read, before the channel's step.
    let reads = 0
    world.before = (method) => { if (method === 'groups.info' && ++reads === 2) world.channels[0]!.name = 'everyone' }
    await setups.approve({ setupId, digest })
    const stopped = await settled()
    expect(stopped.state).toBe('stopped')
    expect(stopped.steps.find((step) => step.id === 'channel:all')).toMatchObject({ state: 'refused', reason: 'setup_changed' })
    expect(JSON.stringify(stopped.lines)).toContain('#everyone')
    expect(stopped.digest).not.toBe(digest)
    expect(world.writes).toEqual([])
    // Try again with the card as it was is no yes to this one.
    await expect(setups.approve({ setupId, digest })).rejects.toMatchObject({ code: 'setup_changed' })
    expect(world.writes).toEqual([])
    await setups.approve({ setupId, digest: stopped.digest })
    expect((await settled()).state).toBe('done')
    expect(world.writes).toEqual(['groups.channels.create'])
  })

  it('stops at a Group renamed after the yes, at Try again, and goes on only with a yes to the card that names it now', async () => {
    world.exists = true
    await setups.propose('lead', plan({ group: { groupId: GROUP }, channels: [{ key: 'exec', name: 'exec' }], bots: [] }))
    // The first run stops at its channel, and the Group is renamed before Try again.
    let refuse = true
    world.before = (method) => { if (method === 'groups.channels.create' && refuse) throw no('access_denied') }
    const first = await agree()
    expect(first).toMatchObject({ state: 'stopped', groupName: 'Acme' })
    refuse = false
    world.name = 'Renamed'
    await setups.approve({ setupId: first.setupId, digest: first.digest })
    const stopped = await settled()
    expect(stopped).toMatchObject({ state: 'stopped', groupName: 'Renamed' })
    expect(stopped.steps.find((step) => step.state === 'refused')).toMatchObject({ reason: 'setup_changed' })
    expect(JSON.stringify(stopped.lines)).toContain('Renamed')
    expect(stopped.digest).not.toBe(first.digest)
    expect(world.writes).toEqual([])
    // Try again with the card as it was is no yes to this one.
    await expect(setups.approve({ setupId: first.setupId, digest: first.digest })).rejects.toMatchObject({ code: 'setup_changed' })
    expect(world.writes).toEqual([])
    await setups.approve({ setupId: first.setupId, digest: stopped.digest })
    expect((await settled()).state).toBe('done')
    expect(world.writes).toEqual(['groups.channels.create'])
  })

  it('brings back no plan that another one replaced while the Group was read', async () => {
    world.exists = true
    const { setupId, digest } = await setups.propose('lead', plan({ group: { groupId: GROUP } }))
    let read = () => {}, asked = () => {}
    const waits = new Promise<void>((resolve) => { read = resolve }), isAsked = new Promise<void>((resolve) => { asked = resolve })
    world.before = (m) => { if (m === 'groups.info') { world.before = () => undefined; asked(); return waits } }
    const late = setups.approve({ setupId, digest })
    late.catch(() => undefined)
    await isAsked
    world.name = 'Renamed'
    const next = await setups.propose('lead', plan({ group: { groupId: GROUP } }))
    read()
    await expect(late).rejects.toMatchObject({ code: 'not_found' })
    expect(setups.list('lead').map((one) => one.setupId)).toEqual([next.setupId])
    expect(world.writes).toEqual([])
  })
})

describe('what goes wrong on the way', () => {
  it.each(['groups.create', 'groups.channels.create', 'groups.personal.add'])('makes nothing twice when the answer to %s is lost, also over a restart', async (method) => {
    await setups.propose('lead', plan())
    let lose = true
    world.after = (m) => { if (m === method && lose) { lose = false; throw no('unavailable') } }
    expect((await agree()).steps.some((step) => step.state === 'uncertain')).toBe(true)
    await setups.stop(true)
    start().ready()
    expect((await settled()).state).toBe('done')
    expect(world.writes.filter((m) => m === 'groups.create')).toHaveLength(1)
    expect(world.channels.map((c) => c.name)).toEqual(['general', 'exec', 'design'])
    expect(world.bots.map((b) => b.mousseBotId)).toEqual(['lead', 'design'])
  })

  it('goes on when the Group changes between reading and writing', async () => {
    await setups.propose('lead', plan())
    let changes = 2
    world.before = (m) => { if ((m === 'groups.channels.create' || m === 'groups.personal.add') && changes-- > 0) world.revision++ }
    expect((await agree()).state).toBe('done')
    expect(world.channels).toHaveLength(3)
    expect(world.bots).toHaveLength(2)
  })

  it('stops at a refusal, keeps what was made, and goes on from there when its owner tries again', async () => {
    await setups.propose('lead', plan())
    world.before = (m) => { if (m === 'groups.personal.add') throw no('access_denied') }
    const stopped = await agree()
    expect(stopped.state).toBe('stopped')
    expect(stopped.steps.map((s) => s.state)).toEqual(['done', 'done', 'done', 'refused', 'waiting'])
    // Word that the Groups may work again changes nothing about a no.
    setups.ready()
    await new Promise((resolve) => setImmediate(resolve))
    expect(world.bots).toEqual([])
    world.before = () => undefined
    expect((await agree()).state).toBe('done')
    expect(world.writes.filter((m) => m === 'groups.channels.create')).toHaveLength(2)
  })

  it('stops by itself after a few tries, and never on a timer', async () => {
    await setups.propose('lead', plan())
    let asked = 0
    world.before = (m) => { if (m === 'groups.create') { asked++; throw no('unavailable') } }
    await agree()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(asked).toBe(1)
    for (let n = 0; n < 9; n++) {
      setups.ready()
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(asked).toBe(5)
    expect(one().state).toBe('stopped')
  })

  it.each(['pass_expired', 'rate_limited', 'unavailable'])('when no word comes after %s, its card says that it waits, and Try again goes on, making nothing twice', async (code) => {
    await setups.propose('lead', plan())
    let fail = true, asked = 0
    const heard: unknown[] = []
    waits = (groupId, error) => void heard.push([groupId, (error as { code?: string }).code])
    world.before = (m) => { if (m === 'groups.personal.add') { asked++; if (fail) throw no(code) } }
    await agree()
    await vi.waitFor(() => expect(one()).toMatchObject({ state: 'running', waits: true }))
    // The failure is told on, so that what brings word can.
    expect(heard).toEqual([[GROUP, code]])
    expect(one().steps.find((step) => step.id === 'bot:lead')).toMatchObject({ state: 'uncertain', reason: code })
    // Any number of presses while it fails: one try each, and it never uses up its tries.
    for (let n = 2; n < 9; n++) {
      await setups.approve({ setupId: one().setupId, digest: one().digest })
      await vi.waitFor(() => expect([asked, one().waits]).toEqual([n, true]))
    }
    fail = false
    await setups.approve({ setupId: one().setupId, digest: one().digest })
    await vi.waitFor(() => expect(one().state).toBe('done'))
    expect(one().waits).toBeUndefined()
    expect(world.writes.filter((m) => m === 'groups.create' || m === 'groups.channels.create')).toHaveLength(3)
    expect(world.bots.map((b) => b.mousseBotId)).toEqual(['lead', 'design'])
  })

  it('Try again of one that waits gives no yes: what changed since stops it, to be read first', async () => {
    await setups.propose('lead', plan())
    world.before = (m) => { if (m === 'groups.personal.add') throw no('unavailable') }
    await agree()
    await vi.waitFor(() => expect(one().waits).toBe(true))
    names.design = 'Somebody else'
    world.before = () => undefined
    const { setupId, digest } = one()
    await setups.approve({ setupId, digest })
    await vi.waitFor(() => expect(one().state).toBe('stopped'))
    expect(world.bots).toEqual([])
  })

  it('a press of Try again that arrives after it stopped over a change is no yes to that change', async () => {
    await setups.propose('lead', plan())
    world.before = (m) => { if (m === 'groups.personal.add') throw no('pass_expired') }
    await agree()
    await vi.waitFor(() => expect(one().waits).toBe(true))
    names.design = 'Somebody else'
    // What the window has while the system's own check is still open.
    const { setupId, digest } = one()
    world.before = () => undefined
    setups.ready()
    await vi.waitFor(() => expect(one().state).toBe('stopped'))
    await expect(setups.approve({ setupId, digest })).rejects.toMatchObject({ code: 'setup_changed' })
    expect(one().state).toBe('stopped')
    expect(world.bots).toEqual([])
    // Only the card that shows it can be agreed to.
    await setups.approve({ setupId, digest: one().digest })
    await vi.waitFor(() => expect(one().state).toBe('done'))
  })

  it('one that waits and can’t be read any more can be tried again too, and then stops', async () => {
    await setups.propose('lead', plan())
    world.before = (m) => { if (m === 'groups.personal.add') throw no('pass_expired') }
    await agree()
    await vi.waitFor(() => expect(one().waits).toBe(true))
    delete names.design
    const { setupId, digest, waits, lines } = one()
    expect([waits, lines]).toEqual([true, []])
    expect(digest).not.toBe('')
    await setups.approve({ setupId, digest })
    await vi.waitFor(() => expect(one()).toMatchObject({ state: 'stopped', digest: '' }))
    await expect(setups.approve({ setupId, digest })).rejects.toThrow()
    expect(world.bots).toEqual([])
  })

  it('goes on when Plus was linked again before the run from before had ended', async () => {
    await setups.propose('lead', plan())
    let fail = true
    world.before = (m) => { if (m === 'groups.personal.add' && fail) throw no('pass_expired') }
    await agree()
    await vi.waitFor(() => expect(one().waits).toBe(true))
    fail = false
    const ended = setups.stop()
    setups.ready()
    await ended
    await vi.waitFor(() => expect(one().state).toBe('done'))
    expect(world.bots.map((b) => b.mousseBotId)).toEqual(['lead', 'design'])
  })

  it('goes on after word that came while it was still running, and is not told again', async () => {
    await setups.propose('lead', plan())
    let fail = true
    world.before = (m) => { if (m === 'groups.personal.add' && fail) { fail = false; setups.ready(); throw no('unavailable') } }
    await agree()
    await vi.waitFor(() => expect(one().state).toBe('done'))
    expect(world.bots.map((b) => b.mousseBotId)).toEqual(['lead', 'design'])
  })

  it('goes on without any word when the Group only changed meanwhile, and adds no bot twice', async () => {
    await setups.propose('lead', plan())
    let lose = true
    world.after = (m) => { if (m === 'groups.personal.add' && lose) { lose = false; throw no('cannot_check') } }
    await agree()
    await vi.waitFor(() => expect(one().state).toBe('done'))
    expect(world.bots.map((b) => b.mousseBotId)).toEqual(['lead', 'design'])
  })

  it('stops, and says so, when that never ends', async () => {
    await setups.propose('lead', plan())
    let asked = 0
    world.before = (m) => { if (m === 'groups.personal.add') { asked++; throw no('cannot_check') } }
    await agree()
    await vi.waitFor(() => expect(one().state).toBe('stopped'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(asked).toBe(5)
    expect(one().steps.find((step) => step.id === 'bot:lead')).toMatchObject({ state: 'uncertain', reason: 'cannot_check' })
    expect(world.bots).toEqual([])
  })

  it('stops, and says so, in a Group that changes before each write, without any word', async () => {
    await setups.propose('lead', plan())
    let changes = true
    world.before = (m) => { if (m === 'groups.channels.create' && changes) world.revision++ }
    await agree()
    await vi.waitFor(() => expect(one().state).toBe('stopped'))
    expect(one().steps.find((step) => step.id === 'channel:exec')).toMatchObject({ reason: 'busy' })
    expect(world.channels).toHaveLength(1)
    changes = false
    const { setupId, digest } = one()
    await setups.approve({ setupId, digest })
    await vi.waitFor(() => expect(one().state).toBe('done'))
    expect(world.channels.map((c) => c.name)).toEqual(['general', 'exec', 'design'])
  })

  it('waits for the owner’s rights to be told anew, and sends no write before', async () => {
    const real = world.permissions
    const renewed: string[] = []
    let ended = true
    world.permissions = (async () => {
      if (!ended) return real()
      return { still: () => false, readRenewal: { ended: () => true, renew: async (method: string) => { renewed.push(method); ended = false; return real() } } }
    }) as typeof real
    start()
    await setups.propose('lead', plan())
    expect((await agree()).state).toBe('done')
    expect(renewed).toEqual(['groups.personal.list'])
    expect(world.writes.filter((m) => m === 'groups.personal.add')).toHaveLength(2)
  })

  it('does not wait when its owner may not add bots there', async () => {
    const real = world.permissions
    world.permissions = (async () => {
      const { 'groups.personal.list': _, ...rest } = await real()
      return { ...rest, still: () => true }
    }) as typeof real
    start()
    await setups.propose('lead', plan())
    expect((await agree()).steps.find((step) => step.id === 'bot:lead')).toMatchObject({ state: 'refused', reason: 'not_available' })
  })

  it.each([['another sign-in', () => { world.account = 'other' }], ['its owner’s no', () => { void setups.end(one().setupId) }]])('does nothing more after %s', async (_what, happen) => {
    await setups.propose('lead', plan())
    world.after = (m) => { if (m === 'groups.create') happen() }
    const { setupId, digest } = one()
    await setups.approve({ setupId, digest })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(world.writes).toEqual(['groups.create'])
    world.account = 'acc'
    world.after = () => undefined
    // What was made before the no is still told truthfully.
    if (one().state === 'ended') expect(one()).toMatchObject({ groupId: GROUP })
    else {
      setups.ready()
      expect((await settled()).state).toBe('done')
      expect(world.writes.filter((m) => m === 'groups.create')).toHaveLength(1)
    }
  })

  it('never goes on in a Group where its owner is somebody else by now', async () => {
    await setups.propose('lead', plan())
    let fail = true
    world.before = (m) => { if (m === 'groups.personal.add' && fail) { fail = false; throw no('unavailable') } }
    await agree()
    world.me = hex(77)
    setups.ready()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(one().state).toBe('stopped')
    expect(world.bots).toEqual([])
  })

  it('makes nothing without the OS vault', async () => {
    const bare = new GroupSetups({
      profileId: 'p1', root, codec: () => osVault('me', { protected: false }), owner: () => 'acc', bots: () => [{ id: 'lead', name: 'Atlas' }, { id: 'design', name: 'Iris' }],
      hosted: world.hosted, groups: world.groups as never, permissions: world.permissions, joined: () => undefined, models: () => [], responders: world.responders, sections: [], changed: () => undefined
    })
    await expect(bare.propose('lead', plan())).rejects.toMatchObject({ code: 'unprotected' })
    expect(readdirSync(root)).toEqual([])
  })
})

describe('the bot that makes a Group', () => {
  const given: unknown[] = []
  const MADE = hex(200)
  let holds = true
  beforeEach(() => {
    given.length = 0
    creators = { give: (input) => void given.push(input), check: async (_group, botId) => (botId === MADE ? { version: 1, still: () => holds } : undefined), carriedOut: () => false }
    holds = true
    start()
  })
  const say = (shown: { lines: { title: string }[] }) => shown.lines.some(({ title }) => title === 'The bot that makes this Group')

  it('gets its owner’s say there once the card said so, under the ID it has in that Group', async () => {
    expect(say(await setups.propose('lead', plan()))).toBe(true)
    expect((await agree()).state).toBe('done')
    expect(given).toMatchObject([{ groupId: GROUP, memberId: ME, mousseBotId: 'lead', botId: world.bots.find((b) => b.mousseBotId === 'lead')!.botId }])
  })

  it('proposes changes from inside its Group, about that one alone, and only while it has the say', async () => {
    world.exists = true
    const change = plan({ group: { groupId: GROUP }, channels: [{ key: 'new', name: 'new' }], bots: [] })
    const from = { groupId: GROUP, by: MADE, still: () => true }
    expect((await setups.propose('lead', change, from)).state).toBe('proposed')
    expect(world.writes).toEqual([])
    await expect(setups.propose('lead', plan(), from)).rejects.toThrow('only propose changes to that Group')
    await expect(setups.propose('lead', change, { ...from, by: hex(201) })).rejects.toThrow('Only the bot that made')
    await expect(setups.forBot('lead', { ...from, by: hex(201) })).rejects.toThrow('Only the bot that made')
    await expect(setups.propose('lead', change, { ...from, still: () => false })).rejects.toThrow()
    holds = false
    await expect(setups.propose('lead', change, from)).rejects.toThrow('Only the bot that made')
  })

  it('reads nothing of its owner’s other Groups there', async () => {
    const call = world.groups.call
    world.groups.call = async (method: string, input: any) => method !== 'groups.list' ? call(method, input) : {
      groups: [GROUP, hex(9)].map((groupId) => ({ groupId, name: groupId === GROUP ? 'Acme' : 'Secret family', role: 'owner', membersCanAddChannels: true, channels: [] }))
    }
    expect(JSON.stringify(await setups.forBot('lead'))).toContain('Secret family')
    expect(JSON.stringify(await setups.forBot('lead', { groupId: GROUP, by: MADE, still: () => true }))).not.toContain('Secret family')
  })

  describe('what it reads of its setups from inside its Group', () => {
    const [SECRET, EXEC] = [hex(150), hex(151)]
    beforeEach(() => {
      world.exists = true
      world.channels.push({ channelId: SECRET, name: 'Secret plans', isGeneral: false, memberIds: [ME], botIds: [] }, { channelId: EXEC, name: 'exec', isGeneral: false, memberIds: [ME], botIds: [] })
      world.bots.push({ botId: MADE, mousseBotId: 'lead', channelId: EXEC, to: [] })
      const call = world.groups.call
      world.groups.call = async (method: string, input: any) => method !== 'groups.list' ? call(method, input) : {
        groups: [{ groupId: GROUP, name: 'Acme', role: 'owner', membersCanAddChannels: true, channels: world.channels.map(({ channelId, name, isGeneral }) => ({ channelId, name, isGeneral })) }]
      }
    })
    const inside = async () => JSON.stringify(await setups.forBot('lead', { groupId: GROUP, by: MADE, still: () => true }))

    it('names only its own channel, #general and the bots there, and no words of earlier steps', async () => {
      // Proposed from its private chat: its steps name the private channel and the owner's other bot.
      await setups.propose('lead', plan({ group: { groupId: GROUP }, channels: [{ key: 's', name: 's', channelId: SECRET }, { key: 'd', name: 'd' }], bots: [{ key: 'iris', mousseBotId: 'design', channel: 'd', about: '' }] }))
      expect(JSON.stringify(await setups.forBot('lead'))).toContain('Secret plans')
      const told = await inside()
      for (const word of ['Secret plans', 'Iris', SECRET]) expect(told).not.toContain(word)
      for (const word of ['exec', 'general', 'Atlas', '"channel:s"']) expect(told).toContain(word)
    })

    it('names no channel but #general once it left its own, and every one only while its owner let it read them and that works', async () => {
      world.bots = []
      expect(JSON.parse(await inside()).groups[0].channels).toEqual([{ channelId: GENERAL, name: 'general', general: true }])
      world.bots.push({ botId: MADE, mousseBotId: 'lead', channelId: EXEC, to: [] })
      creators = { ...creators!, check: async (_group, botId) => (botId === MADE ? { version: 1, still: () => holds, reads: true as const } : undefined) }
      start()
      // Its owner let it, but reads can't work in that Group now.
      expect(await inside()).not.toContain('Secret plans')
      offers = { reads: true, sums: false, work: false }
      expect(await inside()).toContain('Secret plans')
      // The say ended: it reads nothing there any more.
      holds = false
      await expect(inside()).rejects.toThrow('Only the bot that made')
    })

    it('proposes from inside without telling a channel it may not know of apart from a free name or a missing one', async () => {
      const from = { groupId: GROUP, by: MADE, still: () => true }
      const channel = (one: Record<string, unknown>) => plan({ group: { groupId: GROUP }, channels: [{ key: 'n', ...one }], bots: [] })
      // What it may know of is refused by its name, as before.
      await expect(setups.propose('lead', channel({ name: 'EXEC' }), from)).rejects.toThrow('has a channel "EXEC" already')
      // By ID, one it may not know of reads as one that is not there, and its name is never on the card it gets back.
      for (const channelId of [SECRET, hex(999)])
        await expect(setups.propose('lead', channel({ name: 'x', channelId }), from)).rejects.toThrow('The channel "n" is not in that Group')
      // Its owner's private chat still says so.
      await expect(setups.propose('lead', channel({ name: 'secret plans' }))).rejects.toThrow('has a channel')
      expect((await setups.propose('lead', channel({ name: 'fresh' }), from)).state).toBe('proposed')
      const hidden = await setups.propose('lead', channel({ name: 'secret plans' }), from)
      expect(hidden.state).toBe('proposed')
      expect(JSON.stringify(hidden)).not.toContain('Secret plans')
      // The owner's yes finds it, and makes nothing.
      await expect(setups.approve({ setupId: hidden.setupId, digest: hidden.digest })).rejects.toMatchObject({ code: 'setup_changed' })
      expect(one().state).toBe('proposed')
      expect(world.writes).toEqual([])
      // Once its owner let it read every channel, and that works, it may know of it.
      creators = { ...creators!, check: async (_group, botId) => (botId === MADE ? { version: 1, still: () => holds, reads: true as const } : undefined) }
      offers = { reads: true, sums: false, work: false }
      start()
      await expect(setups.propose('lead', channel({ name: 'secret plans' }), from)).rejects.toThrow('has a channel "secret plans" already')
      // And it stops knowing of it when its say ends.
      holds = false
      await expect(setups.propose('lead', channel({ name: 'secret plans' }), from)).rejects.toThrow('Only the bot that made')
    })
  })

  it('gets none in a Group that was there before, or that it isn’t in, and can’t name another bot for it', async () => {
    expect(say(await setups.propose('lead', plan({ bots: [{ key: 'design', mousseBotId: 'design', channel: 'design', about: '' }] })))).toBe(false)
    expect((await agree()).state).toBe('done')
    await expect(setups.propose('lead', plan({ creator: 'design' }))).rejects.toThrow()
    world.exists = true
    expect(say(await setups.propose('lead', plan({ group: { groupId: GROUP }, channels: [{ key: 'exec', name: 'board' }], bots: [] })))).toBe(false)
    expect(given).toEqual([])
  })
})

describe('what the Groups client can’t do yet', () => {
  const can: SetupOffers = { reads: true, sums: true, work: false }
  const can_t: SetupOffers = { reads: false, sums: false, work: false }
  const silent = undefined
  const when = { days: [1], time: '09:00', timeZone: 'UTC' }
  const reading = { access: { reads: [{ bot: 'lead', channels: ['design'] }] } }
  const summing = { checkins: { rollups: [{ key: 'up', from: ['design'], to: 'exec', model: { instanceId: 'pi', model: 'chat' }, when }] } }
  const checkin = { checkins: { checkins: [{ key: 'daily', bot: 'lead', text: 'What is new?', when }] } }
  let did: string[]
  let given: { reads?: boolean; work?: boolean }[]
  let refuse: boolean
  /** The operations that were carried out, and the kind whose answer is lost once it is kept, as when Mousse ends right then. */
  let ops: Set<string>, lost: string
  /** Right before a bot's reads are given. */
  let atStep: () => Promise<unknown>
  const carried = (kind: string, opId: string, what: () => unknown) => {
    if (ops.has(opId)) return
    ops.add(opId)
    what()
    if (lost === kind) { lost = ''; throw no('unavailable') }
  }
  beforeEach(() => {
    did = []
    refuse = false
    ops = new Set()
    atStep = async () => undefined
    lost = ''
    given = []
    sections = setupSections({
      access: createChannelAccessSection({ groups: world.groups as never, reads: {
        approve: async ({ opId }) => {
          await atStep()
          carried('reads', opId, () => did.push('reads'))
        }, carriedOut: (_account, _group, opId) => ops.has(opId)
      }, creators: { made: async () => undefined, giveReads: async () => undefined, carriedOut: () => false } }),
      checkins: createCheckinsSection({ schedules: {
        save: async () => (did.push('checkin'), { id: 'a' }), saveRollup: async () => {
          if (refuse) throw no('access_denied')
          did.push('rollup')
          return { id: 'b' }
        }, modelName: () => 'Chat model'
      } })
    })
    creators = { give: (input) => carried('creator', input.opId, () => given.push(input)), check: async () => undefined, carriedOut: (_account, _group, opId) => ops.has(opId) }
    const { call } = world.groups
    world.groups.call = async (method: string, input: any) => method !== 'groups.list' ? call(method, input)
      : { groups: [{ groupId: GROUP, name: 'Acme', role: 'owner', membersCanAddChannels: true, channels: [] }] }
    start()
  })
  const words = () => one().lines.flatMap((part) => part.lines.map((line) => line.text)).join('\n')
  const idle = async () => { for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve)) }

  it.each([['can’t', can_t], ['does not say', silent]])('a client that %s: no plan can have it or is told of it, and the rest works', async (_, now) => {
    offers = now
    const { sections: told } = await setups.forBot('lead')
    expect(JSON.stringify(told)).not.toMatch(/"(reads|rollups)"/)
    expect(JSON.stringify(told)).toContain('"people"')
    await expect(setups.propose('lead', plan({ sections: reading }))).rejects.toThrow('Leave out reads')
    await expect(setups.propose('lead', plan({ sections: summing }))).rejects.toThrow('Leave out rollups')
    expect(setups.list('lead')).toEqual([])
    await setups.propose('lead', plan({ sections: checkin }))
    expect((await agree()).state).toBe('done')
    expect(did).toEqual(['checkin'])
  })

  it('a client that can: both are on the card and done', async () => {
    offers = can
    expect(JSON.stringify((await setups.forBot('lead')).sections)).toMatch(/"reads".*"rollups"/)
    await setups.propose('lead', plan({ sections: { ...reading, ...summing } }))
    expect(words()).not.toContain('Left out')
    expect((await agree()).state).toBe('done')
    expect(did).toEqual(['reads', 'rollup'])
  })

  it.each([['proposed with what could be done', false], ['from before that was kept', true]])('a plan %s needs a new yes once it can’t, says what is left out, and never does it', async (_, older) => {
    offers = can
    const { digest, setupId } = await setups.propose('lead', plan({ sections: { ...reading, ...summing } }))
    if (older) {
      const store = new SetupStore(root, 'p1', () => vault)
      const { offers: _offers, ...kept } = store.load(world.account!)[0]!
      store.save(kept)
    }
    offers = can_t
    start()
    await expect(setups.approve({ setupId, digest })).rejects.toMatchObject({ code: SETUP_CHANGED })
    expect(words()).toContain('Left out: Atlas can’t read #design')
    expect(words()).toContain('Left out: no summary of #design')
    const end = await agree()
    expect(end.state).toBe('done')
    expect(end.steps.some(({ text }) => /read other channels|summary/.test(text))).toBe(false)
    // What works later was not in that yes.
    offers = can
    setups.ready()
    await idle()
    expect(did).toEqual([])
    expect(words()).toContain('Left out')
  })

  it('one that was agreed to and can’t be done any more stops for a new yes, instead of counting as done', async () => {
    offers = can
    world.after = (method) => { if (method === 'groups.channels.create') throw no('unavailable') }
    await setups.propose('lead', plan({ sections: reading }))
    await agree()
    await setups.stop()
    world.after = () => undefined
    offers = can_t
    start().ready()
    await idle()
    expect(one()).toMatchObject({ state: 'stopped' })
    expect(words()).toContain('Left out')
    expect(did).toEqual([])
  })

  it('one that was agreed to waits while the client does not say, as after a start, and goes on once it does', async () => {
    offers = can
    world.after = (method) => { if (method === 'groups.channels.create') throw no('unavailable') }
    await setups.propose('lead', plan({ sections: reading }))
    await agree()
    await setups.stop()
    world.after = () => undefined
    const before = world.writes.length
    offers = silent
    start().ready()
    await idle()
    expect(one().state).toBe('running')
    expect(world.writes).toHaveLength(before)
    offers = can
    setups.ready()
    await idle()
    expect(one().state).toBe('done')
    expect(did).toEqual(['reads'])
  })

  it('what was given stays on the card after it stops working, with that it does nothing now, and asks for no new yes', async () => {
    offers = can
    await setups.propose('lead', plan({ sections: { ...reading, ...summing } }))
    const { digest, steps } = await agree()
    expect(words()).not.toContain('right now')
    offers = can_t
    start()
    expect(one()).toMatchObject({ state: 'done', digest, steps })
    for (const kept of ['Atlas can read #design', 'Mousse posts a summary of #design in #exec', 'it reads every channel you can read']) expect(words()).toContain(kept)
    for (const asleep of ['Atlas doesn’t read other channels right now', 'The summary for #exec isn’t posted right now', 'Atlas can’t read your other channels right now']) expect(words()).toContain(asleep)
    expect(words()).not.toContain('Left out')
    offers = can
    expect(words()).not.toContain('right now')
    expect(did).toEqual(['reads', 'rollup'])
  })

  it('between two steps: what is done stays, only the rest is left out, and another yes keeps both apart', async () => {
    offers = can
    refuse = true
    await setups.propose('lead', plan({ sections: { ...reading, ...summing } }))
    const before = await agree()
    expect(before.state).toBe('stopped')
    refuse = false
    offers = can_t
    start()
    expect(one().digest).not.toBe(before.digest)
    for (let again = 0; again < 2; again++) {
      expect(words()).toContain('Atlas can read #design')
      expect(words()).toContain('it reads every channel you can read')
      expect(words()).toContain('Left out: no summary of #design')
      expect(words()).not.toContain('Left out: Atlas')
      expect(one().steps.filter(({ id }) => id.startsWith('access:') || id.startsWith('checkins:')).map(({ id, state }) => [id, state])).toEqual([['access:reads:lead', 'done']])
      if (!again) expect((await agree()).state).toBe('done')
    }
    // The summary was in no yes any more.
    offers = can
    setups.ready()
    await idle()
    expect(did).toEqual(['reads'])
    expect(words()).toContain('Left out: no summary of #design')
  })

  it.each(['creator', 'reads'])('what was given right before Mousse ended is not called left out, and no later yes calls it that: %s', async (kind) => {
    offers = can
    lost = kind
    await setups.propose('lead', plan({ sections: reading }))
    const { digest } = await agree()
    await setups.stop()
    offers = can_t
    start().ready()
    await idle()
    if (kind === 'reads') expect(one()).toMatchObject({ state: 'done', digest })
    else {
      // The bots' reads were not given yet, so they need another yes.
      expect(one().state).toBe('stopped')
      expect(words()).toContain('Left out: Atlas can’t read #design')
      expect((await agree()).state).toBe('done')
    }
    expect(words()).toContain(kind === 'reads' ? 'Atlas can read #design' : 'it reads every channel you can read')
    expect(words()).toContain('right now')
    if (kind === 'reads') expect(words()).not.toContain('Left out')
    expect(given).toHaveLength(1)
    expect(did).toEqual(kind === 'reads' ? ['reads'] : [])
  })

  it.each(['stale_generation', 'cannot_check'])('a question that only came too late (%s) is asked again at once, with no word, and a few times at most', async (code) => {
    offers = can
    const { setupId, digest } = await setups.propose('lead', plan({ sections: summing }))
    let asked = 0, late = 1
    asks = async () => {
      if (++asked > 1 && late-- > 0) throw no(code)
      return can
    }
    await setups.approve({ setupId, digest })
    await vi.waitFor(() => expect(one().state).toBe('done'))

    late = Infinity
    asked = 0
    const next = await setups.propose('lead', plan({ group: { name: 'Next' }, sections: summing }))
    asked = 0
    await setups.approve({ setupId: next.setupId, digest: next.digest })
    const state = () => setups.list('lead').find((each) => each.setupId === next.setupId)!.state
    await vi.waitFor(() => expect(state()).toBe('stopped'))
    expect(asked).toBeLessThanOrEqual(8)
  })

  it('a list that can’t be told while a setup runs changes nothing of it', async () => {
    offers = can
    const { setupId, digest } = await setups.propose('lead', plan({ sections: reading }))
    // The setup's own lookup and the list's are both under way, and the list's fails right after the other one was told.
    let tell = (_: SetupOffers) => {}, fail = (_: Error) => {}
    let asked = () => {}
    const isAsked = new Promise<void>((resolve) => { asked = resolve })
    asks = (_group, waits) => waits ? new Promise((resolve) => { tell = resolve; asked() }) : Promise.resolve(can)
    await setups.approve({ setupId, digest })
    await isAsked
    asks = () => new Promise((_resolve, reject) => { fail = reject })
    const list = setups.listed('lead')
    tell(can)
    fail(no('unavailable'))
    expect(JSON.stringify(await list)).toContain('Left out')
    expect((await settled()).state).toBe('done')
    expect(did).toEqual(['reads'])
  })

  it.each([[1, 2_000], [2, 6_000]])('one whose client ends right after the yes and fails to start %s times goes on by the client’s own word, with no other help', async (failing, after) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const clients = new AnsweringClients()
    // As `MmsProfileServices` wires it.
    const service = new GroupService('studio', 'profile-root', (reason) => { if (reason === 'list') setups.ready() }, clients.start)
    try {
      let ended = false
      asks = async (groupId, waits) => {
        if (waits && !ended) {
          ended = true
          clients.failing = failing
          clients.die()
        }
        return { reads: await service.offersIn(groupId, 'groups.bots.reply.guarded', waits), sums: false, work: false }
      }
      offers = can
      world.exists = true
      const shown = await setups.propose('lead', plan({ group: { groupId: GROUP }, sections: reading }))
      await setups.approve({ setupId: shown.setupId, digest: shown.digest })
      await idle()
      expect(setups.list('lead')[0]!.state).toBe('running')
      expect(world.writes).toEqual([])
      await vi.advanceTimersByTimeAsync(after)
      await idle()
      expect(setups.list('lead')[0]!.state).toBe('done')
      expect(did).toEqual(['reads'])
    } finally {
      vi.useRealTimers()
      await service.close()
    }
  })

  describe('over the real Groups service', () => {
    let clients: AnsweringClients, service: GroupService
    /** How often the setup read the Group. */
    let infos: number
    const state = () => setups.list('lead')[0]!.state
    const minutes = async (count: number) => {
      for (let n = 0; n < count; n++) {
        await vi.advanceTimersByTimeAsync(60_000)
        await idle()
      }
    }
    /** Agrees to a card with reads. `happens` right as the setup begins. `reachable`: the Group can be read even while the server is away. */
    async function agreed(happens: () => void, reachable = false) {
      const { call } = world.groups
      // The plan and the yes read the Group once each.
      infos = 0
      world.groups = {
        call: async (method: string, input: any) => {
          if (method === 'groups.info' && ++infos === 3) happens()
          if (clients.away && !reachable) throw no('unavailable')
          return call(method, input)
        },
        watch: service.watch.bind(service), unwatch: service.unwatch.bind(service)
      } as never
      asks = async (groupId, waits) => ({ reads: await service.offersIn(groupId, 'groups.bots.reply.guarded', waits), sums: false, work: false })
      offers = can
      world.exists = true
      start()
      const { setupId, digest } = await setups.propose('lead', plan({ group: { groupId: GROUP }, sections: reading }))
      await setups.approve({ setupId, digest })
      await idle()
      return setupId
    }
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      clients = new AnsweringClients()
      // As `MmsProfileServices` wires it.
      service = new GroupService('studio', 'profile-root', (reason) => { if (reason === 'list') setups.ready() }, clients.start)
    })
    afterEach(async () => {
      await setups.stop(true)
      vi.useRealTimers()
      await service.close()
    })

    it.each([['nothing of the Group answers', false], ['only the watch fails', true]])('one whose server goes away right after the yes goes on once it is back, with nobody else watching: %s', async (_, reachable) => {
      await agreed(() => { clients.away = true }, reachable)
      await minutes(10)
      // However long it takes, that uses up none of its tries, and only the connection is tried.
      expect(state()).toBe('running')
      expect(world.writes).toEqual([])
      expect(clients.questions).toBe(2)
      clients.away = false
      await minutes(1)
      expect(state()).toBe('done')
      expect(did).toEqual(['reads'])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('a server that is there and doesn’t say what it can do is asked again after word alone, a few times at most, and Try again goes on', async () => {
      await agreed(() => { clients.silent = true })
      const before = clients.questions
      expect(before).toBeGreaterThan(2)
      service.mayWorkNow(GROUP)
      await idle()
      const after = clients.questions
      expect(after).toBeLessThanOrEqual(before + 1)
      // The service looks by itself when a Group answers again (`SilentGroups`). The setup asks at most once for each such word.
      await minutes(10)
      // The plan, the yes, and five tries.
      expect(clients.questions).toBeLessThanOrEqual(7)
      expect(did).toEqual([])
      clients.silent = false
      const { setupId, digest } = setups.list('lead', { get: () => can })[0]!
      await setups.approve({ setupId, digest })
      await minutes(1)
      expect(state()).toBe('done')
      expect(did).toEqual(['reads'])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('goes on by itself, with nobody pressing, once a Group that was silent answers again', async () => {
      await agreed(() => { clients.silent = true })
      await minutes(5)
      expect(state()).toBe('running')
      expect(did).toEqual([])
      const before = clients.questions
      expect(before).toBeLessThanOrEqual(6)
      clients.silent = false
      await minutes(3)
      expect(state()).toBe('done')
      expect(did).toEqual(['reads'])
      expect(clients.questions).toBe(before + 1)
      expect(vi.getTimerCount()).toBe(0)
    })

    it('a step whose own request keeps no failure still hears when the way is good again, and stops after a few tries', async () => {
      waits = (groupId, error) => service.waitsFor(groupId, error)
      let tried = 0, fail = true
      // As `groups.personal.add` or the rights of a bot do.
      atStep = async () => { tried++; if (fail) throw no('unavailable') }
      await agreed(() => undefined)
      await minutes(1)
      // The client made the watch again and said so: no help, and no timer.
      expect(tried).toBeGreaterThan(1)
      expect(tried).toBeLessThanOrEqual(5)
      const before = tried
      await minutes(10)
      expect(tried).toBe(before)
      expect(vi.getTimerCount()).toBe(0)
      fail = false
      const { setupId, digest } = setups.list('lead', { get: () => can })[0]!
      await setups.approve({ setupId, digest })
      await minutes(1)
      expect(state()).toBe('done')
      expect(did).toEqual(['reads'])
    })

    it('a watch that ends during that wait leads back to making the connection, and on from there', async () => {
      await agreed(() => { clients.silent = true })
      const before = clients.questions
      Object.assign(clients, { silent: false, away: true })
      clients.endWatch(GROUP)
      await idle()
      await minutes(3)
      expect(state()).toBe('running')
      expect(clients.questions).toBe(before)
      clients.away = false
      await minutes(1)
      expect(clients.questions).toBe(before + 1)
      expect(state()).toBe('done')
      expect(vi.getTimerCount()).toBe(0)
    })

    it('a watch that ends during a step, whose question then fails, leads back to the connection too, with nothing else going on', async () => {
      atStep = async () => {
        atStep = async () => undefined
        clients.away = true
        clients.endWatch(GROUP)
        // As the grant itself asks.
        await service.offersIn(GROUP, 'groups.bots.reply.guarded', true)
      }
      await agreed(() => undefined)
      await minutes(3)
      expect(state()).toBe('running')
      expect(did).toEqual([])
      clients.away = false
      await minutes(1)
      expect(state()).toBe('done')
      expect(did).toEqual(['reads'])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('a step that fails so each time stops the setup after a few tries', async () => {
      let tried = 0
      atStep = async () => {
        tried++
        clients.endWatch(GROUP)
        throw no('unavailable')
      }
      await agreed(() => undefined)
      await minutes(10)
      expect(tried).toBe(5)
      expect(state()).toBe('stopped')
      expect(did).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    })

    it.each<[string, 'away' | 'silent', (setupId: string) => Promise<unknown>]>([
      ['its owner ends it without a connection', 'away', (setupId) => setups.end(setupId)],
      ['Mousse stops without a connection', 'away', () => setups.stop(true)],
      ['its owner ends it on a live one', 'silent', (setupId) => setups.end(setupId)],
      ['Mousse stops on a live one', 'silent', () => setups.stop(true)]
    ])('leaves no timer and does nothing more once %s', async (_, how, over) => {
      const setupId = await agreed(() => { clients[how] = true })
      await over(setupId)
      await idle()
      // The one that may be left is the service's own, for a Group that gives no answer (`SilentGroups`).
      expect(vi.getTimerCount()).toBeLessThanOrEqual(1)
      const before = [clients.questions, infos]
      clients[how] = false
      service.mayWorkNow(GROUP)
      await minutes(3)
      expect([clients.questions, infos]).toEqual(before)
      expect(world.writes).toEqual([])
    })
  })

  it('reads are on no card of a Group that is still to be made, and in an existing one only where its server can', async () => {
    const asked: unknown[] = []
    asks = async (groupId) => (asked.push(groupId), { reads: groupId === GROUP, sums: false, work: false })
    await expect(setups.propose('lead', plan({ sections: reading }))).rejects.toThrow('Leave out reads')
    world.exists = true
    await setups.propose('lead', plan({ group: { groupId: GROUP }, sections: reading }))
    expect(asked).toEqual([undefined, GROUP])
    expect((await setups.forBot('lead')).groups).toMatchObject([{ groupId: GROUP, botsCanReadOtherChannels: true }])
  })

  it('a card that has nothing of it stays the same one, heading and all', async () => {
    offers = can
    const shown = await setups.propose('lead', plan({ sections: checkin, bots: [{ key: 'lead', mousseBotId: 'design', channel: 'exec', about: '' }] }))
    offers = can_t
    expect(one()).toMatchObject({ digest: shown.digest, lines: shown.lines })
    await setups.approve({ setupId: shown.setupId, digest: shown.digest })
    expect((await settled()).state).toBe('done')
    expect(did).toEqual(['checkin'])
  })

  it('the bot that makes the Group gets what its card said, also when more works by the yes or after it', async () => {
    offers = can_t
    const { digest } = await setups.propose('lead', plan())
    expect(words()).toContain('it can propose changes to this Group')
    expect(words()).not.toMatch(/every channel you can read|gets work|It decides/)
    offers = can
    expect(one().digest).toBe(digest)
    expect((await agree()).state).toBe('done')
    expect(given.map(({ reads }) => reads)).toEqual([false])
  })

  it('and where it can read, the card says so and the yes covers it', async () => {
    offers = can
    await setups.propose('lead', plan())
    expect(words()).toContain('it reads every channel you can read')
    await agree()
    expect(given.map(({ reads }) => reads)).toEqual([true])
  })

  it.each<[string, boolean]>([['by the yes', false], ['after a restart, in a setup from before it was told apart', true]])(
    'giving work to other channels is in no yes from while no bot could, when it is switched on %s', async (_, older) => {
      offers = can
      const { setupId, digest } = await setups.propose('lead', plan())
      expect(words()).toContain('It can’t give work to your bots in other channels')
      expect(words()).not.toContain('It decides which of your bots')
      if (older) {
        const store = new SetupStore(root, 'p1', () => vault)
        store.save({ ...store.load(world.account!)[0]!, offers: { reads: true, sums: true } })
        start()
      }
      offers = { reads: true, sums: true, work: true }
      expect(one().digest).toBe(digest)
      await setups.approve({ setupId, digest })
      expect((await settled()).state).toBe('done')
      expect(given).toMatchObject([{ reads: true, work: false }])
    })

  it('and is on the card and in the yes only when it works as the card is written', async () => {
    offers = { reads: false, sums: false, work: true }
    await setups.propose('lead', plan())
    expect(words()).toContain('It decides which of your bots in other channels gets work')
    expect(words()).toContain('It reads its own channel only')
    await agree()
    expect(given).toMatchObject([{ reads: false, work: true }])
  })
})

/**
 * The bot that made a Group reads every channel only after its owner's yes to a card of its own. Inputs: support that is
 * missing, goes or comes back before and after the yes and the step, a say that ended, another owner or sign-in, a card that
 * is open or agreed to by then, a lost answer, a restart, another bot and a second proposal.
 */
describe('the later card for reading every channel', () => {
  const can: SetupOffers = { reads: true, sums: false, work: false }
  const can_t: SetupOffers = { reads: false, sums: false, work: false }
  const LEAD = hex(300)
  const every = (more: Record<string, unknown> = {}) => plan({ group: { groupId: GROUP }, channels: [{ key: 'all', name: 'general', general: true }], bots: [], sections: { access: { everyChannel: true } }, ...more })
  const step = { account: 'acc', groupId: GROUP, memberId: ME, botId: LEAD, mousseBotId: 'lead', opId: 'made' }
  let folder: string, kept: GroupCreators
  /** Whether it works right before the grant. */
  let works: () => boolean
  /** The grant is kept and its answer lost. */
  let lose: boolean
  const idle = async () => { for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve)) }
  const words = () => one().lines.flatMap((part) => part.lines.map((line) => line.text)).join('\n')
  const reads = async () => (await kept.check(GROUP, LEAD))?.reads
  /** Agreed to, and stopped by a lost connection before its first step. Then Mousse ends. */
  async function agreedAndClosed() {
    await setups.propose('lead', every())
    world.before = (method) => { if (method === 'groups.watch') throw no('unavailable') }
    expect((await agree()).state).toBe('running')
    await setups.stop()
    world.before = () => undefined
  }

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'mousse-setup-creators-'))
    lose = false
    works = () => {
      if (!offers) throw no('unavailable')
      return offers.reads
    }
    world.exists = true
    world.bots.push({ botId: LEAD, mousseBotId: 'lead', channelId: GENERAL, to: [], ownerMemberId: ME } as never)
    kept = new GroupCreators({
      profileId: 'p1', root: folder, codec: () => vault, owner: () => world.account, groups: world.groups as never, changed: () => undefined,
      personal: (_group, botId) => world.bots.find((bot) => bot.botId === botId)?.mousseBotId, reading: async () => works()
    })
    kept.give(step, () => true)
    creators = kept
    sections = setupSections({ access: createChannelAccessSection({
      groups: world.groups as never, reads: { approve: async () => undefined, carriedOut: () => false },
      creators: {
        made: (...at) => kept.made(...at),
        giveReads: async (...at) => {
          await kept.giveReads(...at)
          if (lose) { lose = false; throw no('unavailable') }
        },
        carriedOut: (...at) => kept.carriedOut(...at)
      }
    }) })
    offers = can
    start()
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true }))

  it.each([['the private chat', undefined], ['inside the Group', { groupId: GROUP, by: LEAD, still: () => true }]])('asked from %s, is given by the yes alone, to reading alone, and is not asked again', async (_, from) => {
    start().ready()
    await idle()
    expect(await reads()).toBeUndefined()
    await setups.propose('lead', every(), from)
    expect(words()).toContain('it reads every channel you can read')
    expect(words()).not.toMatch(/gives? work|summar/i)
    expect(await reads()).toBeUndefined()
    expect((await agree()).state).toBe('done')
    expect(await reads()).toBe(true)
    expect(await kept.toGiveWork(GROUP, LEAD)).toBeUndefined()
    expect(kept.shown(GROUP).creator).not.toHaveProperty('work')
    await expect(setups.propose('lead', every(), from)).rejects.toThrow('already')
  })

  it.each([['only another Group', false], ['this bot’s say', true]])('a change of %s while its owner’s yes is checked: a clear no alone ends the card', async (_, own) => {
    await setups.propose('lead', every())
    const OTHER = hex(77)
    let once = true
    world.before = (method) => {
      if (method !== 'groups.info' || !once) return
      once = false
      if (own) kept.end({ groupId: GROUP, account: 'acc', botId: LEAD })
      else kept.give({ ...step, groupId: OTHER, opId: 'elsewhere' }, () => true)
    }
    const { setupId, digest } = one()
    if (own) {
      await expect(setups.approve({ setupId, digest })).rejects.toMatchObject({ code: 'access_denied' })
      expect(one().state).toBe('ended')
      return
    }
    await setups.approve({ setupId, digest })
    await vi.waitFor(() => expect(one().state).toBe('done'))
    expect(await reads()).toBe(true)
  })

  it('can’t be had by another bot, in a new Group, or where it doesn’t work or that isn’t known', async () => {
    await expect(setups.propose('design', every())).rejects.toThrow('Only the bot that made this Group')
    await expect(setups.propose('lead', every({ group: { name: 'New' }, channels: [{ key: 'all', name: 'all' }] }))).rejects.toThrow('once the Group is there')
    for (offers of [can_t, undefined]) await expect(setups.propose('lead', every())).rejects.toThrow('Leave out reads and everyChannel')
    expect(setups.list('lead')).toEqual([])
  })

  it('agreed to before a start at which the client is not ready: it waits, and then needs no second yes', async () => {
    await agreedAndClosed()
    offers = undefined
    start().ready()
    await idle()
    expect(one().state).toBe('running')
    expect(await reads()).toBeUndefined()
    offers = can
    setups.ready()
    await idle()
    expect(one().state).toBe('done')
    expect(await reads()).toBe(true)
  })

  it('what stopped working after the yes is not given, also not by itself once it works again', async () => {
    await agreedAndClosed()
    offers = can_t
    start().ready()
    await idle()
    expect(one().state).toBe('stopped')
    expect(words()).toContain('Left out: the bot that made this Group')
    offers = can
    start().ready()
    await idle()
    expect(await reads()).toBeUndefined()
  })

  it('what stopped working right before the grant is not given, and Try again of the same card can', async () => {
    works = () => false
    await setups.propose('lead', every())
    const { digest, state } = await agree()
    expect(state).toBe('stopped')
    expect(await reads()).toBeUndefined()
    works = () => true
    expect(one().digest).toBe(digest)
    expect((await agree()).state).toBe('done')
    expect(await reads()).toBe(true)
  })

  it('once given it stays given while it doesn’t work, says so, and works again with no new yes', async () => {
    await setups.propose('lead', every())
    const { digest } = await agree()
    offers = can_t
    start()
    expect(one()).toMatchObject({ state: 'done', digest })
    expect(words()).toContain('doesn’t read other channels right now')
    expect(words()).not.toContain('Left out')
    expect(await reads()).toBe(true)
    offers = can
    expect(words()).not.toContain('right now')
  })

  const undo = () => { world.role = 'owner'; world.account = 'acc' }
  it.each<[string, () => void]>([
    ['its say was ended', () => kept.end({ groupId: GROUP, account: 'acc', botId: LEAD })],
    ['somebody else owns the Group', () => { world.role = 'admin' }],
    ['another account is signed in', () => { world.account = 'other' }]
  ])('a card from before gives nothing once %s', async (_, change) => {
    const { setupId, digest } = await setups.propose('lead', every())
    change()
    await expect(setups.approve({ setupId, digest })).rejects.toBeInstanceOf(DomainRpcError)
    await expect(setups.propose('lead', every())).rejects.toThrow()
    undo()
    // For another account it was never there. Otherwise that card is over.
    expect(one().state).toBe(_.startsWith('another') ? 'proposed' : 'ended')
    expect(kept.shown(GROUP).creator ?? {}).not.toHaveProperty('reads')
  })

  it.each<[string, () => void]>([
    ['its say was ended', () => kept.end({ groupId: GROUP, account: 'acc', botId: LEAD })],
    ['somebody else owns the Group', () => { world.role = 'admin' }],
    ['another account is signed in', () => { world.account = 'other' }]
  ])('one that was agreed to gives nothing once %s', async (_, change) => {
    await agreedAndClosed()
    change()
    start().ready()
    await idle()
    undo()
    expect(one().state).toBe(_.startsWith('another') ? 'running' : 'stopped')
    expect(kept.shown(GROUP).creator ?? {}).not.toHaveProperty('reads')
  })

  it.each([['not yet', false], ['too', true]])('of two cards that overlap one gives it, once, and the other ends: the second was agreed to %s', async (_, both) => {
    const state = (setupId: string) => setups.list('lead').find((one) => one.setupId === setupId)!.state
    const first = await setups.propose('lead', every())
    world.before = (method) => { if (method === 'groups.watch') throw no('unavailable') }
    await setups.approve(first)
    await idle()
    const second = await setups.propose('lead', every())
    if (both) await setups.approve(second)
    await idle()
    expect(await reads()).toBeUndefined()
    const { version } = (await kept.check(GROUP, LEAD))!
    world.before = () => undefined
    setups.ready()
    await idle()
    expect(state(first.setupId)).toBe('done')
    if (!both) await expect(setups.approve(second)).rejects.toMatchObject({ code: 'access_denied' })
    expect(state(second.setupId)).toBe(both ? 'done' : 'ended')
    expect(await kept.check(GROUP, LEAD)).toMatchObject({ reads: true, version: version + 1 })
  })

  it('given right before Mousse ended, it is shown as given at a start where it doesn’t work', async () => {
    lose = true
    await setups.propose('lead', every())
    const { digest } = await agree()
    await setups.stop()
    offers = can_t
    start().ready()
    await idle()
    expect(one()).toMatchObject({ state: 'done', digest })
    expect(words()).not.toContain('Left out')
    expect(words()).toContain('doesn’t read other channels right now')
    expect(await reads()).toBe(true)
  })

  it.each([false, true])('a lost answer and a restart give it once, and bring back nothing that was ended meanwhile: %s', async (ended) => {
    lose = true
    await setups.propose('lead', every())
    await agree()
    const { version } = (await kept.check(GROUP, LEAD))!
    await setups.stop()
    if (ended) kept.end({ groupId: GROUP, account: 'acc', botId: LEAD })
    start().ready()
    await idle()
    expect(one().state).toBe('done')
    expect(await kept.check(GROUP, LEAD)).toEqual(ended ? undefined : expect.objectContaining({ version, reads: true }))
    expect(kept.shown(GROUP).creator !== undefined).toBe(!ended)
  })
})

describe('changes to a Group', () => {
  const scout = { key: 'scout', make: { name: 'Scout', instanceId: 'claude', model: 'small' }, channel: 'exec', about: 'Looks things up.' }

  it.each(['', 'groups.responders.save', 'groups.rights.save'])('makes one new bot of that Group, which only its owner can ask, also when the answer to %s is lost', async (method) => {
    const shown = await setups.propose('lead', plan({ bots: [scout] }))
    expect(JSON.stringify(shown.lines)).toContain('Scout: a new bot of this Group alone. It answers in #exec with Small, on your account. Only you can ask it.')
    let lose = !!method
    world.after = (m) => { if (m === method && lose) { lose = false; throw no('unavailable') } }
    await agree()
    setups.ready()
    expect((await settled()).state).toBe('done')
    expect(world.writes.filter((m) => m === 'groups.responders.save')).toHaveLength(1)
    expect([...world.askers.values()]).toEqual([[{ kind: 'person', memberId: ME }]])
  })

  it('makes no second bot when the Group changed right after the first was made', async () => {
    await setups.propose('lead', plan({ bots: [scout] }))
    let once = true
    world.after = (m) => { if (m === 'groups.responders.save' && once) { once = false; throw no('stale_revision') } }
    await agree()
    setups.ready()
    expect((await settled()).state).toBe('done')
    expect(world.bots).toHaveLength(1)
  })

  it.each([
    ['a model that can’t be used', { ...scout, make: { ...scout.make, model: 'huge' } }],
    ['a bot that is both', { ...scout, mousseBotId: 'lead' }],
    ['a bot that is neither', { key: 'x', channel: 'exec', about: '' }]
  ])('refuses %s', async (_what, bot) => {
    await expect(setups.propose('lead', plan({ bots: [bot] }))).rejects.toThrow()
  })

  const settings = { membersCanInvite: true, posting: [{ channel: 'design', adminsOnly: true }] }
  it.each(['', 'groups.permissions', 'groups.channels.posting'])('sets what the card said, leaves the rest, and sends nothing twice when the answer to %s is lost', async (method) => {
    sections = setupSections({ settings: createSettingsSection({ groups: world.groups as never }) })
    start()
    const shown = await setups.propose('lead', plan({ bots: [], sections: { settings } }))
    expect(shown.lines.at(-1)!.lines).toEqual([{ text: 'Members can invite people.', grants: true }, { text: 'Only the owner and admins can write in #design.' }])
    let lose = !!method
    world.after = (m) => { if (m === method && lose) { lose = false; throw no('unavailable') } }
    await agree()
    setups.ready()
    expect((await settled()).state).toBe('done')
    expect(world.members).toEqual({ membersCanAddChannels: true, membersCanInvite: true })
    expect([...world.adminsOnly]).toEqual([world.channels.find((c) => c.name === 'design')!.channelId])
    expect(world.writes.filter((m) => m === 'groups.permissions' || m === 'groups.channels.posting')).toEqual(['groups.permissions', 'groups.channels.posting'])
  })

  it('needs a yes of its own each time: one that was given covers no later plan', async () => {
    await setups.propose('lead', plan({ bots: [] }))
    const { digest } = await agree()
    const next = await setups.propose('lead', plan({ group: { groupId: GROUP }, channels: [{ key: 'new', name: 'new' }], bots: [] }))
    await expect(setups.approve({ setupId: next.setupId, digest })).rejects.toMatchObject({ code: 'setup_changed' })
    expect(world.channels).toHaveLength(3)
  })
})

describe('the other parts', () => {
  const part = (id: string, ran: string[], fail?: () => unknown): GroupSetupSection<{ words: string }> => ({
    id, title: id, schema: {},
    read: (value) => {
      const words = (value as { words?: unknown }).words
      if (typeof words !== 'string') throw new Error('words must be text')
      return { words }
    },
    lines: ({ words }, at) => [{ text: `${at.bot('lead')}: ${words}`, grants: true }],
    steps: () => [{ id: 'only', text: id, run: async (at) => {
      await fail?.()
      ran.push(`${id} ${at.botId('lead') === world.bots[0]!.botId} ${at.channelId('exec') === world.channels[1]!.channelId} ${at.memberId === ME} ${at.opId}`)
    } }]
  })

  it('run after the bots, in order, with real IDs, and the same operation ID when repeated', async () => {
    const ran: string[] = [], ids: string[] = []
    let lose = true
    const late = part('checkins', ran)
    const steps = late.steps
    late.steps = (value, at) => steps(value, at).map((step) => ({ ...step, run: async (run) => {
      ids.push(run.opId)
      if (lose) { lose = false; throw no('cannot_check') }
      await step.run(run)
    } }))
    sections = setupSections({ checkins: late, access: part('access', ran) })
    start()
    await setups.propose('lead', plan({ sections: { checkins: { words: 'daily' }, access: { words: 'all' } } }))
    await agree()
    setups.ready()
    expect((await settled()).state).toBe('done')
    expect(ran.map((line) => line.split(' ').slice(0, 4).join(' '))).toEqual(['access true true true', 'checkins true true true'])
    expect(new Set(ids).size).toBe(1)
    expect(ids).toHaveLength(2)
  })

  // As a plan that an earlier Mousse kept with who reports to whom.
  it('stop a setup under way, and end a proposed one, once this Mousse no longer has one of them', async () => {
    const ran: string[] = []
    const old = [part('reporting', ran, () => { throw no('unavailable') })]
    sections = old
    start()
    await setups.propose('lead', plan({ sections: { reporting: { words: 'lines' } } }))
    await agree()
    expect(one().state).toBe('running')
    const made = [...world.writes]
    await setups.stop(true)
    sections = []
    start().ready()
    expect(await settled()).toMatchObject({ state: 'stopped', digest: '', steps: [] })
    await expect(setups.approve({ setupId: one().setupId, digest: '' })).rejects.toThrow()
    expect([world.writes, ran]).toEqual([made, []])

    await setups.stop(true)
    sections = old
    start()
    const { setupId, digest } = await setups.propose('lead', plan({ group: { name: 'Next' }, sections: { reporting: { words: 'lines' } } }))
    await setups.stop(true)
    sections = []
    start()
    expect(setups.list('lead').find((setup) => setup.setupId === setupId)?.state).toBe('ended')
    await expect(setups.approve({ setupId, digest })).rejects.toThrow()
    expect(world.writes).toEqual(made)
  })

  it('leave handoffs out while they are off', () => {
    expect(SECTIONS_OFF.has('handoffs')).toBe(true)
    expect(setupSections({ handoffs: part('handoffs', []) })).toEqual([])
    expect(setupSections({ handoffs: part('handoffs', []) }, new Set())).toHaveLength(1)
  })
})

describe('who can answer', () => {
  it('needs the system’s check for a yes, and none for a no', () => {
    expect(GROUP_CONSENT_METHODS.has('groups.setup.approve')).toBe(true)
    expect(needsSystemConsent('groups.setup.approve', {})).toBe(true)
    expect(needsSystemConsent('groups.setup.end', {})).toBe(false)
  })

  const context = (connection: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({
    connection: { id: 'w', capabilities: new Set([CHAT_CAPABILITY]), clientType: 'gui', binding: { profileId: 'p1', epoch: 1 }, ...connection }, ...more
  }) as unknown as HandlerContext

  it.each([
    ['a command line', context({ clientType: 'cli' })],
    ['another computer', context({ bridgeCaller: { node: 'n' } })],
    ['an agent’s thread', context({}, { routedAgent: {} })]
  ])('refuses %s', async (_who, other) => {
    const domains = new DomainHandlerRegistry()
    registerSetups(domains, async () => setups, new LargeReplies())
    const { setupId, digest } = await setups.propose('lead', plan())
    for (const [method, params] of [['list', { mousseBotId: 'lead' }], ['approve', { setupId, digest }], ['end', { setupId }]] as const)
      await expect(domains.dispatch(other, 'groups.setup.' + method, params)).rejects.toMatchObject({ code: 'access_denied' })
    expect(one().state).toBe('proposed')
    await expect(domains.dispatch(context(), 'groups.setup.approve', { setupId })).rejects.toMatchObject({ code: 'invalid_params' })
    await domains.dispatch(context(), 'groups.setup.end', { setupId })
    expect(one().state).toBe('ended')
  })
})
