import { expect, it } from 'vitest'
import { BOT_CHANGELOG } from '../../src/mms/bots/changelog'
import { BOT_TOOLS } from '../../src/mms/run/mcp/appTools/bots'
it('tells the model that a fixed line may be set in any turn, for work the owner authorized', () => {
  const say = JSON.stringify(BOT_TOOLS.find(tool => tool.name === 'bot_schedule_add'))
  expect(say).not.toMatch(/say.*only.*owner.*(?:message|tap)|only.*owner.*(?:message|tap).*say/i)
  expect(say).toMatch(/say.*authorized/i)
  // A bot that learned the old rule (entry 14) is told it changed, in an entry newer than that one.
  const told = BOT_CHANGELOG.find(row => row.id > 14 && /say/.test(row.text) && /any turn/i.test(row.text))
  expect(told).toBeDefined()
})
