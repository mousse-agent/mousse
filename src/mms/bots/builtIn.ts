import { randomUUID } from 'node:crypto'
import { BOT_DEFINITION_FORMAT, DEFAULT_BOT_MODEL, type BotDefinition, type BuiltInBot } from '../../shared/bots/personal/definition'
import { DEFAULT_BOT_DEVICE_ACCESS } from '../../shared/bots/personal/deviceAccess'
import { DEFAULT_BOT_LOOK, type BotLook } from '../../shared/bots/personal/look'
import { UNPICKED_SLOTS, withSlots } from '../../shared/bots/personal/modelSlots'
import type { BotEngine } from './activation/BotEngine'
import { starterManifest } from './chat/projection'
import type { BotDeviceAccessStore } from './definitions/BotDeviceAccessStore'

const BUILT_IN_BOTS: ReadonlyArray<{ builtIn: BuiltInBot; name: string; role: string; look: BotLook }> = [
  { builtIn: 'mousse', name: 'Mousse', role: 'Help with quick questions and everyday tasks.', look: { ...DEFAULT_BOT_LOOK, kind: 'mousse' } }
  // Meeting notes is provisioned on demand by E4.
]

export function isBuiltInBot(definition: BotDefinition): boolean {
  return definition.builtIn !== undefined
}

/** Called only while the pill is enabled. Names and looks can change, so match by the stored kind. */
export function ensureBuiltInBots(engine: BotEngine, deviceAccess: BotDeviceAccessStore): void {
  const existing = new Set(engine.botIds().map((id) => engine.definitionOf(id).builtIn))
  for (const { builtIn, name, role, look } of BUILT_IN_BOTS) {
    if (existing.has(builtIn)) continue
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
  }
}
