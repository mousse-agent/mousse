/** The owner's bots on their other computers, as "Add your bot" lists them. */
import { expect, it } from 'vitest'
import type { BotSummary } from '../../src/shared/bots/personal/chat'
import { botsElsewhere, elsewhereWords } from '../../src/renderer/components/groups/groupBotsElsewhere'

const A = 'nod_aaaaaaaaaaaaaaaaaaaaaaaaaa'
const B = 'nod_bbbbbbbbbbbbbbbbbbbbbbbbbb'
const C = 'nod_cccccccccccccccccccccccccc'
const bot = (id: string, name: string, lives?: BotSummary['lives']) => ({ id, name, look: {}, lives }) as unknown as BotSummary

it('lists only other computers’ bots not in the Group yet, each computer together, and says which computer is offline', () => {
  const rows = botsElsewhere([
    bot('mine', 'Scout'),
    bot(`${B}:b1`, 'Scout', { node: B, name: 'Laptop' }),
    bot(`${A}:a1`, 'Helper', { node: A, name: 'Desk', offline: true }),
    bot(`${A}:a2`, 'In already', { node: A, name: 'Desk' }),
    bot(`${C}:c1`, 'Clerk', { node: C, name: 'Studio' })
  ], ['a2'])
  expect(rows.map((r) => [r.mousseBotId, r.computer, r.state])).toEqual([
    ['a1', 'Desk', 'offline'],
    ['b1', 'Laptop', 'ready'],
    ['c1', 'Studio', 'ready']
  ])
  expect(rows.map(elsewhereWords)).toEqual(['Desk is offline', 'On Laptop', 'On Studio'])
})

it('tells two computers with the same name apart by the start of their ID', () => {
  const rows = botsElsewhere([
    bot(`${A}:a1`, 'One', { node: A, name: 'Laptop' }),
    bot(`${B}:b1`, 'Two', { node: B, name: 'laptop' })
  ])
  expect(rows.map((r) => r.computer)).toEqual(['Laptop (aaaaaa)', 'laptop (bbbbbb)'])
})
