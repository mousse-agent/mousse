/**
 * What a Group's server is told to hold the owner's bots to. Inputs: a server or client too old for it, a lost answer, a
 * restart, a change made offline, one that comes while another is sent, the owner's other computer that narrows or widens
 * in between, a server that lost a limit, more bots than one request takes, another sign-in and answers out of shape.
 * The server is a class in this file, with the rules agreed for mousse-spaces: it never widens by itself, counts a version
 * for each change, and answers a repeated operation with its first result.
 */
import { beforeEach, expect, it, vi } from 'vitest'
import { ReportingOnServer } from '../../../src/mms/groups/reporting/ReportingOnServer'
import type { KeptOnServer } from '../../../src/mms/groups/reporting/reportingStore'
import { DomainRpcError } from '../../../src/mms/protocol/domainRegistry'
import type { ReportingLimits } from '../../../src/shared/groupReporting'

const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, ME, ANN, A, B, C, HERS] = [1, 10, 11, 20, 21, 22, 23].map(hex) as [string, string, string, string, string, string, string]
const no = (code: string) => new DomainRpcError(code, code)
const OPS = ['groups.bots.limits.read', 'groups.bots.limits.set']

class FakeServer {
  version = 0
  limits: ReportingLimits = {}
  listed = [...OPS, 'groups.features']
  methods = [...OPS]
  bots = new Map([[A, ME], [B, ME], [C, ME], [HERS, ANN]])
  /** Their device was revoked, which is for good. The server keeps their limits, and tells nobody of them any more. */
  inactive = new Set<string>()
  sets: { botId: string; mayAsk: string[] }[][] = []
  private done = new Map<string, { input: string; version: string }>()
  before: (op: string) => unknown = () => undefined
  /** After it was done: a throw here loses the answer. */
  after: (op: string) => unknown = () => undefined

  /** As another of the owner's computers sets it. */
  elsewhere(limits: ReportingLimits) {
    Object.assign(this.limits, limits)
    this.version++
  }
  readonly groups = {
    listed: async () => this.listed,
    call: async () => ({ groupId: GROUP, myMemberId: ME, bots: [...this.bots].map(([botId, ownerMemberId]) => ({ botId, ownerMemberId, ...(this.inactive.has(botId) ? { inactive: true } : {}) })) }),
    managed: async (op: string, input: any) => {
      await this.before(op)
      const answer = structuredClone(this.answer(op, input))
      await this.after(op)
      return answer
    }
  }
  private answer(op: string, input: any) {
    if (op === 'groups.features') return { methods: this.methods }
    if (op === OPS[0]) return { groupId: GROUP, version: String(this.version), bots: Object.entries(this.limits).filter(([botId]) => !this.inactive.has(botId)).map(([botId, mayAsk]) => ({ botId, mayAsk })) }
    const { opId, ...rest } = input
    const kept = this.done.get(opId)
    if (kept) {
      if (kept.input !== JSON.stringify(rest)) throw no('id_conflict')
      return { groupId: GROUP, version: kept.version }
    }
    if (input.expectedVersion !== String(this.version)) throw no('stale_revision')
    // One signed command of 16 KiB.
    if (input.bots.length > 64 || input.bots.reduce((sum: number, bot: { mayAsk: string[] }) => sum + 1 + bot.mayAsk.length, 0) > 900) throw no('limit')
    if (input.bots.some((bot: { botId: string }) => this.bots.get(bot.botId) !== ME || this.inactive.has(bot.botId))) throw no('access_denied')
    this.sets.push(input.bots)
    this.elsewhere(Object.fromEntries(input.bots.map((bot: { botId: string; mayAsk: string[] }) => [bot.botId, bot.mayAsk])))
    this.done.set(opId, { input: JSON.stringify(rest), version: String(this.version) })
    return { groupId: GROUP, version: String(this.version) }
  }
}

let server: FakeServer
let account: string | undefined
let wanted: { version: number; limits: ReportingLimits }
let disk: Map<string, string>
let changed: number
/** The bot that made the Group and has its owner's say. */
let creator: () => string | undefined
const start = () => new ReportingOnServer({
  groups: server.groups as never, profileId: 'p1', owner: () => account, wanted: () => structuredClone(wanted), changed: () => void changed++, creator: async () => creator(),
  store: {
    loadServer: (who, groupId) => { const text = disk.get(who + groupId); return text === undefined ? undefined : (JSON.parse(text) as KeptOnServer) },
    saveServer: (kept) => void disk.set(kept.account + kept.groupId, JSON.stringify(kept))
  }
})
/** The owner approves, or removes: the lines are kept, and then this is told. */
const approve = async (it: ReportingOnServer, limits: ReportingLimits) => {
  wanted = { version: wanted.version + 1, limits }
  it.approved(GROUP)
  await it.refresh(GROUP)
}
beforeEach(() => {
  server = new FakeServer()
  account = 'me'
  wanted = { version: 0, limits: {} }
  disk = new Map()
  changed = 0
  creator = () => undefined
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
})

