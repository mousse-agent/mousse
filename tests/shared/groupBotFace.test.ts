import { expect, it } from 'vitest'
import { faceFromBotId } from '../../src/shared/groupBotFace'

/** Fixed for good: the phone app works the same faces out by itself, and a bot must not change its face with an update. */
it.each([
  ['00000000000000000000000000000000', 'coral', 'none'],
  ['0102ffffffffffffffffffffffffffff', 'orange', 'glasses'],
  ['070b0000000000000000000000000000', 'pink', 'hood'],
  ['080c0000000000000000000000000000', 'coral', 'none'],
  ['9c5e31aa02f7c4d8b6e0137f5a2c8e94', 'teal', 'chef_hat'],
  ['c8e0b19d4f6a2357ce810d9af43b7c26', 'coral', 'bow_tie'],
  ['ffff0000000000000000000000000000', 'pink', 'beret']
])('gives the bot %s a mouse in %s with %s', (botId, colour, accessory) => {
  expect(faceFromBotId(botId)).toEqual({ colour, accessory })
})
