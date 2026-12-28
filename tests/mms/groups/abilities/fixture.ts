import { vi } from 'vitest'
import { answerGroup, type AnswerWork, type Snapshot } from '../../../../src/mms/groups/abilities/execute'
import { questionDigest } from '../../../../src/mms/groups/abilities/execute'

export const call = { ability: 'free_busy' as const, resource: 'calendar', input: { start: 0, end: 100 } }
export const question = 'When are you free?'
const message = { messageId: 'message', version: '1', text: question }
export const commitment = questionDigest('g', 'pat', message)
export function fixture() {
  const snapshot: Snapshot = {
    localBot: 'bot',
    request: {
      verified: true, session: 'group', audienceVersion: 1, steps: [],
      slip: { id: 'req', group: 'g', asker: 'pat', bot: 'bot', place: 'room', question: commitment },
      read: [{ id: commitment, wordsBy: 'pat', readers: 'everyone', from: [], group: 'g', place: 'room' }]
    },
    state: {
      current: true, group: 'g', groupOwner: 'ana', now: 100, rightsVersion: 'r1', sourceVersion: 's1',
      members: ['ana', 'pat', 'sam', 'kim'].map(stay => ({ stay, memberId: stay })), roles: [],
      places: [{ id: 'room', kind: 'private', members: ['pat'], bots: ['bot'], version: 1 }],
      bots: [{ id: 'bot', owner: 'sam', operators: ['sam'], paused: false }],
      abilities: [
        { bot: 'bot', id: 'answer', version: 1, kind: 'answer' },
        { bot: 'bot', id: 'free_busy', version: 1, kind: 'read', passable: true },
        { bot: 'bot', id: 'create_event', version: 1, kind: 'act', external: 'send', passable: true }
      ],
      rights: ['answer', 'free_busy', 'create_event'].map(ability => ({
        id: 'grant-' + ability, version: 1, ability, bot: 'bot', abilityVersion: 1, groupOwner: 'ana',
        scope: ['calendar'], to: [{ person: 'pat', stay: 'pat' }]
      }))
    }
  }
  const profile = {
    instanceId: 'account', model: 'chosen', name: 'Scout', about: 'Help with meetings', skills: [{ text: 'Use UTC' }],
    instructions: 'SECRET', files: ['SECRET'], memory: 'SECRET'
  }
  const busy = vi.fn(async () => [{ start: 10, end: 50, title: 'SECRET' }])
  const oneShot = vi.fn<AnswerWork['harness']['oneShot']>(async () => ({ text: 'Busy until 50' }))
  const publish = vi.fn<AnswerWork['publish']>(async () => {})
  const work: AnswerWork = {
    async current() { return snapshot }, prompt: () => ({ question: message, profile }), harness: { oneShot }, busy, publish, record: vi.fn()
  }
  const signal = new AbortController().signal
  return { work, busy, oneShot, publish, snapshot, signal, answer: () => answerGroup(work, 'req', signal, call) }
}