it('tells the server once what was approved, and then what was removed', async () => {
  const it = start()
  await approve(it, { [A]: [B, C], [B]: [A] })
  expect(server.limits).toEqual({ [A]: [B, C], [B]: [A] })
  expect(it.state(GROUP)).toBeUndefined()
  await it.refresh(GROUP)
  await start().refresh(GROUP)
  expect(server.sets).toHaveLength(1)
  await approve(it, { [A]: [], [B]: [] })
  expect(server.limits).toEqual({ [A]: [], [B]: [] })
  expect(it.limits(GROUP)).toEqual({ [A]: [], [B]: [] })
})

it.each<[string, () => void]>([
  ['the client', () => void (server.listed = ['groups.features'])],
  ['the server', () => void (server.methods = [])]
])('says that %s is too old, and tells it once it is not', async (_, old) => {
  old()
  const it = start()
  await approve(it, { [A]: [] })
  expect(it.state(GROUP)).toBe('older')
  expect(server.sets).toEqual([])
  Object.assign(server, { listed: [...OPS, 'groups.features'], methods: OPS })
  await it.refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [] })
})

it('sends a removal made offline after a restart, also when Mousse stopped before it was noted', async () => {
  await approve(start(), { [A]: [B] })
  server.before = () => { throw no('offline') }
  const it = start()
  await approve(it, { [A]: [] })
  expect(it.state(GROUP)).toBe('waiting')
  server.before = () => undefined
  await start().refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [] })
  // Only the lines were kept.
  await approve(start(), { [A]: [B] })
  wanted = { version: wanted.version + 1, limits: { [A]: [] } }
  await start().refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [] })
})

it('never puts back what another computer took away after its answer was lost', async () => {
  const first = start()
  await approve(first, { [A]: [] })
  server.after = (op) => { if (op === OPS[1]) throw no('timeout') }
  await approve(first, { [A]: [B] })
  expect(server.limits).toEqual({ [A]: [B] })
  server.elsewhere({ [A]: [] })
  server.after = () => undefined
  const again = start()
  await again.refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [] })
  expect(again.limits(GROUP)).toEqual({ [A]: [] })
  expect(again.state(GROUP)).toBeUndefined()
})

it('widens only from what the owner had before them', async () => {
  const it = start()
  await approve(it, { [A]: [B] })
  // Narrowed elsewhere, which this computer did not hear before the owner approved more.
  server.elsewhere({ [A]: [] })
  await approve(it, { [A]: [B, C] })
  expect(server.limits).toEqual({ [A]: [] })
  await approve(it, { [A]: [B, C] })
  expect(server.limits).toEqual({ [A]: [B, C] })
})

it('leaves a later approval of another computer as it is', async () => {
  const it = start()
  await approve(it, { [A]: [B] })
  server.elsewhere({ [A]: [B, C] })
  await it.refresh(GROUP)
  await start().refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [B, C] })
  expect(changed).toBeGreaterThan(0)
})

it('sends the removal that comes while an approval is on its way', async () => {
  const it = start()
  let late: Promise<void> | undefined
  server.after = (op) => {
    if (op !== OPS[1] || late) return
    late = approve(it, { [A]: [] })
  }
  await approve(it, { [A]: [B] })
  await late
  expect(server.limits).toEqual({ [A]: [] })
  expect(it.state(GROUP)).toBeUndefined()
})

it('sets no limit for the bot that made the Group, and the one of its seat once that ended, also offline and after a restart', async () => {
  creator = () => A
  const it = start()
  await approve(it, { [A]: [B], [B]: [A] })
  expect(server.limits).toEqual({ [B]: [A] })
  expect(it.state(GROUP)).toBeUndefined()
  expect(JSON.stringify(server.sets)).not.toContain(`"botId":"${A}"`)
  // Its owner ends it while the Group can't be reached.
  server.before = () => { throw no('offline') }
  creator = () => undefined
  it.ended(GROUP)
  await it.refresh(GROUP)
  expect(it.state(GROUP)).toBe('waiting')
  expect(server.limits).toEqual({ [B]: [A] })
  server.before = () => undefined
  const again = start()
  expect(again.state(GROUP)).toBe('waiting')
  await again.refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [B], [B]: [A] })
  expect(again.state(GROUP)).toBeUndefined()
})

