import { afterEach, expect, it } from 'vitest'
import { botFixture, createBot, start, type BotFixture, startSubagent, subagentRuns } from './botFixture'
let f: BotFixture
afterEach(() => f?.close())

async function newWork() {
  f = botFixture()
  const { botId } = await createBot(f, { name: 'Reader', reply: 'Hello.' })
  await f.bots.service.chatSend({ botId, text: 'Read models', clientRequestId: 'chat' })
  const chat = f.store.laneActivations(botId, 'chat', ['running'])[0]!
  const work = await f.bots.tools.work.start(botId, chat.id, {
    title: 'Models',
    brief: 'Read models',
    key: 'work'
  })
  f.store.putOverlay(work.workId, 'secrets', { tool: 'secrets' })
  return { botId, workId: work.workId }
}
it('withholds the service ledger from a subagent of work', async () => {
  const { workId } = await newWork()
  const parent = await start(f, workId)
  expect(parent.prepared.authority.secretFetch).toBeTypeOf('function')
  await parent.prepared.authority.subagents!.start({ title: 'Look', brief: 'Read models' })
  expect((await startSubagent(f, subagentRuns(f, workId)[0]!)).prepared.authority.secretFetch).toBeUndefined()
})
