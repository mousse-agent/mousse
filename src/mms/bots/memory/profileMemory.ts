import { isGroupTurnKey } from '../../../shared/bots/personal/botMessages'
import { chatRowAnsweredElsewhere, chatRowFromOutside } from '../activation/unattended'
import type { BotStore } from '../store/BotStore'
import { BotMemoryStore, type BotJournalRow, type BotMemoryStoreOptions } from './BotMemoryStore'
import { createBotJournal, type BotJournalCaptureOptions } from './capture'
import { createBotContextProvider, type BotContextPackOptions } from './contextPack'

/** The service's memory and pack construction: local times use this process's zone, as reminder tools do. */
export function createProfileBotMemory(options: {
  memory: Omit<BotMemoryStoreOptions, 'timeZone'>
  journal: Omit<BotJournalCaptureOptions, 'store'>
  context?: Omit<BotContextPackOptions, 'store' | 'journal' | 'timeZone' | 'answeredElsewhere' | 'rowsHanded'>
  /**
   * The bot activations: a chat turn's pack leaves out what another chat turn still answers (`chatRowAnsweredElsewhere`),
   * as the owner's turns and notice turns run side by side.
   */
  activations?: Parameters<typeof chatRowAnsweredElsewhere>[0] & Pick<BotStore, 'markReadOutside'>
}) {
  // Named, not left unset: a bot's tool results are written in its zone only when one is known (`localizeIsoTimes`).
  const memory = new BotMemoryStore({ ...options.memory, timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone })
  const journal = createBotJournal({ ...options.journal, store: memory })
  const activations = options.activations
  const answeredElsewhere = activations ? { answeredElsewhere: (botId: string, readerId: string, row: { activationId?: string | null; sourceKey: string }) => chatRowAnsweredElsewhere(activations, botId, readerId, row) } : {}
  const rowsHanded = activations ? { rowsHanded: (readerId: string, rows: readonly BotJournalRow[]) => { if (rows.some((row) => chatRowFromOutside(activations, row))) activations.markReadOutside(readerId) } } : {}
  // A Group mention's turn runs in an isolated context (issue #3287, D5).
  const scoped = activations
    ? { scopedTurn: (_botId: string, activationId: string) => isGroupTurnKey(activations.activation(activationId)?.idempotencyKey ?? '') }
    : {}
  const pack = createBotContextProvider({ ...options.context, ...answeredElsewhere, ...rowsHanded, ...scoped, store: memory, journal })
  return { memory, journal, pack }
}
