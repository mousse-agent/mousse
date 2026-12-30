/** What the window shows of a typed pairing code, by the order in which the helper's answers are read (#4364). */
import { expect, it } from 'vitest'
import { EngineHelper } from '../../../src/mms/netEngine/helper/connections'
import { EnginePairing } from '../../../src/mms/netEngine/pairing'

type Join = { invitation: string; needsCode: boolean; wrong?: boolean }
type Asked = { reply(): void; refuse(): void }

/** `submitCode` alone, over a join that waits for its code. Each answer is read as `AppChannel` reads it. */
function waiting(wrong = false) {
  const join: Join = { invitation: 'one', needsCode: true, wrong }
  const asked: Asked[] = []
  const pairing = {
    linkJoins: new Map([['one', join]]),
    port: { changed: () => undefined },
    helper: () => ({
      request: (_name: string, _fields: unknown, _deadline: unknown, onReply?: (reply: object) => void) =>
        new Promise((resolve, reject) => asked.push({ reply: () => { onReply?.({}); resolve({}) }, refuse: () => reject(new Error('refused')) }))
    })
  }
  const type = () => {
    const done: Promise<void> = EnginePairing.prototype.submitCode.call(pairing as never, 'one', '123456')
    done.catch(() => undefined)
    return done
  }
  /** `join.attempt_failed`, as the pairing takes it. */
  const failed = () => Object.assign(join, { needsCode: true, wrong: true })
  return { join, asked, type, failed }
}

it('keeps "that code was wrong" when it is read right behind the reply', async () => {
  const { join, asked, type, failed } = waiting()
  const done = type()
  asked[0]!.reply()
  failed()
  await done
  expect(join).toMatchObject({ needsCode: true, wrong: true })
})

it('takes the boxes away only once the code was taken', async () => {
  const { join, asked, type } = waiting(true)
  const done = type()
  expect(join).toMatchObject({ needsCode: true, wrong: true })
  asked[0]!.reply()
  expect(join).toMatchObject({ needsCode: false, wrong: false })
  await done
})

it('lets a refused code change nothing, also not what a second one did meanwhile', async () => {
  const { join, asked, type } = waiting(true)
  const [first, second] = [type(), type()]
  asked[0]!.refuse()
  asked[1]!.reply()
  await expect(first).rejects.toThrow('refused')
  await second
  expect(join).toMatchObject({ needsCode: false, wrong: false })
})

it("passes on what is to happen as a reply is read, to the helper's channel", () => {
  const passed: unknown[] = []
  const onReply = () => undefined
  EngineHelper.prototype.request.call({ channel: { request: (...args: unknown[]) => void passed.push(args) } } as never, 'join.code', { code: '1' }, undefined, onReply)
  expect(passed).toEqual([['join.code', { code: '1' }, undefined, onReply]])
})
