import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MessageChanges } from '../../../src/mms/groups/messageChanges'
import { GROUP_CHANGE_HOLD_MS, type GroupChangeCalls, type GroupChangeRequest } from '../../../src/shared/groupChanges'
import type { GroupChangeResult, GroupMessage } from '../../../src/shared/groupMessages'
import { osVault } from './sealedFolder'
import { wireMessage } from '../../fixtures/groups/messages'

// What decides whether an edit, a removal or a chosen answer arrives, once, and whether the person's words stay:
// - when the connection drops or Mousse stops: before the server has it, after it has it but before its answer
// - what else waits for that message: nothing, an edit no try was made of, one that may have arrived, a removal
// - what the server says: saved, somebody was faster, the message is gone, a refusal, nothing
// - who asks: the account it was made under, another one; and the disk and the vault
const hex = (n: number) => n.toString(16).padStart(32, '0')
const G = hex(0xa1), GENERAL = hex(0xc1), ME = hex(0xe1), M = hex(1)
const MINA = 'a'.repeat(32), SAM = 'b'.repeat(32)
const codeOf = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    return (error as { code?: string }).code
  }
}
const at = (n: number, messageId = M) => ({ groupId: G, channelId: GENERAL, messageId, opId: hex(0x100 + n), createdAt: 1_790_000_000_000 + n })
const edit = (n: number, text: string, seen = '0'): GroupChangeCalls['groups.changes.make'][0] => ({ kind: 'edit', owner: MINA, input: { ...at(n), seen, text, mentions: [] } })
/** Mina asked `M`, and chooses the reply with this number. */
const choice = (n: number, reply: number | null, seen = '0'): GroupChangeCalls['groups.changes.make'][0] => ({ kind: 'answer', owner: MINA, input: { ...at(n), seen, answer: reply && { messageId: hex(reply), version: '0' } || null } })
const removal = (n: number, hold?: true): GroupChangeCalls['groups.changes.make'][0] => ({ kind: 'remove', owner: MINA, input: at(n), ...(hold ? { hold } : {}) })

/** The Group's server with one message, which keeps its first receipts and refuses to overwrite words nobody saw. */
function group() {
  const receipts = new Set<string>()
  const server = {
    /** `down`: nothing gets there. `deaf`: it gets there, and the answer does not come back. */
    way: 'good' as string,
    asked: [] as GroupChangeRequest['input'][],
    message: wireMessage({ sequence: '1', messageId: M, memberId: ME, text: 'Meet at noon' }) as GroupMessage | undefined,
    /** Any device of the writer, also this one. */
    write(text: string) {
      const { message } = server
      server.message = { ...message!, text, version: 'v' + (Number(message!.version.slice(1) || '0') + 1), edited: 1 }
    },
    remove() {
      server.message = { ...server.message!, text: '', removed: { by: ME, at: 1 } }
    },
    choose(reply: string | null) {
      const version = 'a' + (Number(server.message!.answer?.version.slice(1) || '0') + 1)
      server.message = { ...server.message!, answer: reply === null ? { version, state: 'none' } : { version, state: 'chosen', by: ME, at: 1, message: wireMessage({ sequence: '2', messageId: reply, memberId: ME, text: 'I do' }) } }
    },
    async take({ kind, input }: GroupChangeRequest, still: () => boolean): Promise<GroupChangeResult> {
      if (!still()) throw Object.assign(new Error(), { code: 'withdrawn' })
      server.asked.push(input)
      if (server.way !== 'good' && server.way !== 'deaf') throw Object.assign(new Error(), { code: server.way })
      const result = ((): GroupChangeResult => {
        if (!server.message) return { state: 'gone', messageId: M, reason: 'expired' }
        if (receipts.has(input.opId)) return { state: 'saved', message: server.message }
        if (kind === 'edit') {
          if (server.message.removed) return { state: 'gone', messageId: M, reason: 'removed' }
          if (input.seen !== server.message.version) return { state: 'changed', message: server.message }
          server.write(input.text)
        } else if (kind === 'answer') {
          if (server.message.removed) return { state: 'gone', messageId: M, reason: 'removed' }
          if (input.seen !== (server.message.answer?.version ?? '0')) return { state: 'changed', message: server.message }
          server.choose(input.answer && input.answer.messageId)
        } else if (!server.message.removed) server.remove()
        receipts.add(input.opId)
        return { state: 'saved', message: server.message }
      })()
      if (server.way === 'deaf') throw Object.assign(new Error(), { code: 'unavailable' })
      return result
    }
  }
  return server
}

