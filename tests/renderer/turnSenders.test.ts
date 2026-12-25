import { expect, it } from 'vitest'
import type { ChatMessage } from '../../src/shared/types'
import { mousseToUIMessages } from '../../src/renderer/chat/adapters/mousseToUI'

const said = (id: string, turnId: string | undefined, steered?: true): ChatMessage => ({
  id,
  role: 'user',
  content: `words of ${id}`,
  timestamp: '2026-12-01T00:00:00.000Z',
  ...(turnId ? { turnId } : {}),
  ...(steered ? { steered } : {})
})

it('marks the message that started a turn by the turn, one that joined it by its own id, and nothing else', () => {
  const ravi = { device: 'Tower', person: 'Ravi' }
  const phone = { device: 'Phone' }
  const shown = mousseToUIMessages([said('first', 'run-1'), said('joined', 'run-1', true), said('mine', 'run-1', true), said('second', 'run-2')], { 'run-1': ravi, joined: phone })
  expect(shown.map((message) => [message.id, (message.metadata as { sentFrom?: unknown } | undefined)?.sentFrom])).toEqual([
    ['first', ravi],
    ['joined', phone],
    ['mine', undefined],
    ['second', undefined]
  ])
})
