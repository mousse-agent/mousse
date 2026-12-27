import { expect, it, vi } from 'vitest'
import { answerGroup, type AnswerWork, type Snapshot } from '../../../../src/mms/groups/abilities/execute'
import { digest } from '../../../../src/mms/groups/abilities/inputs'

export const call = { ability: 'free_busy' as const, resource: 'calendar', input: { start: 0, end: 100 } }
const question = 'When are you free?'
export function fixture() {
  const snapshot: Snapshot = {
    localBot: 'bot',
    request: {
      verified: true, session: 'group', audienceVersion: 1, steps: [],
      slip: { id: 'req', group: 'g', asker: 'pat', bot: 'bot', place: 'room', question: digest(question) },
      read: [{ id: digest(question), wordsBy: 'pat', readers: 'everyone', from: [], group: 'g', place: 'room' }]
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
    async current() { return snapshot }, prompt: () => ({ question, profile }), harness: { oneShot }, busy, publish, record: vi.fn()
  }
  const signal = new AbortController().signal
  return { work, busy, oneShot, publish, snapshot, signal, answer: () => answerGroup(work, 'req', signal, call) }
}

it('sends a fresh isolated model only approved instructions, question and minimized slots, with origins on the reply', async () => {
  const { answer, oneShot, publish } = fixture()
  expect(await answer()).toEqual({ do: 'done' })
  const [request] = oneShot.mock.calls[0]
  expect(JSON.stringify(request)).not.toContain('SECRET')
  expect(request.op).toBe('group_reply')
  expect(request.system).toContain('Use UTC')
  expect(request.sessionKey).toBeUndefined()
  expect(JSON.parse(request.prompt).availability[1]).toEqual({
    start: '1970-01-01T00:00:00.010Z', end: '1970-01-01T00:00:00.050Z', state: 'busy'
  })
  const [fence, result] = publish.mock.calls[0]
  expect(fence).toMatchObject({ audienceVersion: 1, route: { place: 'room' } })
  expect(result.item.from).toEqual([{ ability: 'free_busy', resource: 'calendar', right: 'grant-free_busy' }])
  expect(result.item.readers).toEqual(expect.arrayContaining(['pat', 'ana', 'sam']))
  expect(result.item.readers).not.toContain('kim')
})

it('does not open a restricted source before a private audience exists', async () => {
  const { snapshot, answer, busy, oneShot } = fixture()
  snapshot.state.places[0].kind = 'open'
  expect(await answer()).toMatchObject({ do: 'private' })
  expect(busy).not.toHaveBeenCalled()
  expect(oneShot).not.toHaveBeenCalled()
})

it('drops late calendar results after scope loss and late model replies after a new reader', async () => {
  const { snapshot, busy, answer, oneShot, publish } = fixture()
  busy.mockImplementationOnce(async () => {
    snapshot.state.rights[1].scope = []
    return []
  })
  expect(await answer()).toMatchObject({ do: 'refuse' })
  expect(oneShot).not.toHaveBeenCalled()
  snapshot.state.rights[1].scope = ['calendar']
  oneShot.mockImplementationOnce(async () => {
    snapshot.state.places[0].version++
    return { text: 'Late' }
  })
  expect(await answer()).toMatchObject({ do: 'refuse', code: 'readers_changed' })
  expect(publish).not.toHaveBeenCalled()
})

it('rechecks after an outage, a failed provider, owner transfer and a changed question', async () => {
  const { snapshot, busy, answer, oneShot, publish } = fixture()
  snapshot.state.current = false
  expect(await answer()).toEqual({ do: 'hold' })
  snapshot.state.current = true
  snapshot.state.groupOwner = 'kim'
  expect(await answer()).toMatchObject({ do: 'refuse' })
  expect(busy).not.toHaveBeenCalled()
  snapshot.state.groupOwner = 'ana'
  busy.mockRejectedValueOnce(new Error('SECRET'))
  expect(await answer()).toEqual({ do: 'hold' })
  oneShot.mockImplementationOnce(async () => {
    snapshot.request.slip.question = 'changed'
    return { text: 'Late' }
  })
  expect(await answer()).toEqual({ do: 'hold' })
  expect(publish).not.toHaveBeenCalled()
  snapshot.request.slip.question = digest(question)
  expect(await answer()).toEqual({ do: 'done' })
  expect(publish).toHaveBeenCalledTimes(1)
})
