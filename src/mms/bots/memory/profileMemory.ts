import { chatRowAnsweredElsewhere } from '../activation/unattended'
import type { BotStore } from '../store/BotStore'
import { BotMemoryStore, type BotMemoryStoreOptions } from './BotMemoryStore'
import { createBotJournal, type BotJournalCaptureOptions } from './capture'
import { createBotContextProvider, type BotContextPackOptions } from './contextPack'

/** The service's memory and pack construction: local times use this process's zone, as reminder tools do. */
export function createProfileBotMemory(options: {
  memory: Omit<BotMemoryStoreOptions, 'timeZone'>
  journal: Omit<BotJournalCaptureOptions, 'store'>
  context?: Omit<BotContextPackOptions, 'store' | 'journal' | 'timeZone' | 'answeredElsewhere'>
  /**
   * The bot activations: a chat turn's pack leaves out what another chat turn still answers (`chatRowAnsweredElsewhere`),
   * as the owner's turns and notice turns run side by side.
   */
  activations?: Pick<BotStore, 'activation' | 'dispatch'>
}) {
  // Named, not left unset: a bot's tool results are written in its zone only when one is known (`localizeIsoTimes`).
  const memory = new BotMemoryStore({ ...options.memory, timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone })
  const journal = createBotJournal({ ...options.journal, store: memory })
  const activations = options.activations
  const answeredElsewhere = activations ? { answeredElsewhere: (_botId: string, readerId: string, rowActivationId: string) => chatRowAnsweredElsewhere(activations, readerId, rowActivationId) } : {}
  const pack = createBotContextProvider({ ...options.context, ...answeredElsewhere, store: memory, journal })
  return { memory, journal, pack }
}
