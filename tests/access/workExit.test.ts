/**
 * The way out by itself (`src/mms/access/workExit.ts`), with nobody before it who asks too: work that may not leave
 * reaches no method of a client below it, and this computer's own reaches each. The clients here have every method their
 * ports know, so one added to a port is asked for here, and tried.
 */
import { describe, expect, it, vi } from 'vitest'
import { ONLY_HERE, type StarterAccess } from '../../src/mms/access/AccessGate'
import { workExit, type WorkClients } from '../../src/mms/access/workExit'
import type { OtherComputersBotsPort } from '../../src/mms/protocol/otherComputersBotsPort'
import type { RemoteComputersPort } from '../../src/mms/protocol/remoteComputersPort'
import { commonStarter, devicesOf, type Starter } from '../../src/shared/access'
import type { NodeId } from '../../src/shared/net'

const SAM = `nod_${'5'.repeat(26)}` as NodeId
/** Has Full here, but nothing every computer knows it by. */
const OLD = `nod_${'7'.repeat(26)}` as NodeId
/** Has Full here. */
const PC = `nod_${'8'.repeat(26)}` as NodeId
const MAC = `nod_${'6'.repeat(26)}`

const computers: Required<RemoteComputersPort> = {
  computers: vi.fn(), self: vi.fn(), outgoing: vi.fn(), placeOf: vi.fn(), locate: vi.fn(), versions: vi.fn(), call: vi.fn(),
  takesAgentMark: vi.fn(), matchProject: vi.fn(), projectCandidates: vi.fn()
}
const bots: Required<OtherComputersBotsPort> = {
  list: vi.fn(() => ({ bots: [{ node: MAC, name: 'Beta' }], computers: [{ node: MAC }] }) as never),
  computerName: vi.fn(), computerVersion: vi.fn(), stays: vi.fn(), send: vi.fn(), news: vi.fn(), threadMessage: vi.fn()
}
const carry = vi.fn()
/** What says a computer's name, or why it is out of reach: nothing of the other computer is asked or told. */
const NAMES = new Set(['computerName', 'computerVersion', 'stays'])

const access: StarterAccess = { ...ONLY_HERE, mayLeave: (starter) => devicesOf(starter).every((node) => node !== SAM) }
/** What the clients of the last piece of work name to another computer. */
let names: () => readonly string[] = () => []
const exit = workExit((startedFrom) => {
  names = startedFrom
  return { computers, bots, carry } as unknown as WorkClients
}, access, { identityOf: (node) => (node === OLD ? undefined : `id of ${node.at(-1)}`), nameOf: (node) => (node === OLD ? 'LAPTOP' : 'PC') })

type Way = [name: string, below: unknown, go: (starter: Starter) => unknown]
const over = <T extends object>(what: string, client: T, of: (starter: Starter) => T): Way[] =>
  Object.keys(client).map((key) => [`${what}.${key}`, client[key as keyof T], (starter) => (of(starter)[key as keyof T] as (node: string) => unknown)(MAC)])
const WAYS: Way[] = [
  ...over('computers', computers, (starter) => exit.forStarter(starter).computers as Required<RemoteComputersPort>),
  ...over('bots', bots, (starter) => exit.forStarter(starter).bots as Required<OtherComputersBotsPort>).filter(([name]) => name !== 'bots.list' && !NAMES.has(name.slice('bots.'.length))),
  ['carry', carry, (starter) => exit.forStarter(starter).carry({} as never)]
]

describe('the way out', () => {
  it.each(WAYS)('%s: only for work that may leave', async (_name, below, go) => {
    for (const [starter, words] of [
      [SAM, 'no longer has Full on this computer'],
      [commonStarter([PC, SAM]), 'no longer has Full on this computer'],
      [OLD, "can't be told that this work came from LAPTOP"],
      ['unknown', "can't tell which device this work came from"]
    ] as const) {
      const refused = await (async () => go(starter))().then(() => undefined, (error: Error & { code: string }) => error)
      expect(refused).toMatchObject({ code: 'stays_here', message: expect.stringContaining(words) })
    }
    expect(below).not.toHaveBeenCalled()
    for (const starter of ['local', PC] as const) await go(starter)
    expect(below).toHaveBeenCalledTimes(2)
  })

  it('work that leaves names each device it came from, asked when the call is made', () => {
    exit.forStarter('local')
    expect(names()).toEqual([])
    exit.forStarter(commonStarter(['local', PC]))
    expect(names()).toEqual(['id of 8'])
    exit.forStarter(SAM)
    expect(() => names()).toThrow('Nothing was sent.')
    expect([exit.namesOf(PC), exit.namesOf(SAM), exit.namesOf('unknown')]).toEqual([['id of 8'], undefined, undefined])
  })

  it('the bots there are listed only to work that may reach them, and the refusal is known before the send', () => {
    const [theirs, mine] = [exit.forStarter(SAM).bots, exit.forStarter('local').bots]
    expect(theirs.list()).toEqual({ bots: [], computers: [] })
    expect(mine.list().bots).toHaveLength(1)
    expect([theirs.stays!(MAC)?.code, mine.stays!(MAC)]).toEqual(['stays_here', undefined])
  })
})