it('sets the limit after a restart that lost the note of the end, and widens nothing by an end', async () => {
  creator = () => A
  await approve(start(), { [A]: [B], [B]: [A] })
  server.elsewhere({ [B]: [] })
  creator = () => undefined
  await start().refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [B], [B]: [] })
  const it = start()
  it.ended(GROUP)
  await it.refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [B], [B]: [] })
})

it('sends nothing while it can not be told who made the Group', async () => {
  creator = () => { throw no('cannot_check') }
  const it = start()
  await approve(it, { [A]: [B] })
  expect(server.sets).toEqual([])
  expect(it.state(GROUP)).toBe('waiting')
  creator = () => undefined
  await it.refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [B] })
})

it('tells a server that lost a limit again, and nobody else’s bot or one that is gone', async () => {
  const it = start()
  server.bots.delete(C)
  await approve(it, { [A]: [B, C], [C]: [A], [HERS]: [] })
  expect(server.limits).toEqual({ [A]: [B] })
  server.limits = {}
  server.version = 0
  await it.refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [B] })
})

it('widens every bot of one approval, also when it takes several requests', async () => {
  const many = Array.from({ length: 150 }, (_, i) => hex(1000 + i))
  for (const bot of many) server.bots.set(bot, ME)
  const all = (mayAsk: string[]) => Object.fromEntries(many.map((bot) => [bot, mayAsk]))
  const it = start()
  await approve(it, all([]))
  await approve(it, all([A]))
  expect(server.limits).toEqual(all([A]))
  expect(server.sets.map((bots) => bots.length)).toEqual([64, 64, 22, 64, 64, 22])
})

it('leaves out a bot that is off for good, sets the others, and does not wait for it', async () => {
  const it = start()
  await approve(it, { [A]: [B, C], [B]: [A], [C]: [A] })
  // The device of A is revoked, and then its owner takes all the lines away.
  server.inactive.add(A)
  await approve(it, { [A]: [], [B]: [], [C]: [] })
  expect(server.sets.at(-1)!.map(({ botId }) => botId).sort()).toEqual([B, C])
  expect(it.limits(GROUP)).toEqual({ [B]: [], [C]: [] })
  expect(it.state(GROUP)).toBeUndefined()
  // The server's own row stays wide. It starts nobody for a bot that is off, and no bot that was off is ever on again.
  expect(server.limits[A]).toEqual([B, C])
  const again = start()
  await again.refresh(GROUP)
  expect(server.sets).toHaveLength(2)
  expect(again.state(GROUP)).toBeUndefined()
})

it('goes on after a refusal: a bot that was removed as its limit was sent keeps no other one from its own', async () => {
  const it = start()
  server.before = (op) => { if (op === OPS[1]) server.inactive.add(B) }
  await approve(it, { [A]: [C], [B]: [A] })
  await it.refresh(GROUP)
  expect(server.limits).toEqual({ [A]: [C] })
  expect(it.state(GROUP)).toBeUndefined()
})

it('tells long lists in requests that each fit, and all others when one list never does', async () => {
  const many = Array.from({ length: 700 }, (_, i) => hex(1000 + i))
  for (const bot of many) server.bots.set(bot, ME)
  const it = start()
  await approve(it, { [A]: many, [B]: many, [C]: many.slice(0, 5) })
  expect(server.limits[A]).toHaveLength(700)
  expect(server.limits[B]).toHaveLength(700)
  expect(server.limits[C]).toHaveLength(5)
  const more = Array.from({ length: 1000 }, (_, i) => hex(3000 + i))
  for (const bot of more) server.bots.set(bot, ME)
  await approve(it, { [A]: more, [B]: [], [C]: [] })
  expect([server.limits[B], server.limits[C]]).toEqual([[], []])
  expect(it.state(GROUP)).toBe('waiting')
})

it('keeps nothing of an answer for another sign-in, or one it does not know', async () => {
  const it = start()
  wanted = { version: 1, limits: { [A]: [] } }
  server.after = () => void (account = 'other')
  await it.refresh(GROUP)
  expect(disk.size).toBe(0)
  account = 'me'
  server.after = () => undefined
  const { managed } = server.groups
  for (const wrong of [{}, { version: 5, bots: [] }, { version: '1', bots: [{ botId: A }] }, { version: '1', bots: [{ botId: A, mayAsk: ['x'] }] }]) {
    server.groups.managed = async (op, input) => (op === OPS[0] ? { groupId: GROUP, ...wrong } : managed(op, input)) as never
    await it.refresh(GROUP)
  }
  expect(server.sets).toEqual([])
  expect(it.limits(GROUP)).toBeUndefined()
})
