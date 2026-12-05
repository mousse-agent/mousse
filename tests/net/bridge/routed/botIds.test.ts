/**
 * How a computer names the threads in what a bot of another computer answers (`qualifyBotResult`). The bot's computer
 * names its own threads by their plain ids, and a thread its bot started on a further computer by its own id for that
 * computer, with that computer's helper identity (`computerKey`) on the new networking, whose node ids are each
 * computer's own; on the first networking a node id is the same everywhere and comes with no key.
 */
import { describe, expect, it } from 'vitest'
import { qualifyBotResult, type BotIdsHere } from '../../../../src/mms/bridge/routed/botIds'

const OWNER = 'nod_00000000000000000000000001'
const SELF = 'nod_00000000000000000000000009'
const STUDIO_ON_OWNER = 'nod_00000000000000000000000002'
const STUDIO_HERE = 'nod_00000000000000000000000003'
const ELSEWHERE = 'nod_00000000000000000000000004'
const here: BotIdsHere = {
  self: SELF,
  computerOf: (key) => (key === 'studio-key' ? STUDIO_HERE : key === 'self-key' ? 'self' : undefined)
}

// The last column: the row is marked `unreached` (shown, never opened or read).
const rows: Array<[string, Record<string, unknown>, string, boolean?]> = [
  ['a thread on the bot’s computer: qualified with it', { threadId: 'here' }, `${OWNER}:here`],
  ['a further computer this one pairs with: its id for it', { threadId: `${STUDIO_ON_OWNER}:s1`, computerKey: 'studio-key' }, `${STUDIO_HERE}:s1`],
  ['this computer, by its helper identity: its plain id', { threadId: `${STUDIO_ON_OWNER}:mine`, computerKey: 'self-key' }, 'mine'],
  ['a further computer this one does not pair with: as it came, unreached', { threadId: `${ELSEWHERE}:far`, computerKey: 'other-key' }, `${ELSEWHERE}:far`, true],
  ['first networking, a further computer: its node kept', { threadId: `${ELSEWHERE}:far` }, `${ELSEWHERE}:far`],
  ['first networking, this computer’s node: its plain id', { threadId: `${SELF}:mine` }, 'mine']
]

describe('a bot’s threads as this computer names them', () => {
  it.each(rows)('%s', (_name, thread, named, unreached = false) => {
    const out = qualifyBotResult(OWNER, { bot: { id: 'keeper', threads: [{ title: 't', ...thread }] } }, here) as { bot: { id: string; threads: Array<Record<string, unknown>> } }
    expect(out.bot.threads[0]!.threadId).toBe(named)
    expect(out.bot.threads[0]!.unreached === true).toBe(unreached)
    expect(out.bot.threads[0]).not.toHaveProperty('computerKey')
    expect(out.bot.id).toBe(`${OWNER}:keeper`)
  })

  it('marks a further computer’s thread unreached when this computer can’t look the identity up at all', () => {
    const out = qualifyBotResult(OWNER, { threads: [{ threadId: `${STUDIO_ON_OWNER}:s1`, computerKey: 'studio-key' }] }, { self: SELF }) as { threads: Array<Record<string, unknown>> }
    expect(out.threads[0]).toEqual({ threadId: `${STUDIO_ON_OWNER}:s1`, unreached: true })
  })
})
