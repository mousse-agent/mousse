import { normalizeBotLook, type KnownBotLook } from '../../../shared/bots/personal/look'
import { faceFromBotId } from '../../../shared/groupBotFace'

const WIRE_LOOK = /^v1(?:\|[a-z0-9_]{1,16}){5}$/

/** The look a bot last had in its Group (`GroupInfo`), or undefined when it is missing or malformed. */
export function parseWireBotLook(raw: string | undefined): KnownBotLook | undefined {
  if (!raw || raw.length > 64 || !WIRE_LOOK.test(raw)) return undefined
  const [, colour, accessory, kind, eyes, eyeColour] = raw.split('|')
  return normalizeBotLook({ colour, accessory, kind, eyes, eyeColour })
}

/** How a Group's bot looks, wherever it is drawn. */
export const groupBotLook = ({ botId, look }: { botId: string; look?: string }): KnownBotLook => parseWireBotLook(look) ?? faceFromBotId(botId)
