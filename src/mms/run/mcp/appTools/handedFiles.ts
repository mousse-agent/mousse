import type { Tool } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { BOT_ATTACH_TOOL as BOT_FILES_ATTACH } from '../../../../shared/bots/personal/manifest'
import { MAX_HANDED_FILE_CAPTION_CHARS, MAX_HANDED_FILE_NAME_CHARS, MAX_HANDED_FILES } from '../../../../shared/handedFiles'
import { HANDED_FILES_SHOWN_TEXT, HandedFilesArgumentsError } from '../../../handedFiles/attach'
import { attachBotFilesInTurn, BOT_HANDED_FILES_SHOWN_TEXT } from '../../../handedFiles/botAttach'
import { refused } from './refusal'
import { plainSchema, type AppToolTurn, type MousseTool } from './types'

/** `files_attach`: hands files to the person as chips under the turn's reply (docs/plans/handed-files.md). */
export const FILES_ATTACH_TOOL: Tool = {
  name: 'files_attach',
  description:
    `Attach only files the user requested or primary deliverables: each shows as a file they can open under your reply. Attach each once, in final form; keep workspace source references as links, and skip intermediate, incidental, or unchanged duplicate files. Full paths; in a thread, a path in its folder works too. At most ${MAX_HANDED_FILES} files per reply; folders are refused (attach the files in them).`,
  parameters: Type.Object({
    files: Type.Array(Type.Object({
      path: Type.String({ description: 'The file\'s full path (in a thread, also its path in the thread\'s folder).' }),
      name: Type.Optional(Type.String({ maxLength: MAX_HANDED_FILE_NAME_CHARS, description: 'What the file is called for the person; its file name when omitted.' })),
      caption: Type.Optional(Type.String({ maxLength: MAX_HANDED_FILE_CAPTION_CHARS, description: 'A short line about the file.' }))
    }), { minItems: 1, maxItems: MAX_HANDED_FILES })
  })
}

const botHolds = (bot: NonNullable<AppToolTurn['bot']>) => bot.role !== 'subagent' && bot.appTools.has(BOT_FILES_ATTACH)

/**
 * A thread's turn stages handed files (`AppToolTurn.onAttachFiles`) and its last reply keeps them
 * (`ChatMessage.handedFiles`); a subagent's show in its own thread. A bot's main turn (chat or work, never a consult or
 * a subagent) keeps them in its files folder for its next message (`attachBotFiles`).
 */
export function handedFileTools(): MousseTool[] {
  return [{
    name: FILES_ATTACH_TOOL.name,
    description: FILES_ATTACH_TOOL.description,
    inputSchema: plainSchema(FILES_ATTACH_TOOL),
    definition: () => FILES_ATTACH_TOOL,
    // It reads files and changes nothing but the reply: held where `publish_applet` is.
    access: 'actsAsCaller',
    class: 'read',
    listed: (listing) => !listing.botRole || (listing.botRole === 'activation' && Boolean(listing.botTurnTools?.has(BOT_FILES_ATTACH))),
    available: (turn) => ((turn.bot ? botHolds(turn.bot) : Boolean(turn.onAttachFiles)) ? true : 'Files can\'t be attached in this turn.'),
    offered: (turn) => (turn.bot ? botHolds(turn.bot) : Boolean(turn.onAttachFiles)),
    describe: (args) => {
      const count = Array.isArray(args.files) ? args.files.length : 0
      return count === 1 ? 'Attach a file' : `Attach ${count} files`
    },
    handler: async (args, ctx) => {
      const bot = ctx.turn.bot
      const attach = bot ? (botHolds(bot) ? (given: Record<string, unknown>) => attachBotFilesInTurn(given, bot) : undefined) : ctx.turn.onAttachFiles
      if (!attach) throw new Error('Unknown tool: files_attach')
      try {
        const answer = await attach(args)
        if (!answer.attached.length) {
          return refused('failed', `Nothing was attached. ${answer.refused.map((file) => `${file.path}: ${file.reason}`).join(' ')}`, { retry: 'after_change' })
        }
        return { text: JSON.stringify({ ...answer, note: bot ? BOT_HANDED_FILES_SHOWN_TEXT : HANDED_FILES_SHOWN_TEXT }) }
      } catch (error) {
        if (error instanceof HandedFilesArgumentsError) return refused('invalid_arguments', error.message)
        throw error
      }
    }
  }]
}
