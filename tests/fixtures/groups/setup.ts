import type { GroupSetup } from '../../../src/shared/groupSetup'

/** A made-up Group setup as its owner's card shows it: `ask`, or `stopped` halfway. */
export function sampleSetup(state: 'ask' | 'stopped'): GroupSetup {
  const step = (id: string, text: string, done: boolean) => ({ id, text, state: done ? 'done' as const : 'waiting' as const })
  const stopped = state === 'stopped'
  return {
    setupId: '1'.repeat(32), mousseBotId: 'atlas', botName: 'Atlas', state: stopped ? 'stopped' : 'proposed', digest: '2'.repeat(64),
    groupName: 'Launch team', createdAt: 0,
    lines: [
      { title: 'Group', lines: [{ text: 'Make the Group “Launch team” on Mousse Plus. You own it.' }] },
      { title: 'Channels', lines: ['exec', 'design', 'growth'].map((name) => ({ text: `#${name}: new. Only you read it, unless this card says otherwise.` })) },
      { title: 'Bots', lines: [
        { text: 'Atlas joins #exec and answers there. Only you can ask it.', grants: true },
        { text: 'What it is told it is for there: Keeps the company on its targets.' },
        { text: 'Iris joins #design and answers there. Only you can ask it.', grants: true },
        { text: 'What it is told it is for there: Leads design.' }
      ] },
      { title: 'Who reports to whom', lines: [
        { text: 'CEO: Atlas reports to you. Without asking you, it may give tasks to the bots that report to it.', grants: true },
        { text: 'Department: Iris reports to Atlas. It does nothing without asking.' }
      ] }
    ],
    steps: [
      step('group', 'Make the Group Launch team', stopped),
      step('channel:exec', 'Make #exec', stopped),
      step('channel:design', 'Make #design', stopped),
      step('channel:growth', 'Make #growth', stopped),
      stopped
        ? { id: 'bot:atlas', text: 'Add Atlas to #exec', state: 'refused', reason: 'bot_cannot_answer' }
        : step('bot:atlas', 'Add Atlas to #exec', false),
      step('bot:iris', 'Add Iris to #design', false),
      step('reporting:lines', 'Set who reports to whom', false)
    ]
  }
}
