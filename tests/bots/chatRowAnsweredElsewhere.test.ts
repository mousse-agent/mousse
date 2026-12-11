import { describe, expect, it } from 'vitest'
import { CHAT_REPLY_WAIT_MS, chatRowAnsweredElsewhere, threadMessageTurnOfRow } from '../../src/mms/bots/activation/unattended'
import { botMessageKey, botMessageKeyOfRow, botMessageRowId } from '../../src/shared/bots/personal/botMessages'
import type { BotActivationRow, BotDispatchRow, BotMessageRow } from '../../src/mms/bots/store/BotStore'

/** Which chat rows a chat turn's pack leaves out: those another chat turn still answers. */
describe('chatRowAnsweredElsewhere', () => {
  const T = Date.parse('2026-12-09T12:00:00.000Z')
  const at = (ms: number) => new Date(T + ms).toISOString()
  const rows: Record<string, Partial<BotActivationRow>> = {
    owner: { id: 'owner', lane: 'chat', status: 'running' },
    queued: { id: 'queued', lane: 'chat', status: 'queued' },
    merged: { id: 'merged', lane: 'chat', status: 'queued' },
    replied: { id: 'replied', lane: 'chat', status: 'done', endedAt: at(-1_000) },
    replying: { id: 'replying', lane: 'chat', status: 'done', endedAt: at(-1_000) },
    gaveUp: { id: 'gaveUp', lane: 'chat', status: 'done', endedAt: at(-CHAT_REPLY_WAIT_MS) },
    asking: { id: 'asking', lane: 'chat', status: 'blocked' },
    work: { id: 'work', lane: 'run', status: 'running' },
    botmsg: { id: 'botmsg', lane: 'chat', status: 'running', idempotencyKey: botMessageKey('nod_1:bot-mouskey', 'f441d1cb-049d-5ad2-9427-67c88f7e623c') }
  }
  const store = {
    activation: (id: string) => rows[id] as BotActivationRow | undefined,
    activationByKey: (key: string) => Object.values(rows).find((row) => row.idempotencyKey === key) as BotActivationRow | undefined,
    dispatch: (id: string, n: number) => (id === 'reader' && n === 1 ? { prompt: { text: '', merged: ['merged'] } } as unknown as BotDispatchRow : undefined),
    lastMainDispatch: () => ({ n: 1 }) as BotDispatchRow,
    message: (id: string) => (id === 'bm_replied_d1' ? {} as BotMessageRow : undefined),
    now: () => at(0)
  }
  const of = (activationId: string | null, sourceKey = `bm:bm_${activationId}_x`) => chatRowAnsweredElsewhere(store, 'reader', { activationId, sourceKey })

  it("is true for another chat turn that is running or queued, or done while its reply waits for its final message", () => {
    expect(of('owner')).toBe(true)
    expect(of('queued')).toBe(true)
    expect(of('replying')).toBe(true)
  })

  it("is true for another bot's message, whose chat row carries no turn, while the turn it started runs", () => {
    expect(of(null, `bm:${botMessageRowId('nod_1:bot-mouskey', 'f441d1cb-049d-5ad2-9427-67c88f7e623c')}`)).toBe(true)
    rows.botmsg!.status = 'done'
    rows.botmsg!.endedAt = at(-CHAT_REPLY_WAIT_MS)
    expect(of(null, `bm:${botMessageRowId('nod_1:bot-mouskey', 'f441d1cb-049d-5ad2-9427-67c88f7e623c')}`)).toBe(false)
  })

  it('is false for the reader itself, a notice it took in, a posted or given-up reply, a parked turn, work, and rows of no turn', () => {
    expect(chatRowAnsweredElsewhere(store, 'owner', { activationId: 'owner', sourceKey: 'bm:x' })).toBe(false)
    expect(of('merged')).toBe(false)
    expect(of('replied')).toBe(false)
    expect(of('gaveUp')).toBe(false)
    expect(of('asking')).toBe(false)
    expect(of('work')).toBe(false)
    expect(of('gone')).toBe(false)
    expect(of(null, 'bm:bm_bottag_x')).toBe(false)
  })

  it("reads a bot message's turn key back from its chat row's id", () => {
    expect(botMessageKeyOfRow(botMessageRowId('nod_32q:bot-a813', 'aee4b01e-4dfa-426c-9317-e5915c94122f'))).toBe(botMessageKey('nod_32q:bot-a813', 'aee4b01e-4dfa-426c-9317-e5915c94122f'))
    expect(botMessageKeyOfRow('bm_act_1_d1')).toBeUndefined()
  })
})

describe('threadMessageTurnOfRow', () => {
  it("reads a thread's message's turn back from its chat row's id, whatever the thread id holds", () => {
    expect(threadMessageTurnOfRow('bm_wake_threadmsg_nod_3fwee5dnyz7w136kvbf3ra43aj:35ba8355-552e-4efd-b3ae-a03012c40fb4_act_3bc0741d-0b2b-420e-8ec6-66d044845872')).toBe('act_3bc0741d-0b2b-420e-8ec6-66d044845872')
    expect(threadMessageTurnOfRow('bm_wake_threadmsg_thread_act_1_act_2')).toBe('act_2')
    expect(threadMessageTurnOfRow('bm_wake_rem_1')).toBeUndefined()
    expect(threadMessageTurnOfRow('bm_act_1_d1')).toBeUndefined()
  })
})
