import { afterEach, beforeEach, expect, it } from 'vitest'
import { botFixture, createBot, type BotFixture } from './botFixture'
let f: BotFixture
let botId: string
beforeEach(async () => { f = botFixture(); await f.bots.reconcileOnStartup(); ({ botId } = await createBot(f)) })
afterEach(() => f.close())

it.each(['clear', 'reset'] as const)('%s drops only that bot’s legacy receipts along with its messages', async action => {
  const other = (await createBot(f)).botId
  for (const id of [botId, other]) {
    const message = f.bots.chat.post({ botId: id, author: 'bot', kind: 'text', text: 'Legacy announcement' })
    f.bots.noteLegacyTelling({ botId: id, message })
  }
  f.store.run("INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, 'cursor:kept-thread', 'true')", botId)
  if (action === 'clear') await f.bots.clearChat(botId)
  else await f.bots.resetBot(botId)
  const receipts = f.store.all("SELECT bot_id FROM bot_memory_state WHERE key GLOB 'cursor:telling-legacy:*'")
  expect(receipts.map(row => row.bot_id)).toEqual([other])
  expect(f.store.get("SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = 'cursor:kept-thread'", botId)).toBeDefined()
})
