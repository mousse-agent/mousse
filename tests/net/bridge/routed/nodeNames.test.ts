/**
 * Node ids in text between two computers that name each other their own way (the new networking): the owner says how it
 * names computers (`ComputerNames`), and this computer translates through their helper identities (`nodeNames`). Without
 * a table (the first networking, whose ids are the same everywhere) every id passes as before. The path through two real
 * daemons is `tests/netEngine/checks/computerNamesInLinks.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import { nodeNames, parseComputerNames, type ComputerNames } from '../../../../src/shared/bridge/nodeNames'
import { outgoingMessageText, qualifyRoutedResult, type QualifyContext } from '../../../../src/shared/bridge/routedIds'
import { qualifyBotResult } from '../../../../src/mms/bridge/routed/botIds'
import { RoutedClient } from '../../../../src/mms/bridge/routed/RoutedClient'
import type { NodeId } from '../../../../src/shared/net'

// The owner (PC) and this computer (laptop) name each other, and a third computer (Mac), each their own way.
const PC_SELF = 'nod_00000000000000000000000001'
const LAPTOP_ON_PC = 'nod_00000000000000000000000002'
const MAC_ON_PC = 'nod_00000000000000000000000003'
const STRANGER_ON_PC = 'nod_00000000000000000000000004'
const LAPTOP_SELF = 'nod_00000000000000000000000005'
const PC_ON_LAPTOP = 'nod_00000000000000000000000006'
const MAC_ON_LAPTOP = 'nod_00000000000000000000000007'
const ALONE_ON_LAPTOP = 'nod_00000000000000000000000008'
const ENDPOINTS: Record<string, string> = { [PC_ON_LAPTOP]: 'ep-pc', [MAC_ON_LAPTOP]: 'ep-mac', [ALONE_ON_LAPTOP]: 'ep-alone' }

const table: ComputerNames = {
  self: PC_SELF,
  you: LAPTOP_ON_PC,
  peers: { [LAPTOP_ON_PC]: 'ep-laptop', [MAC_ON_PC]: 'ep-mac', [STRANGER_ON_PC]: 'ep-stranger' }
}
const here = {
  endpointOf: (node: string) => ENDPOINTS[node],
  nodeOfEndpoint: (endpoint: string) =>
    endpoint === 'ep-laptop' ? ('self' as const) : Object.keys(ENDPOINTS).find((node) => ENDPOINTS[node] === endpoint)
}
const named = (missed?: () => void): QualifyContext => ({
  node: PC_ON_LAPTOP,
  self: LAPTOP_SELF,
  names: nodeNames(PC_ON_LAPTOP, table, LAPTOP_SELF, here, missed)
})
const link = (id: string) => `mousse://thread/${id}`
const transcript = (content: string, context: QualifyContext) =>
  (qualifyRoutedResult('thread.messages', { messages: [{ id: 'm', role: 'assistant', content }] }, context) as { messages: Array<{ content: string }> }).messages[0]
    .content

describe('node ids the owner wrote, read here', () => {
  it.each([
    ['its own id: this computer’s id for it', link(`${PC_SELF}:t-1`), link(`${PC_ON_LAPTOP}:t-1`)],
    ['its id for this computer: a plain link here', link(`${LAPTOP_ON_PC}:t-2`), link('t-2')],
    ['a third computer both know: this computer’s id for it', link(`${MAC_ON_PC}:t-3`), link(`${MAC_ON_LAPTOP}:t-3`)],
    ['a computer this one does not pair with: as written', link(`${STRANGER_ON_PC}:t-4`), link(`${STRANGER_ON_PC}:t-4`)],
    ['a plain link: the owner’s thread', link('t-5'), link(`${PC_ON_LAPTOP}:t-5`)],
    ['a bot tag naming the owner', `[@Keeper](mousse://bot/${PC_SELF}:b-1)`, `[@Keeper](mousse://bot/${PC_ON_LAPTOP}:b-1)`],
    ['a reference line naming this computer', `[Mousse references]\nThread ID: ${LAPTOP_ON_PC}:t-6`, '[Mousse references]\nThread ID: t-6'],
    ['this computer’s own id, written before ids were translated: a plain link here', link(`${LAPTOP_SELF}:t-7`), link('t-7')]
  ])('%s', (_case, there, read) => {
    expect(transcript(there, named())).toBe(read)
  })

  it('translates a thread id field that names a computer', () => {
    const result = qualifyRoutedResult('subagents.list', { subagents: [{ threadId: `${LAPTOP_ON_PC}:t-7` }, { threadId: `${MAC_ON_PC}:t-8` }] }, named())
    expect(result).toEqual({ subagents: [{ threadId: 't-7' }, { threadId: `${MAC_ON_LAPTOP}:t-8` }] })
  })

  it('reads the table again for an id it lacks, not for every one', () => {
    const missed = vi.fn()
    transcript(link('nod_000000000000000000000000ff:t-9'), named(missed))
    transcript(link(`${MAC_ON_PC}:t-9`), named(missed))
    expect(missed).toHaveBeenCalledTimes(1)
  })

  it('names a bot’s links and thread ids as this computer does', () => {
    const message = { seq: 1, id: 'bm_1', at: '2026-12-14T09:00:00.000Z', author: 'bot', kind: 'text', text: `${link(`${PC_SELF}:t-a`)} ${link(`${LAPTOP_ON_PC}:t-b`)}`, chips: [] }
    const context = named()
    expect((qualifyBotResult(PC_ON_LAPTOP, message, { self: LAPTOP_SELF, names: context.names }) as { text: string }).text).toBe(
      `${link(`${PC_ON_LAPTOP}:t-a`)} ${link('t-b')}`
    )
    expect(qualifyBotResult(PC_ON_LAPTOP, { threadId: `${LAPTOP_ON_PC}:t-c` }, { self: LAPTOP_SELF, names: context.names })).toEqual({ threadId: 't-c' })
    // The owner's own message: its plain links stay this computer's, and the ids the bot's computer wrote are named back.
    const mine = { ...message, author: 'owner', text: `${link(`${LAPTOP_ON_PC}:t-d`)} ${link(`${MAC_ON_PC}:t-e`)} ${link('t-f')}` }
    expect((qualifyBotResult(PC_ON_LAPTOP, mine, { self: LAPTOP_SELF, names: context.names }) as { text: string }).text).toBe(
      `${link('t-d')} ${link(`${MAC_ON_LAPTOP}:t-e`)} ${link('t-f')}`
    )
  })
})

describe('node ids this computer writes, sent to the owner', () => {
  it.each([
    ['a plain link: the owner’s id for this computer', link('t-1'), link(`${LAPTOP_ON_PC}:t-1`)],
    ['this computer’s own id: the owner’s id for it', link(`${LAPTOP_SELF}:t-2`), link(`${LAPTOP_ON_PC}:t-2`)],
    ['this computer’s id for the owner: a plain link there', link(`${PC_ON_LAPTOP}:t-3`), link('t-3')],
    ['a third computer both know: the owner’s id for it', link(`${MAC_ON_LAPTOP}:t-4`), link(`${MAC_ON_PC}:t-4`)],
    ['a computer the owner does not pair with: as written', link(`${ALONE_ON_LAPTOP}:t-5`), link(`${ALONE_ON_LAPTOP}:t-5`)],
    ['a bot tag naming a third computer: the owner’s id for it', `[@Mac bot](mousse://bot/${MAC_ON_LAPTOP}:b-1)`, `[@Mac bot](mousse://bot/${MAC_ON_PC}:b-1)`],
    ['a reference line of this computer', '[Mousse references]\nThread ID: t-6', `[Mousse references]\nThread ID: ${LAPTOP_ON_PC}:t-6`]
  ])('%s', (_case, written, sent) => {
    expect(outgoingMessageText(written, named())).toBe(sent)
  })

  it('names the owner’s thread by the owner’s own id in the owner’s words to a bot there, the rest as above', () => {
    const text = `${link(`${PC_ON_LAPTOP}:t-7`)} ${link('t-8')} ${link(`${MAC_ON_LAPTOP}:t-9`)}`
    expect(outgoingMessageText(text, { ...named(), ownerLinksNamed: true })).toBe(
      `${link(`${PC_SELF}:t-7`)} ${link(`${LAPTOP_ON_PC}:t-8`)} ${link(`${MAC_ON_PC}:t-9`)}`
    )
  })
})

describe('without a table (ids the same on both computers)', () => {
  const plain: QualifyContext = { node: PC_ON_LAPTOP, self: LAPTOP_SELF }
  it.each([
    ['in: a link naming a computer keeps it', link(`${LAPTOP_SELF}:t-1`), link(`${LAPTOP_SELF}:t-1`)],
    ['in: a plain link names the owner', link('t-2'), link(`${PC_ON_LAPTOP}:t-2`)]
  ])('%s', (_case, there, read) => {
    expect(transcript(there, plain)).toBe(read)
  })
  it.each([
    ['out: a plain link names this computer', link('t-3'), link(`${LAPTOP_SELF}:t-3`)],
    ['out: a link naming a computer keeps it', link(`${PC_ON_LAPTOP}:t-4`), link(`${PC_ON_LAPTOP}:t-4`)]
  ])('%s', (_case, written, sent) => {
    expect(outgoingMessageText(written, plain)).toBe(sent)
  })
})

describe('what the owner says', () => {
  it('takes a table with its own id, and drops what is not one', () => {
    expect(parseComputerNames({ self: 'a', you: 'b', peers: { c: 'ep', d: 3 } })).toEqual({ self: 'a', you: 'b', peers: { c: 'ep' } })
    expect(parseComputerNames({ peers: {} })).toBeUndefined()
    expect(parseComputerNames(undefined)).toBeUndefined()
  })
})

describe('the names a routed client keeps for a computer', () => {
  it('reads them again when what it reads names a computer they lack, once in a while, and names it right now', async () => {
    // The PC pairs the Mac after this session first read its names.
    let infos = 0
    const session = {
      rpc: async (method: string) => {
        if (method !== 'net.info') throw new Error(`Not asked here: ${method}`)
        infos += 1
        return { routed: {}, names: { ...table, peers: infos === 1 ? { [LAPTOP_ON_PC]: 'ep-laptop' } : table.peers } }
      }
    }
    const client = new RoutedClient({
      session: () => session as never,
      changed: () => new Promise(() => undefined),
      computer: (node) => ({ node, name: 'PC' }),
      signal: new AbortController().signal,
      self: () => LAPTOP_SELF,
      endpoints: here
    })
    const pc = PC_ON_LAPTOP as NodeId
    const read = (text: string) => (names: QualifyContext['names']) => transcript(text, { node: PC_ON_LAPTOP, self: LAPTOP_SELF, ...(names ? { names } : {}) })
    // A call reads them first (`net.info`), as every routed call does.
    await client.namesFor(pc)
    expect(await client.withNames(pc, read(link(`${MAC_ON_PC}:t-1`)))).toBe(link(`${MAC_ON_LAPTOP}:t-1`))
    expect(infos).toBe(2)
    // A computer neither knows: as written, and not read again so soon.
    expect(await client.withNames(pc, read(link(`${'nod_' + '0'.repeat(24)}ee:t-2`)))).toBe(link(`${'nod_' + '0'.repeat(24)}ee:t-2`))
    expect(infos).toBe(2)
  })
})

describe('reading a computer’s names again', () => {
  const pc = PC_ON_LAPTOP as NodeId
  const client = (session: () => unknown) =>
    new RoutedClient({
      session: () => session() as never,
      changed: () => new Promise(() => undefined),
      computer: (node) => ({ node, name: 'PC' }),
      signal: new AbortController().signal,
      self: () => LAPTOP_SELF,
      endpoints: here
    })
  const read = (text: string) => (names: QualifyContext['names']) => transcript(text, { node: PC_ON_LAPTOP, self: LAPTOP_SELF, ...(names ? { names } : {}) })

  it('makes a second miss while a read is under way wait for it, not keep the old names', async () => {
    let infos = 0
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const session = {
      rpc: async () => {
        infos += 1
        if (infos === 1) return { routed: {}, names: { ...table, peers: { [LAPTOP_ON_PC]: 'ep-laptop' } } }
        await held
        return { routed: {}, names: table }
      }
    }
    const c = client(() => session)
    await c.namesFor(pc)
    const first = c.withNames(pc, read(link(`${MAC_ON_PC}:t-1`)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const second = c.withNames(pc, read(link(`${MAC_ON_PC}:t-2`)))
    release()
    expect(await first).toBe(link(`${MAC_ON_LAPTOP}:t-1`))
    expect(await second).toBe(link(`${MAC_ON_LAPTOP}:t-2`))
    expect(infos).toBe(2)
  })

  it('drops the names when a new session’s computer says none', async () => {
    const withNames = { rpc: async () => ({ routed: {}, names: table }) }
    const without = { rpc: async () => ({ routed: {} }) }
    let session: unknown = withNames
    const c = client(() => session)
    await c.namesFor(pc)
    expect(c.names(pc)).toBeDefined()
    // It reconnects running an older Mousse.
    session = without
    await c.namesFor(pc)
    expect(c.names(pc)).toBeUndefined()
    expect(await c.withNames(pc, read(link(`${LAPTOP_SELF}:t-3`)))).toBe(link(`${LAPTOP_SELF}:t-3`))
  })
})
