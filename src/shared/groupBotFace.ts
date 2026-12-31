import { BOT_ACCESSORIES, BOT_COLOURS, type KnownBotLook } from './bots/personal/look'

/**
 * The face of a Group's bot that was given none, from its ID (32 hex digits): a mouse in the colour that the first byte
 * picks of the first 8, wearing what the second byte picks of the first 12 accessories, each by the remainder. Every
 * device works it out for itself, the phone app too, so this rule and the order of both lists never change.
 */
export function faceFromBotId(botId: string): KnownBotLook {
  const byte = (at: number) => parseInt(botId.slice(at * 2, at * 2 + 2), 16) || 0
  return { colour: BOT_COLOURS[byte(0) % 8]!, accessory: BOT_ACCESSORIES[byte(1) % 12]! }
}
