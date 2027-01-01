import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { GroupCreators } from '../../../src/mms/groups/creator/GroupCreators'
import { registerCreators } from '../../../src/mms/groups/creator/registerCreators'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { osVault } from './sealedFolder'

/**
 * Who has the owner's say in a Group: the bot that made it, for as long as the owner lets it, and nobody else. Inputs:
 * other bots, a Group that changed hands, a bot that left or is another one now, an end before, during and after a check,
 * a repeated setup step, a restart, another account and a file that can't be read.
 */
const hex = (n: number) => n.toString(16).padStart(32, '0')
const [GROUP, OTHER, ME, LEAD, DESIGN] = [1, 2, 10, 20, 21].map(hex) as [string, string, string, string, string]
const vault = osVault()
let root: string, account: string | undefined, info: any, personal: string | undefined, during: () => void, creators: GroupCreators

const start = () => (creators = new GroupCreators({
  profileId: 'p1', root, codec: () => vault, owner: () => account, changed: () => undefined,
  personal: (_group, botId) => (botId === LEAD ? personal : 'design'),
  groups: { call: async () => { const now = structuredClone(info); during(); return now } }
}))
const step = { account: 'acc', groupId: GROUP, memberId: ME, botId: LEAD, mousseBotId: 'lead', opId: 'step' }
const yes = () => true

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mousse-creators-'))
  account = 'acc'
  personal = 'lead'
  during = () => undefined
  info = { groupId: GROUP, role: 'owner', myMemberId: ME, bots: [LEAD, DESIGN].map((botId) => ({ botId, ownerMemberId: ME })) }
  start()
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

it('is the bot that made the Group, also after a restart, and no other bot or Group', async () => {
  creators.give(step, yes)
  expect((await start().check(GROUP, LEAD))!.still()).toBe(true)
  expect(await creators.check(GROUP, DESIGN)).toBeUndefined()
  info.groupId = OTHER
  expect(await creators.check(OTHER, LEAD)).toBeUndefined()
})

it('keeps whether its owner’s yes covered reading, and one from before that was kept did not', async () => {
  creators.give({ ...step, reads: true }, yes)
  expect(await start().check(GROUP, LEAD)).toMatchObject({ reads: true })
  expect(creators.shown(GROUP).creator).toMatchObject({ reads: true })
  rmSync(root, { recursive: true, force: true })
  start().give(step, yes)
  expect((await creators.check(GROUP, LEAD))!.reads).toBeUndefined()
  expect(creators.shown(GROUP).creator).not.toHaveProperty('reads')
})

it('may give work to other channels only with a yes that said so, and only while it has its say', async () => {
  // As a record was kept before the two were told apart, and as one is that only speaks of reading.
  for (const more of [{}, { reads: true }]) {
    rmSync(root, { recursive: true, force: true })
    start().give({ ...step, ...more }, yes)
    expect(await creators.check(GROUP, LEAD)).toBeDefined()
    expect(await creators.toGiveWork(GROUP, LEAD)).toBeUndefined()
    expect(creators.shown(GROUP).creator).not.toHaveProperty('work')
  }
  rmSync(root, { recursive: true, force: true })
  start().give({ ...step, work: true }, yes)
  const proof = (await start().toGiveWork(GROUP, LEAD))!
  expect([proof.work, proof.reads, proof.still()]).toEqual([true, undefined, true])
  expect(await creators.toGiveWork(GROUP, DESIGN)).toBeUndefined()
  creators.end({ groupId: GROUP, account: 'acc', botId: LEAD })
  expect(proof.still()).toBe(false)
  expect(await creators.toGiveWork(GROUP, LEAD)).toBeUndefined()
})

it.each([
  ['its owner no longer owns the Group', () => { info.role = 'admin' }],
  ['its owner is somebody else there', () => { info.myMemberId = hex(11) }],
  ['the bot left', () => { info.bots.shift() }],
  ['the bot is somebody else’s', () => { info.bots[0].ownerMemberId = hex(11) }],
  ['the bot is inactive', () => { info.bots[0].inactive = true }],
  ['another bot runs under its ID', () => { personal = 'stranger' }],
  ['another account is signed in', () => { account = 'other' }]
])('has no say once %s', async (_why, change) => {
  creators.give(step, yes)
  change()
  expect(await creators.check(GROUP, LEAD)).toBeUndefined()
})

it('ends at once, for a check under way and one that was a yes, and a repeated step does not bring it back', async () => {
  creators.give(step, yes)
  const proof = (await creators.check(GROUP, LEAD))!
  during = () => { during = () => undefined; creators.end({ groupId: GROUP, account: 'acc', botId: LEAD }) }
  expect(await creators.check(GROUP, LEAD)).toBeUndefined()
  expect(proof.still()).toBe(false)
  start().give(step, yes)
  expect(() => creators.give({ ...step, opId: 'another' }, yes)).toThrow()
  expect(await creators.check(GROUP, LEAD)).toBeUndefined()
  expect(creators.shown(GROUP)).toEqual({ account: 'acc' })
})

it('is given only while the owner’s yes stands, and only ended by who saw it', () => {
  expect(() => creators.give(step, () => false)).toThrow()
  expect(() => creators.give({ ...step, account: 'other' }, yes)).toThrow()
  expect(readdirSync(root)).toEqual([])
  creators.give(step, yes)
  expect(() => creators.end({ groupId: GROUP, account: 'acc', botId: DESIGN })).toThrow()
  expect(() => creators.end({ groupId: GROUP, account: 'other', botId: LEAD })).toThrow()
  expect(creators.shown(GROUP).creator?.botId).toBe(LEAD)
})

it('is nobody while it can’t be read, and can be ended for good even then', async () => {
  creators.give(step, yes)
  writeFileSync(join(root, readdirSync(root)[0]!), 'damaged')
  await expect(creators.check(GROUP, LEAD)).rejects.toMatchObject({ code: 'storage_unavailable' })
  expect(creators.shown(GROUP)).toEqual({ account: 'acc', unreadable: true })
  creators.end({ groupId: GROUP, account: 'acc' })
  expect(() => creators.give(step, yes)).toThrow()
  expect(await creators.check(GROUP, LEAD)).toBeUndefined()
})

it('is seen and ended by a local window alone', async () => {
  creators.give(step, yes)
  const domains = new DomainHandlerRegistry()
  registerCreators(domains, async () => creators)
  const context = (connection: Record<string, unknown> = {}, more = {}) => ({
    connection: { clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]), binding: { profileId: 'p1', epoch: 1 }, ...connection }, ...more
  }) as unknown as HandlerContext
  const input = { groupId: GROUP, account: 'acc', botId: LEAD }
  for (const other of [context({ clientType: 'cli' }), context({ bridgeCaller: { node: 'n' } }), context({}, { routedAgent: true })])
    await expect(domains.dispatch(other, 'groups.creator.end', input)).rejects.toMatchObject({ code: 'access_denied' })
  await domains.dispatch(context(), 'groups.creator.end', input)
  expect(creators.shown(GROUP).creator).toBeUndefined()
})
