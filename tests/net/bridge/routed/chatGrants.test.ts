/**
 * Chat grants ("Allow for this chat", issue #2490 stage 2) as this computer keeps them (`ChatGrants`), on a clock of
 * the test's: a token is issued only for the window that opened the chat's grant and is held only while that grant is
 * open; it ends once, after its idle time or at its end however busy, and a token of an ended grant is held by none,
 * not even by the chat's next grant.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NodeId } from '../../../../src/shared/net'
import { ChatGrants, type ChatGrant } from '../../../../src/mms/bridge/routed/chatGrants'
import type { BotChatGrantEnd } from '../../../../src/shared/bots/personal/offers'

const MAC = 'nod_mac' as NodeId
const IDLE = 10_000
const MAX = 60_000

let grants: ChatGrants
let ended: Array<[string, BotChatGrantEnd]>
let changed: number
const name = (botId: string) => ({ botId, name: botId.toUpperCase() })

beforeEach(() => {
  vi.useFakeTimers()
  ended = []
  changed = 0
  grants = new ChatGrants({ now: () => Date.now(), changed: () => { changed += 1 }, ended: (grant: ChatGrant, reason) => ended.push([grant.botId, reason]), idleMs: IDLE, maxMs: MAX })
})
afterEach(() => {
  grants.close()
  vi.useRealTimers()
})

describe('a chat grant', () => {
  it('issues a token to its own window alone, and holds it while open only, never in the next grant', () => {
    const stream = { close: vi.fn() }
    grants.start({ node: MAC, botId: 'loki', window: 'w1', recipients: ['alpha'], stream })
    expect(grants.issueRun(MAC, 'loki', 'w2')).toBeUndefined()
    const run = grants.issueRun(MAC, 'loki', 'w1')!
    expect(grants.holds(MAC, 'loki', run)).toBeTruthy()
    expect(grants.holds(MAC, 'other', run)).toBeUndefined()
    expect(grants.view(MAC, 'loki', 'w1', name)).toMatchObject({ active: true, mine: true, recipients: [{ botId: 'alpha', name: 'ALPHA' }] })
    expect(grants.view(MAC, 'loki', 'w2', name)).not.toHaveProperty('mine')

    expect(grants.end(MAC, 'loki', 'ended')).toBe(true)
    expect(grants.end(MAC, 'loki', 'left')).toBe(false)
    expect(ended).toEqual([['loki', 'ended']])
    expect(stream.close).toHaveBeenCalledTimes(1)
    expect(grants.holds(MAC, 'loki', run)).toBeUndefined()
    expect(grants.view(MAC, 'loki', 'w1', name)).toEqual({ active: false, recipients: [], ended: 'ended' })

    grants.start({ node: MAC, botId: 'loki', window: 'w1', recipients: ['alpha'] })
    expect(grants.holds(MAC, 'loki', run)).toBeUndefined()
  })

  it('the same window allowing it again keeps its tokens; another window can only follow an end', () => {
    grants.start({ node: MAC, botId: 'loki', window: 'w1', recipients: ['alpha'] })
    const run = grants.issueRun(MAC, 'loki', 'w1')!
    grants.start({ node: MAC, botId: 'loki', window: 'w1', recipients: ['alpha', 'beta'] })
    expect(grants.holds(MAC, 'loki', run)?.recipients).toEqual(['alpha', 'beta'])
    expect(ended).toEqual([])
    grants.start({ node: MAC, botId: 'loki', window: 'w2', recipients: ['beta'] })
    expect(grants.holds(MAC, 'loki', run)).toBeUndefined()
    expect(ended).toEqual([['loki', 'ended']])
  })

  it('ends after its idle time, which a message from its window starts again, and windows are told its new end', () => {
    grants.start({ node: MAC, botId: 'loki', window: 'w1', recipients: ['alpha'] })
    vi.advanceTimersByTime(IDLE - 1_000)
    const before = changed
    grants.issueRun(MAC, 'loki', 'w1')
    expect(changed).toBe(before + 1)
    expect(Date.parse(grants.view(MAC, 'loki', 'w1', () => undefined).endsAt!)).toBe(Date.now() + IDLE)
    vi.advanceTimersByTime(IDLE - 1_000)
    expect(grants.get(MAC, 'loki')).toBeDefined()
    vi.advanceTimersByTime(1_000)
    expect(grants.get(MAC, 'loki')).toBeUndefined()
    expect(ended).toEqual([['loki', 'idle']])
  })

  it('holds nothing past its time though its timer has not run yet (a busy event loop)', () => {
    grants.start({ node: MAC, botId: 'loki', window: 'w1', recipients: ['alpha'] })
    const run = grants.issueRun(MAC, 'loki', 'w1')!
    // The clock moves on with no timer run.
    vi.setSystemTime(Date.now() + IDLE + 1)
    expect(grants.holds(MAC, 'loki', run)).toBeUndefined()
    expect(grants.issueRun(MAC, 'loki', 'w1')).toBeUndefined()
    expect(ended).toEqual([['loki', 'idle']])
    expect(grants.ends(MAC, 'loki')).toBe(1)
  })

  it('ends at its end however busy', () => {
    const grant = grants.start({ node: MAC, botId: 'loki', window: 'w1', recipients: ['alpha'] })
    for (let at = 0; at < MAX; at += IDLE / 2) {
      vi.advanceTimersByTime(IDLE / 2)
      grants.touch(grant)
    }
    expect(grants.get(MAC, 'loki')).toBeUndefined()
    expect(ended).toEqual([['loki', 'expired']])
  })

  it('every grant a match names ends, each once', () => {
    grants.start({ node: MAC, botId: 'loki', window: 'w1', recipients: ['alpha'] })
    grants.start({ node: MAC, botId: 'odin', window: 'w1', recipients: ['beta'] })
    expect(grants.endWhere((grant) => grant.recipients.includes('alpha'), 'private')).toBe(1)
    expect(grants.endWhere((grant) => grant.window === 'w1', 'closed')).toBe(1)
    expect(ended).toEqual([['loki', 'private'], ['odin', 'closed']])
    expect(changed).toBe(4)
  })
})
