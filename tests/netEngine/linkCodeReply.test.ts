/** What the window shows of a typed pairing code, when the helper's answers come right behind each other (#4364). */
import { expect, it } from 'vitest'
import { EnginePairing } from '../../src/mms/netEngine/pairing'

type Join = { invitation: string; needsCode: boolean; wrong?: boolean }

/** `submitCode` alone, over a join that waits for its code and a helper whose reply is `request`. */
function typed(request: (join: Join) => Promise<unknown>) {
  const join: Join = { invitation: 'one', needsCode: true, wrong: false }
  const shown: Join[] = []
  const pairing = {
    linkJoins: new Map([['one', join]]),
    port: { changed: () => shown.push({ ...join }) },
    helper: () => ({ request: () => request(join) })
  }
  return { join, shown, done: EnginePairing.prototype.submitCode.call(pairing as never, 'one', '123456') }
}

it('keeps "that code was wrong" when it comes in the same read as the reply', async () => {
  const { join, shown, done } = typed((waiting) => {
    const reply = Promise.resolve({})
    // As the helper's channel does: the reply only settles its request, and the event is handled at once.
    Object.assign(waiting, { needsCode: true, wrong: true })
    return reply
  })
  await done
  expect(join).toMatchObject({ needsCode: true, wrong: true })
  expect(shown.at(-1)).toMatchObject({ needsCode: true, wrong: true })
})

it('takes the boxes away while a code that was taken is checked', async () => {
  const { join, done } = typed(async () => ({}))
  await done
  expect(join).toMatchObject({ needsCode: false, wrong: false })
})

it('gives the boxes back when the code was not taken', async () => {
  const { join, shown, done } = typed(async () => { throw new Error('the helper went away') })
  await expect(done).rejects.toThrow('the helper went away')
  expect(join).toMatchObject({ needsCode: true, wrong: false })
  expect(shown.at(-1)).toMatchObject({ needsCode: true })
})
