/**
 * What a real profile does for Groups by itself: the profile has a chat profile and a bot that an earlier version bound
 * to a Group bot, and is signed in to Plus. Watched where it leaves the service: the chat client's requests, and the
 * Plus routes asked of the networking helper.
 *
 * Inputs: a start with a bound bot, a sign-in, Plus saying that Groups changed, another computer saying it, a
 * sign-out with an account's Groups here, and a Group's server that is off at first.
 */
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

/** Every request the chat client was sent, whoever started it. */
const client = vi.hoisted(() => ({ asked: [] as string[], silent: undefined as string | undefined, off: true, start: undefined as unknown as () => unknown }))
vi.mock('../../../src/mms/groups/pipe', async (original) => ({
  ...(await original<typeof import('../../../src/mms/groups/pipe')>()),
  groupClientInstalled: () => true,
  spawnGroupClient: () => client.start()
}))
import { MousseConfigStore } from '../../../src/mms/config/MousseConfigStore'
import { MmsProfileServices } from '../../../src/mms/MmsProfileServices'
import { ProviderAuthService } from '../../../src/mms/providers/ProviderAuthService'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'

const hex = (n: number) => n.toString(16).padStart(32, '0')
const ACCOUNT = 'ana@example.com'
const BINDINGS = JSON.stringify({ v: 1, bindings: [{ groupId: hex(0xa1), botId: hex(0xb1), mousseBotId: 'scout', allowed: [hex(0xe1)] }] })

client.start = () => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    kill: () => child.emit('close'),
    stdin: new Writable({
      write(bytes: Buffer, _encoding, done) {
        const { id, op, input } = JSON.parse(bytes.subarray(5).toString()) as { id: number; op: string; input: { version?: number; abilities?: string[] } }
        client.asked.push(op)
        done()
        const reply = op === 'hello'
          ? { result: { version: input.version, ...(input.abilities ? { abilities: input.abilities } : {}), capabilities: ['groups.list', 'groups.info', 'groups.channels.info', 'groups.open', 'groups.send', 'groups.hosted.clear', 'groups.bots.mentions', 'groups.bots.reply', 'groups.bots.reply.status'] } }
          : op === 'groups.hosted.clear' ? { result: {} }
          : op === 'groups.list' && client.silent ? { result: { groups: [{ groupId: client.silent, name: 'Team', unreachable: 'unavailable', channels: [] }] } }
          // Back, it refuses: that is an answer too.
          : op === 'groups.info' && !client.off ? { error: 'server_update_required' } : { error: 'unavailable' }
        queueMicrotask(() => child.stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...reply }))))
      }
    })
  })
  return child
}

let home: string
const cleanup: (() => unknown)[] = []
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'groups-at-start-'))
  client.asked.length = 0
  client.silent = undefined
  client.off = true
  mkdirSync(join(home, 'groups'), { mode: 0o700 })
  writeFileSync(join(home, 'groups', 'profile.json'), JSON.stringify({ version: 1, profileId: hex(1) }))
  writeFileSync(join(home, 'groups', 'bot-bindings.json'), BINDINGS)
})
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

/** The profile, started; `plus` lists what its helper was asked of Plus's Groups. */
function start() {
  const auth = new ProviderAuthService(join(home, 'provider-auth.json'))
  const services = new MmsProfileServices(
    MousseConfigStore.loadProfile(home),
    { homeDir: home, repoRoot: home, headless: true },
    null,
    home,
    { providerAuth: auth, domains: new DomainHandlerRegistry(), installationHome: home, profileId: randomUUID() }
  )
  cleanup.push(() => auth.stop(), () => services.stop())
  const plus: string[] = []
  vi.spyOn(services.netEngine, 'currentHelper').mockReturnValue({
    request: async (op: string, fields?: { route?: string }) => {
      plus.push(`${op} ${fields?.route ?? ''}`)
      throw Object.assign(new Error('refused'), { code: 'unavailable' })
    }
  } as never)
  const engine = services.netEngine.plus as unknown as { status(reply: object): void; tellGroups(heard: object): void }
  return { services, plus, status: (reply: object) => engine.status(reply), heard: (seq: number) => engine.tellGroups({ live: true, seq }) }
}
const settled = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)) }
/** Everything that has the service look at Groups while no window asks for them. */
async function everything(profile: ReturnType<typeof start>) {
  profile.status({ state: 'connected', linked_account: ACCOUNT })
  await settled()
  profile.heard(7)
  await settled()
  vi.spyOn(profile.services.groupsMark, 'shared').mockReturnValue(true)
  expect(profile.services.groupsMovedOn('nod_other' as never)).toBe(true)
  await settled()
}