let home: string
let vault: ReturnType<typeof osVault>, state: { protected: boolean }
let owner: string | undefined
let server: ReturnType<typeof group>
let runs: MessageChanges[]
const changed = vi.fn()
const folder = () => join(home, 'changes')
const files = () => {
  try {
    return readdirSync(folder())
  } catch {
    return []
  }
}
/** One run of Mousse, on this disk. */
const start = () => {
  const run = new MessageChanges(folder(), 'p', () => owner, (change, still) => server.take(change, still), changed, () => vault as never)
  runs.push(run)
  return run
}
const waiting = (run: MessageChanges) => run.list(MINA).filter((one) => one.state !== 'saved')
/** Long enough for any answer, and for no second try. */
const settled = () => vi.advanceTimersByTimeAsync(10)

beforeEach(() => {
  vi.useFakeTimers()
  home = mkdtempSync(join(tmpdir(), 'changes-'))
  state = { protected: true }
  vault = osVault('me', state)
  owner = MINA
  server = group()
  runs = []
  changed.mockClear()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  for (const run of runs) run.close()
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

it('tells every window of a change at once, and again with the message once the server has it', async () => {
  const run = start()
  run.make(edit(1, 'Meet at one'))
  expect(run.list(MINA)).toEqual([expect.objectContaining({ kind: 'edit', state: 'waiting', input: edit(1, 'Meet at one').input })])
  expect(changed).toHaveBeenCalledTimes(1)
  await settled()
  expect(run.list(MINA)).toEqual([expect.objectContaining({ state: 'saved', message: expect.objectContaining({ text: 'Meet at one', version: 'v1' }) })])
  expect(changed).toHaveBeenCalledTimes(2)
  expect(files()).toEqual([])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(run.list(MINA)).toEqual([])
})

it.each([['before the server has it', 'unavailable'], ['after it, before the answer', 'deaf']])(
  'does a removal once when the connection drops %s and Mousse is closed meanwhile, also after a newer edit elsewhere',
  async (_when, way) => {
    server.way = way
    const first = start()
    first.make(removal(1))
    await settled()
    expect(waiting(first)).toHaveLength(1)
    first.close()
    if (!server.message!.removed) server.write('Meet at two')

    server.way = 'good'
    const second = start()
    expect(waiting(second)).toHaveLength(1)
    await settled()
    expect(server.message).toMatchObject({ text: '', removed: { by: ME } })
    expect(new Set(server.asked.map((input) => JSON.stringify(input)))).toEqual(new Set([JSON.stringify(removal(1).input)]))
    expect(waiting(second)).toEqual([])
    expect(files()).toEqual([])
  }
)

it('keeps the words of an edit when another device was faster, also over a restart, until the person decides', async () => {
  server.way = 'unavailable'
  const first = start()
  first.make(edit(1, 'Meet at one'))
  await settled()
  first.close()
  server.write('Meet at two')
  server.way = 'good'
  start().list(MINA)
  await settled()
  const run = start()
  const refused = expect.objectContaining({ state: 'refused', why: 'changed', input: edit(1, 'Meet at one').input, message: expect.objectContaining({ text: 'Meet at two', version: 'v1' }) })
  expect(run.list(MINA)).toEqual([refused])
  expect(server.message!.text).toBe('Meet at two')
  // Saved again on the words that stand there now.
  run.make(edit(2, 'Meet at one, or two', 'v1'))
  await settled()
  expect(server.message!.text).toBe('Meet at one, or two')
  expect(waiting(run)).toEqual([])
  expect(files()).toEqual([])
})

it('drops a refused edit only when the person does', async () => {
  server.write('Meet at two')
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  expect(codeOf(() => run.drop({ owner: SAM, opId: at(1).opId }))).toBe('stale_revision')
  expect(waiting(run)).toHaveLength(1)
  run.drop({ owner: MINA, opId: at(1).opId })
  expect(run.list(MINA)).toEqual([])
  expect(files()).toEqual([])
})

it.each([['removed', () => server.remove()], ['expired', () => void (server.message = undefined)]])('keeps the words of an edit whose message was %s meanwhile', async (why, meanwhile) => {
  meanwhile()
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  expect(run.list(MINA)).toEqual([expect.objectContaining({ state: 'refused', why, input: edit(1, 'Meet at one').input })])
})

it('takes the same words written elsewhere for its own', async () => {
  server.write('Meet at one')
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  expect(waiting(run)).toEqual([])
})

it('sends only the last of the edits made while nothing gets through, on what the first one had in front of it', async () => {
  server.way = 'unavailable'
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  // The first may have arrived. The second was never tried, so the third takes its place.
  run.make(edit(2, 'Meet at two', 'any'))
  run.make(edit(3, 'Meet at three', 'any'))
  expect(run.list(MINA).map((one) => one.kind === 'edit' && one.input.text)).toEqual(['Meet at one', 'Meet at three'])
  server.way = 'good'
  await vi.advanceTimersByTimeAsync(5000)
  expect(server.message).toMatchObject({ text: 'Meet at three', version: 'v2' })
  expect(server.asked.at(-1)).toEqual({ ...edit(3, 'Meet at three').input, seen: 'v1' })
  expect(waiting(run)).toEqual([])
})

it('puts no edit over words that another device wrote after the one before it', async () => {
  server.way = 'deaf'
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  run.make(edit(2, 'Meet at two', 'v1'))
  server.write('Meet at nine')
  server.way = 'good'
  await vi.advanceTimersByTimeAsync(5000)
  expect(server.message!.text).toBe('Meet at nine')
  expect(run.list(MINA).filter((one) => one.state === 'refused')).toEqual([expect.objectContaining({ why: 'changed', input: expect.objectContaining({ text: 'Meet at two' }) })])
})

it('keeps the last words alone when the edit before them was refused', async () => {
  server.way = 'unavailable'
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  run.make(edit(2, 'Meet at two'))
  server.write('Meet at nine')
  server.way = 'good'
  await vi.advanceTimersByTimeAsync(5000)
  expect(run.list(MINA)).toEqual([expect.objectContaining({ state: 'refused', why: 'changed', input: expect.objectContaining({ text: 'Meet at two' }) })])
  expect(files()).toHaveLength(1)
})

it('takes back every edit that waits for a message that is removed', async () => {
  server.way = 'unavailable'
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  run.make(removal(2))
  expect(waiting(run).map((one) => one.kind)).toEqual(['remove'])
  server.way = 'good'
  await vi.advanceTimersByTimeAsync(5000)
  expect(server.message!.removed).toBeDefined()
  expect(server.asked.filter((input) => input.opId === at(1).opId)).toHaveLength(1)
})

it('waits with a removal while the window reads its files, and not for longer than it may', async () => {
  const run = start()
  run.make(removal(1, true))
  await settled()
  expect(server.asked).toEqual([])
  run.make(removal(1))
  await settled()
  expect(server.asked).toHaveLength(1)

  server = group()
  run.make(removal(2, true))
  await vi.advanceTimersByTimeAsync(GROUP_CHANGE_HOLD_MS)
  expect(server.message!.removed).toBeDefined()
})

it('goes on by itself with growing pauses, and at once when something may have changed', async () => {
  server.way = 'unavailable'
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await vi.advanceTimersByTimeAsync(60_000)
  const tries = server.asked.length
  expect(tries).toBeGreaterThan(3)
  expect(tries).toBeLessThan(9)
  await vi.advanceTimersByTimeAsync(20_000)
  server.way = 'good'
  run.wake()
  await settled()
  expect(server.message!.text).toBe('Meet at one')
})

it.each(['access_denied', 'update_required', 'invalid_request'])('gives an edit back when the Group answers %s', async (code) => {
  server.way = code
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  server.way = 'good'
  run.wake()
  await settled()
  expect(run.list(MINA)).toEqual([expect.objectContaining({ state: 'refused', why: code })])
  expect(server.asked).toHaveLength(1)
})

it('neither tells nor sends anything of another account, and goes on when its own is back', async () => {
  server.way = 'unavailable'
  const run = start()
  run.make(edit(1, 'Meet at one'))
  await settled()
  owner = SAM
  server.way = 'good'
  expect(run.list(SAM)).toEqual([])
  expect(codeOf(() => run.list(MINA))).toBe('stale_revision')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(server.asked).toHaveLength(1)
  owner = MINA
  run.wake()
  await settled()
  expect(server.message!.text).toBe('Meet at one')
})

it('is on the disk only as the OS vault encrypted it', () => {
  owner = MINA
  server.way = 'unavailable'
  const run = start()
  run.make(edit(1, 'Meet at one'))
  expect(files()).toHaveLength(1)
  const bytes = readFileSync(join(folder(), files()[0]!)).toString('latin1')
  for (const secret of ['Meet', G, GENERAL, M, MINA]) expect(bytes).not.toContain(secret)
})

it('removes a message also where nothing can be kept, and says that closing Mousse would lose it', async () => {
  state.protected = false
  server.way = 'unavailable'
  const run = start()
  run.make(removal(1))
  await settled()
  expect(run.list(MINA)).toEqual([expect.objectContaining({ kind: 'remove', state: 'waiting', unkept: true })])
  server.way = 'good'
  await vi.advanceTimersByTimeAsync(5000)
  expect(server.message!.removed).toBeDefined()
})

it('takes the same change twice, and never another one under its ID', async () => {
  const run = start()
  run.make(edit(1, 'Meet at one'))
  run.make(edit(1, 'Meet at one'))
  expect(codeOf(() => run.make(edit(1, 'Meet at two')))).toBe('id_conflict')
  await settled()
  expect(server.asked).toHaveLength(1)
})

it('sends only the last choice made while nothing gets through, and one after a choice that may have arrived names that one', async () => {
  server.way = 'unavailable'
  const run = start()
  run.make(choice(1, 2))
  await settled()
  // An edit of the question waits as well. Neither takes the place of the other.
  run.make(edit(2, 'Who has the keys?'))
  run.make(choice(3, 3, 'any'))
  run.make(choice(4, null, 'any'))
  expect(waiting(run).map((one) => one.input.opId)).toEqual([hex(0x101), hex(0x102), hex(0x104)])
  server.way = 'good'
  await vi.advanceTimersByTimeAsync(3000)
  expect(server.asked.slice(-3)).toEqual([choice(1, 2).input, edit(2, 'Who has the keys?').input, { ...choice(4, null).input, seen: 'a1' }])
  expect(server.message).toMatchObject({ text: 'Who has the keys?', answer: { version: 'a2', state: 'none' } })
  expect(waiting(run)).toEqual([])
})

it('says when another device chose first, unless it chose the same', async () => {
  const run = start()
  server.choose(hex(3))
  run.make(choice(1, 2))
  await settled()
  expect(waiting(run)).toEqual([expect.objectContaining({ kind: 'answer', state: 'refused', why: 'changed', message: expect.objectContaining({ answer: expect.objectContaining({ version: 'a1' }) }) })])
  // The next choice takes its place.
  run.make(choice(2, 2, 'a1'))
  await settled()
  expect(waiting(run)).toEqual([])
  run.make(choice(3, 2, 'a1'))
  await settled()
  expect(waiting(run)).toEqual([])
  expect(server.message!.answer!.version).toBe('a2')
})

it('lets go of a choice when its question is removed', async () => {
  server.way = 'unavailable'
  const run = start()
  run.make(choice(1, 2))
  await settled()
  run.make(removal(2))
  expect(waiting(run)).toEqual([expect.objectContaining({ kind: 'remove' })])
})
