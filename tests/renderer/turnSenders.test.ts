import { expect, it } from 'vitest'
import { turnSendersFrom } from '../../src/renderer/hooks/useTurnSenders'

it('reads an unexpected answer about who sent a turn as no senders', () => {
  expect(turnSendersFrom(undefined)).toEqual({})
  expect(turnSendersFrom({ runs: { x: { node: 'nod_build', name: '' }, y: null as never } })).toEqual({})
})
