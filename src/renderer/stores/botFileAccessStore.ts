import { create } from 'zustand'
import type { BotAskCard } from '../../shared/bots/personal/chat'
import { fileAskTitle, type BotFileAccessChange, type BotFileAccessLevel, type BotFileAccessView, type BotFileAskScope } from '../../shared/bots/personal/fileAccess'
import { errorText } from '../services/personalBotsClient'
import { botsClient } from './botsStore'

/**
 * A bot's file access (docs/bots.md "File access") as this window last read it from the bot's computer
 * (`bots.fileAccess.get`), shared by the Files section of its Sandbox settings and the cards of its folder asks. Every
 * change is sent with the revision it was made on; one refused as stale (changed from another device meanwhile) reads
 * the access again and says so in one line.
 */

/** The one line after a change refused as stale. */
export const BOT_FILE_ACCESS_STALE = 'Changed on another device. This is how it is now.'

interface BotFileAccessState {
  /** What each bot's computer last said. */
  views: Readonly<Record<string, BotFileAccessView>>
  /** The one line under the Files section after a change failed or was stale, by bot. */
  notes: Readonly<Record<string, string>>
  /** A change on its way, by bot: the controls wait for it. */
  busy: Readonly<Record<string, true>>
  /** Reads the view again. A failed read leaves what was shown. */
  load(botId: string): Promise<BotFileAccessView | undefined>
  /** The owner's change, at the revision shown. */
  change(botId: string, change: BotFileAccessChange): Promise<void>
  /**
   * A folder ask's Read only or Read and write: `folder` widened by `scope`, sent with the ask's id at the revision the
   * bot's computer has now. Resolves with why it was refused, or nothing once it is allowed.
   */
  answer(botId: string, askId: string, folder: string, scope: BotFileAskScope, access: BotFileAccessLevel): Promise<string | undefined>
}

/** The refusal's code: this window's own, or the reason another computer's refusal carries (`conflict`, `details.reason`). */
const codeOf = (cause: unknown) => {
  const value = cause as { code?: unknown; details?: { reason?: unknown } } | null
  return value?.code === 'conflict' && typeof value.details?.reason === 'string' ? value.details.reason : value?.code
}

const without = <T,>(record: Readonly<Record<string, T>>, key: string): Record<string, T> => {
  const { [key]: _gone, ...rest } = record
  return rest
}

export const useBotFileAccess = create<BotFileAccessState>((set, get) => {
  const put = (botId: string, view: BotFileAccessView) => set((state) => ({ views: { ...state.views, [botId]: view } }))
  return {
    views: {},
    notes: {},
    busy: {},
    async load(botId) {
      try {
        const view = await botsClient().fileAccess(botId)
        put(botId, view)
        return view
      } catch {
        return undefined
      }
    },
    async change(botId, change) {
      const before = get().views[botId]
      if (!before || get().busy[botId]) return
      set((state) => ({ busy: { ...state.busy, [botId]: true }, notes: without(state.notes, botId) }))
      let stale = false
      try {
        put(botId, await botsClient().setFileAccess(botId, change, before.setting.revision))
      } catch (cause) {
        stale = codeOf(cause) === 'stale'
        set((state) => ({ notes: { ...state.notes, [botId]: stale ? BOT_FILE_ACCESS_STALE : errorText(cause) } }))
      } finally {
        set((state) => ({ busy: without(state.busy, botId) }))
      }
      // Someone changed it meanwhile: what it is now shows.
      if (stale) await get().load(botId)
    },
    async answer(botId, askId, folder, scope, access) {
      // Read at the moment of the answer, so a change made elsewhere since the card was drawn is not undone; a change that
      // lands between the read and the answer is read once more.
      for (let attempt = 0; ; attempt += 1) {
        try {
          const now = await botsClient().fileAccess(botId)
          put(botId, now)
          put(botId, await botsClient().setFileAccess(botId, { add: { path: folder, scope, access } }, now.setting.revision, askId))
          return undefined
        } catch (cause) {
          // Answered already (on another device): its card settles on its own.
          if (codeOf(cause) === 'ask_answered') return undefined
          if (codeOf(cause) === 'stale' && attempt === 0) continue
          return codeOf(cause) === 'stale' ? BOT_FILE_ACCESS_STALE : errorText(cause)
        }
      }
    }
  }
})

/**
 * A folder ask's card title, "Read F:\ on Desktop?": from the bot's computer as last read, else from the title the ask
 * was stored with ("read F:\ on Desktop").
 */
export function botFileAskTitle(ask: Pick<BotAskCard, 'title' | 'files'>, view: BotFileAccessView | undefined): string {
  if (ask.files && view) return fileAskTitle(ask.files, view.computer, view.platform)
  const title = ask.title.trim()
  return `${title.charAt(0).toUpperCase()}${title.slice(1)}${title.endsWith('?') ? '' : '?'}`
}
