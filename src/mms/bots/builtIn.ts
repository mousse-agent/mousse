import { randomUUID } from 'node:crypto'
import { BOT_DEFINITION_FORMAT, DEFAULT_BOT_MODEL, type BotDefinition, type BuiltInBot } from '../../shared/bots/personal/definition'
import { DEFAULT_BOT_DEVICE_ACCESS } from '../../shared/bots/personal/deviceAccess'
import { DEFAULT_BOT_LOOK, type BotLook } from '../../shared/bots/personal/look'
import { UNPICKED_SLOTS, withSlots } from '../../shared/bots/personal/modelSlots'
import type { BotEngine } from './activation/BotEngine'
import { starterManifest } from './chat/projection'
import type { BotDeviceAccessStore } from './definitions/BotDeviceAccessStore'

const BUILT_IN_BOTS: Record<BuiltInBot, { name: string; role: string; look: BotLook }> = {
  // The pill's default bot. Its stored kind stays `mousse`; it is named and treated as any other bot.
  mousse: { name: 'Voice bot', role: 'Help with quick questions and everyday tasks.', look: { ...DEFAULT_BOT_LOOK, kind: 'mousse' } },
  meeting_notes: {
    name: 'Meeting notes',
    role: 'Turn meeting transcripts into summaries, decisions and action items. Answer questions about past meetings.',
    look: DEFAULT_BOT_LOOK
  }
}

export function isBuiltInBot(definition: BotDefinition): boolean {
  return definition.builtIn !== undefined
}

/** The pill's default bot's name before it was Voice bot. */
const OLD_DEFAULT_NAME = 'Mousse'

/** Enabling the pill needs Voice bot. Meeting notes is made on the first Finish. */
export function ensureBuiltInBots(engine: BotEngine, deviceAccess: BotDeviceAccessStore): void {
  ensureBuiltInBot(engine, deviceAccess, 'mousse')
}

/**
 * The pill's default bot made under its old name, Mousse, is named Voice bot. One the owner renamed keeps its name, and
 * its chat, memory, look and settings stay as they are. Returns whether it was renamed.
 */
export function renameOldDefaultBot(engine: BotEngine): boolean {
  const id = engine.botIds().find(botId => engine.definitionOf(botId).builtIn === 'mousse')
  if (!id || engine.definitionOf(id).name !== OLD_DEFAULT_NAME) return false
  engine.setProfile(id, { name: BUILT_IN_BOTS.mousse.name })
  return true
}

/** Names and looks can change, so match by the stored kind. */
export function ensureBuiltInBot(engine: BotEngine, deviceAccess: BotDeviceAccessStore, builtIn: BuiltInBot): string {
  const existing = engine.botIds().find(id => engine.definitionOf(id).builtIn === builtIn)
  if (existing) return existing
  const { name, role, look } = BUILT_IN_BOTS[builtIn]
  const id = `bot-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  // Save Reach before publishing. The legacy snapshot would otherwise treat a missing entry as every device.
  deviceAccess.set(id, DEFAULT_BOT_DEVICE_ACCESS)
  engine.createBot({
    format: BOT_DEFINITION_FORMAT,
    id,
    builtIn,
    name,
    description: role,
    role,
    look,
    owner: { kind: 'person', id: 'self' },
    placement: { kind: 'this_computer' },
    main: withSlots({ key: 'main', title: 'Main', agent: { instructions: '' }, model: { ...DEFAULT_BOT_MODEL } }, { ...UNPICKED_SLOTS }),
    context: [],
    permissions: starterManifest(),
    triggers: { manual: true }
  })
  return id
}
