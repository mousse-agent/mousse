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
  context?: Omit<BotContextPackOptions, 'store' | 'journal' | 'timeZone' | 'answeredElsewhere' | 'rowsHanded' | 'isIntroduction' | 'workGiven'>
  /**
   * The bot activations: a chat turn's pack leaves out what another chat turn still answers (`chatRowAnsweredElsewhere`),
   * as the owner's turns and notice turns run side by side.
   */
  activations?: Parameters<typeof chatRowAnsweredElsewhere>[0] & Pick<BotStore, 'dispatchByRun' | 'markReadOutside'> & Partial<Pick<BotStore, 'cutGroupWords' | 'runSessionEnded' | 'workerRuns' | 'workGiven'>>
}) {
  // Named, not left unset: a bot's tool results are written in its zone only when one is known (`localizeIsoTimes`).
  const memory = new BotMemoryStore({ ...options.memory, ...(options.activations?.cutGroupWords ? { cutGroupWords: (botId: string, cut: (text: string) => string) => options.activations!.cutGroupWords!(botId, cut) } : {}), timeZone: () => Intl.DateTimeFormat().resolvedOptions().timeZone })
  const activations = options.activations
  const inGroup = (activationId: string | null | undefined) => !!activationId && isGroupTurnKey(activations?.activation(activationId)?.idempotencyKey ?? '')
  const journal = createBotJournal({
    ...options.journal,
    store: memory,
    ...(activations ? { groupTurn: ({ runId, activationId }) => inGroup((runId && activations.dispatchByRun(runId)?.activationId) || activationId) } : {}),
    ...(activations?.runSessionEnded ? { endedSession: (botId: string, runId: string | undefined) => activations.runSessionEnded!(botId, runId) } : {}),
    ...(activations?.workerRuns ? { workerRuns: (botId: string, threadId: string) => activations.workerRuns!(botId, threadId) } : {})
  })
  const answeredElsewhere = activations ? { answeredElsewhere: (botId: string, readerId: string, row: { activationId?: string | null; sourceKey: string }) => chatRowAnsweredElsewhere(activations, botId, readerId, row) } : {}
  const rowsHanded = activations ? { rowsHanded: (readerId: string, rows: readonly BotJournalRow[]) => { if (rows.some((row) => chatRowFromOutside(activations, row))) activations.markReadOutside(readerId) } } : {}
  // A Group mention's turn runs in an isolated context (issue #3287, D5).
  const scoped = activations
    ? { scopedTurn: (_botId: string, activationId: string) => inGroup(activationId) }
    : {}
  const isIntroduction = (activationId: string) => activations?.activation(activationId)?.provenance === 'first_message'
  const workGiven = (botId: string, activationId: string) => activations?.workGiven?.(botId, activationId) ?? []
  const pack = createBotContextProvider({ ...options.context, ...answeredElsewhere, ...rowsHanded, ...scoped, isIntroduction, workGiven, store: memory, journal })
  return { memory, journal, pack }
}
