import { expect, it } from 'vitest'
import { fixture, commitment } from './fixture'

it('does not reuse a question after an identical edit with another revision', async () => {
  const { work, answer, oneShot } = fixture()
  const prompt = work.prompt
  work.prompt = fence => {
    const { profile, question } = prompt(fence)
    return { profile, question: { ...question, version: '2' } }
  }
  expect(await answer()).toMatchObject({ do: 'refuse' })
  expect(oneShot).not.toHaveBeenCalled()
})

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
  snapshot.request.slip.question = commitment
  expect(await answer()).toEqual({ do: 'done' })
  expect(publish).toHaveBeenCalledTimes(1)
})
