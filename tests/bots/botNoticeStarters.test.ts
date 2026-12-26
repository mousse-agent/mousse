import { afterEach, beforeEach, expect, it } from 'vitest'
import type { JobThreadView } from '../../src/mms/bots/jobs'
import { botFixture, createBot, finish, flush, start, type BotFixture } from './botFixture'

/**
 * What waits for the bot is somebody's: a turn that takes several waiting notices takes only one person's, so a turn is
 * never partly another's, and ending one person's work (`revokePerson`) leaves everybody else's alone.
 */

const PHONE = `nod_${'7'.repeat(26)}`

let f: BotFixture
let botId: string
const threads = new Map<string, JobThreadView>()

beforeEach(async () => {
  threads.clear()
  f = botFixture()
  f.host.jobThread = (threadId) => threads.get(threadId)
  botId = (await createBot(f, { reply: 'Hello.' })).botId
  await f.bots.reconcileOnStartup()
})
afterEach(() => f.close())

/** A chat turn a message started: from the phone, or (none) from this computer's window. */
async function chatTurn(text: string, id: string, node?: string) {
  await f.bots.service.chatSend({ botId, text, clientRequestId: id, ...(node ? { from: { node } } : {}) })
  const activation = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  return { activation, turn: await start(f, activation.id) }
}

async function handOff(threadId: string, id: string, node?: string) {
  const { activation, turn } = await chatTurn('Fix the login page in Web.', id, node)
  f.bots.openJob(botId, activation.id, { threadId, title: 'Fix the login page', project: 'Web', sent: 'Fix the login redirect in Web.' })
  threads.set(threadId, { status: 'running', title: 'Fix the login page' })
  await finish(f, turn.payload, 'completed', { text: 'Started a thread for it.' })
}

it('waiting notices of different people never run in one turn; those of the same one still do, and none is dropped', async () => {
  await handOff('tP', 'p1', PHONE)
  await handOff('tL', 'd1')
  const busy = await chatTurn('Meanwhile, sort my threads.', 'd2')
  const say = (threadId: string, requestKey: string) => f.bots.threadMessage(botId, threadId, { message: `Which branch? (${requestKey})`, title: 'Fix the login page', requestKey })
  await say('tL', 'k1')
  await say('tP', 'k2')
  await say('tP', 'k3')
  const fromL = f.store.activationByKey('threadmsg:tL:k1')!
  const [fromP, alsoP] = [f.store.activationByKey('threadmsg:tP:k2')!, f.store.activationByKey('threadmsg:tP:k3')!]
  expect([fromL, fromP, alsoP].map((row) => row.trigger.starter)).toEqual(['local', PHONE, PHONE])
  await finish(f, busy.turn.payload, 'completed', { text: 'Sorted.' })
  await flush()
  // This computer's thread's message starts first, on its own.
  const local = await start(f, fromL.id)
  expect(f.store.dispatch(fromL.id, 1)!.prompt.merged ?? []).toEqual([])
  expect(f.store.dispatch(fromL.id, 1)!.prompt.text).not.toContain('(k2)')
  await finish(f, local.payload, 'completed', { text: 'Main.' })
  await flush()
  expect(f.store.activation(fromP.id)!.status).not.toBe('merged')
  const phone = await start(f, fromP.id)
  expect(f.store.dispatch(fromP.id, 1)!.prompt.merged).toEqual([alsoP.id])
  expect(f.store.dispatch(fromP.id, 1)!.prompt.text).toContain('(k3)')
  await finish(f, phone.payload, 'completed', { text: 'Main, both.' })
})
