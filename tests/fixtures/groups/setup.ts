import type { GroupSetup } from '../../../src/shared/groupSetup'

/** A made-up Group setup as its owner's card shows it: `ask`, `stopped` halfway, or `waits` for the Group there. */
export function sampleSetup(state: 'ask' | 'stopped' | 'waits'): GroupSetup {
  const step = (id: string, text: string, done: boolean) => ({ id, text, state: done ? 'done' as const : 'waiting' as const })
  const stopped = state !== 'ask'
  return {
    setupId: '1'.repeat(32), mousseBotId: 'atlas', botName: 'Atlas', state: state === 'waits' ? 'running' : stopped ? 'stopped' : 'proposed', ...(state === 'waits' ? { waits: true as const } : {}), digest: '2'.repeat(64),
    groupName: 'Launch team', createdAt: 0,
    lines: [
      { title: 'Group', lines: [{ text: 'Make the Group “Launch team” on Mousse Plus. You own it.' }] },
      { title: 'Channels', lines: ['exec', 'design', 'growth'].map((name) => ({ text: `#${name}: new. Only you read it, unless this card says otherwise.` })) },
      { title: 'Bots', lines: [
        { text: 'Atlas joins #exec and answers there. Only you can ask it.', grants: true },
        { text: 'What it is told it is for there: Keeps the launch on track.' },
        { text: 'Iris joins #design and answers there. Only you can ask it.', grants: true },
        { text: 'What it is told it is for there: Leads design.' }
      ] }
    ],
    steps: [
      step('group', 'Make the Group Launch team', stopped),
      step('channel:exec', 'Make #exec', stopped),
      step('channel:design', 'Make #design', stopped),
      step('channel:growth', 'Make #growth', stopped),
      stopped
        ? { id: 'bot:atlas', text: 'Add Atlas to #exec', ...(state === 'waits' ? { state: 'uncertain' as const, reason: 'unavailable' } : { state: 'refused' as const, reason: 'bot_cannot_answer' }) }
        : step('bot:atlas', 'Add Atlas to #exec', false),
      step('bot:iris', 'Add Iris to #design', false)
    ]
  }
}
