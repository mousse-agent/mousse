import { describe, expect, it } from 'vitest'
import { chatRowAnsweredElsewhere } from '../../src/mms/bots/activation/unattended'
import type { BotActivationRow, BotDispatchRow } from '../../src/mms/bots/store/BotStore'

/** Which other chat turn's rows a chat turn's pack leaves out: the ones that turn still answers. */
describe('chatRowAnsweredElsewhere', () => {
  const rows: Record<string, Partial<BotActivationRow>> = {
    owner: { lane: 'chat', status: 'running' },
    queued: { lane: 'chat', status: 'queued' },
    merged: { lane: 'chat', status: 'queued' },
    done: { lane: 'chat', status: 'done' },
    asking: { lane: 'chat', status: 'blocked' },
    work: { lane: 'run', status: 'running' }
  }
  const store = {
    activation: (id: string) => rows[id] as BotActivationRow | undefined,
    dispatch: (id: string, n: number) => (id === 'reader' && n === 1 ? { prompt: { text: '', merged: ['merged'] } } as unknown as BotDispatchRow : undefined)
  }

  it('is true for another chat turn that is running or queued', () => {
    expect(chatRowAnsweredElsewhere(store, 'reader', 'owner')).toBe(true)
    expect(chatRowAnsweredElsewhere(store, 'reader', 'queued')).toBe(true)
  })

  it('is false for the reader itself, a notice it took in, an ended or parked turn, work, and an unknown id', () => {
    expect(chatRowAnsweredElsewhere(store, 'owner', 'owner')).toBe(false)
    expect(chatRowAnsweredElsewhere(store, 'reader', 'merged')).toBe(false)
    expect(chatRowAnsweredElsewhere(store, 'reader', 'done')).toBe(false)
    expect(chatRowAnsweredElsewhere(store, 'reader', 'asking')).toBe(false)
    expect(chatRowAnsweredElsewhere(store, 'reader', 'work')).toBe(false)
    expect(chatRowAnsweredElsewhere(store, 'reader', 'gone')).toBe(false)
  })
})
