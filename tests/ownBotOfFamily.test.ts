/**
 * The bot that started a thread or the thread it is a subagent of (`ownBotOfFamily`): a subagent carries no
 * `startedByBot` of its own, yet its browser is that bot's to close.
 */
import { describe, expect, it } from 'vitest'
import { ownBotOfFamily } from '../src/shared/threadLineage'
import type { Thread } from '../src/shared/types'

type Row = Pick<Thread, 'id' | 'lineage' | 'startedByBot'>

const rows: Record<string, Row> = {
  started: { id: 'started', startedByBot: { botId: 'bot_1', name: 'PR bot' } },
  sub: { id: 'sub', lineage: { parentThreadId: 'started', rootThreadId: 'started', relationship: 'subagent' } as Thread['lineage'] },
  subsub: { id: 'subsub', lineage: { parentThreadId: 'sub', rootThreadId: 'started', relationship: 'subagent' } as Thread['lineage'] },
  owners: { id: 'owners' },
  ownersSub: { id: 'ownersSub', lineage: { parentThreadId: 'owners', rootThreadId: 'owners', relationship: 'subagent' } as Thread['lineage'] },
  side: { id: 'side', lineage: { parentThreadId: 'started', rootThreadId: 'started', relationship: 'side' } as Thread['lineage'] },
  elsewhere: { id: 'elsewhere', startedByBot: { botId: 'bot_9', name: 'Far bot', node: 'mac-mini' }, lineage: { parentThreadId: 'started', rootThreadId: 'started', relationship: 'subagent' } as Thread['lineage'] }
}
const threadOf = (id: string) => rows[id]

describe('ownBotOfFamily', () => {
  it('finds the bot that started the thread, or the thread a subagent sits under', () => {
    expect(ownBotOfFamily('started', threadOf)?.botId).toBe('bot_1')
    expect(ownBotOfFamily('sub', threadOf)?.botId).toBe('bot_1')
    expect(ownBotOfFamily('subsub', threadOf)?.botId).toBe('bot_1')
  })

  it('finds none for the owner\'s own threads and their subagents, a side chat under a bot\'s thread, a bot of another computer, or an unknown thread', () => {
    expect(ownBotOfFamily('side', threadOf)).toBeUndefined()
    expect(ownBotOfFamily('owners', threadOf)).toBeUndefined()
    expect(ownBotOfFamily('ownersSub', threadOf)).toBeUndefined()
    // Started by a bot of another computer: that bot decides, so the walk stops there, never reaching bot_1.
    expect(ownBotOfFamily('elsewhere', threadOf)).toBeUndefined()
    expect(ownBotOfFamily('missing', threadOf)).toBeUndefined()
  })
})