it('lists the Groups of the account by itself, answers for no bot, and leaves what was bound', async () => {
  const profile = start()
  await everything(profile)
  expect(profile.plus).toContain('plus.spaces probe')
  expect(client.asked.filter((op) => op.startsWith('groups.bots.'))).toEqual([])
  expect(readFileSync(join(home, 'groups', 'bot-bindings.json'), 'utf8')).toBe(BINDINGS)
}, 60_000)

it('tells the other computers when a bot it runs changed, and its windows when theirs did', async () => {
  const { services } = start()
  const told: unknown[] = []
  services.events.on('protocol:event', (event) => {
    const { type, data } = event as { type?: string; data?: { kind?: string; groupId?: string; node?: string } }
    if (type === 'ui.notify' && data?.kind === 'groups.bots') told.push([data.groupId, data.node])
  })
  const before = services.groupsMark.revision()
  ;(services.groupResponders as unknown as { deps: { changed(groupId: string): void } }).deps.changed(hex(0xa1))
  expect(services.groupsMark.revision()).not.toBe(before)
  expect(told.splice(0)).toEqual([[hex(0xa1), undefined]])
  // One that is not on this Mousse ID is not heard.
  expect(services.groupsMovedOn('nod_other' as never)).toBe(false)
  expect(told).toEqual([])
  vi.spyOn(services.groupsMark, 'shared').mockReturnValue(true)
  expect(services.groupsMovedOn('nod_other' as never)).toBe(true)
  expect(told).toEqual([[undefined, 'nod_other']])
}, 60_000)

it('takes the Groups of an account off this computer when it signs out', async () => {
  const journal = join(home, 'groups', 'managed.json')
  writeFileSync(journal, JSON.stringify({ v: 1, creations: {}, owner: createHash('sha256').update(ACCOUNT).digest('hex') }))
  const profile = start()
  profile.status({ state: 'connected', linked_account: ACCOUNT })
  await settled()
  expect(client.asked).not.toContain('groups.hosted.clear')
  profile.status({ state: 'unlinked' })
  await vi.waitFor(() => expect(JSON.parse(readFileSync(journal, 'utf8'))).toEqual({ v: 1, creations: {} }))
  expect(client.asked.filter((op) => op === 'groups.hosted.clear')).toHaveLength(1)
}, 60_000)

it('asks the real ledger whose words a message holds', () => {
  const { services } = start()
  // The profile's own wiring: a stand-in here once took every handoff for the owner's words.
  const { deps } = services.groupResponders as unknown as { deps: import('../../../src/mms/groups/bots/GroupResponders').GroupRespondersDeps }
  expect(deps.handoffs).toBe(services.channelHandoffs)
  expect(deps.tools).toBe(services.channelTools)
  expect(deps.handoffs!.originOf({ groupId: hex(2), messageId: hex(3), text: `Do it\n\n(Handoff ${hex(4)})` })).toEqual({ kind: 'unknown' })
})

it('has the windows list again and the bots of a Group try at once when its server is back', async () => {
  client.silent = hex(0xa1)
  const { services } = start()
  const heard: string[] = []
  services.events.on('protocol:event', (event) => {
    const { data } = event as { data?: { kind?: string; reason?: string } }
    if (data?.kind === 'groups.changed' && data.reason === 'list') heard.push('list')
  })
  vi.spyOn(services.groupResponders, 'reached').mockImplementation((groupId) => void heard.push(groupId))
  await services.groups.call('groups.list', {})
  await vi.waitFor(() => expect(client.asked).toContain('groups.info'), 5000)
  expect(heard).toEqual([])
  client.off = false
  await vi.waitFor(() => expect(heard).toEqual([hex(0xa1), 'list']), 5000)
}, 60_000)
