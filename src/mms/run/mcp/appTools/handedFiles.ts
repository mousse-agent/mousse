import { Type, type Tool } from '@earendil-works/pi-ai'
import { MAX_HANDED_FILE_CAPTION_CHARS, MAX_HANDED_FILE_NAME_CHARS, MAX_HANDED_FILES } from '../../../../shared/handedFiles'
import { HANDED_FILES_SHOWN_TEXT, HandedFilesArgumentsError } from '../../../handedFiles/attach'
import { refused } from './refusal'
import { plainSchema, type MousseTool } from './types'

/** `files_attach`: hands files to the person as chips under the turn's reply (docs/plans/handed-files.md). */
export const FILES_ATTACH_TOOL: Tool = {
  name: 'files_attach',
  description:
    `Give the person files you made or found: each shows as a file they can open under your reply. Use this instead of writing a file's path or a link to it. Full paths, or paths in this thread's folder. At most ${MAX_HANDED_FILES} files per reply; folders are refused (attach the files in them).`,
  parameters: Type.Object({
    files: Type.Array(Type.Object({
      path: Type.String({ description: 'The file\'s full path, or its path in this thread\'s folder.' }),
      name: Type.Optional(Type.String({ maxLength: MAX_HANDED_FILE_NAME_CHARS, description: 'What the file is called for the person; its file name when omitted.' })),
      caption: Type.Optional(Type.String({ maxLength: MAX_HANDED_FILE_CAPTION_CHARS, description: 'A short line about the file.' }))
    }), { minItems: 1, maxItems: MAX_HANDED_FILES })
  })
}

/**
 * The turn stages handed files (`AppToolTurn.onAttachFiles`) and its last reply keeps them (`ChatMessage.handedFiles`).
 * A thread's turns only, a subagent's included (its files show in its own thread): a bot's chat shows a reply's files
 * from its own rows, which this does not reach yet, so a bot never holds the tool.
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
    listed: (listing) => !listing.botRole,
    available: (turn) => (turn.onAttachFiles && !turn.bot ? true : 'Files can\'t be attached in this turn.'),
    offered: (turn) => Boolean(turn.onAttachFiles) && !turn.bot,
    describe: (args) => {
      const count = Array.isArray(args.files) ? args.files.length : 0
      return count === 1 ? 'Attach a file' : `Attach ${count} files`
    },
    handler: async (args, ctx) => {
      const attach = ctx.turn.onAttachFiles
      if (!attach || ctx.turn.bot) throw new Error('Unknown tool: files_attach')
      try {
        const answer = await attach(args)
        if (!answer.attached.length) {
          return refused('failed', `Nothing was attached. ${answer.refused.map((file) => `${file.path}: ${file.reason}`).join(' ')}`, { retry: 'after_change' })
        }
        return { text: JSON.stringify({ ...answer, note: HANDED_FILES_SHOWN_TEXT }) }
      } catch (error) {
        if (error instanceof HandedFilesArgumentsError) return refused('invalid_arguments', error.message)
        throw error
      }
    }
  }]
}
