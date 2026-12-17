import { flagBool, type ParsedArgs } from '../parseArgs'
import { exitWithError, writeOutput } from '../output'
import { closeMmsContext, openMms } from '../mmsContext'
import { PROFILE_HELP } from '../help'
import { mousseImportSummary, type MousseImportAnswerResponse } from '../../shared/mousseImport'

/**
 * `mousse-cli profile import-from-mousse`: Mousse localstaging brings the owner's settings, providers and look from
 * the normal Mousse profile, as its first-launch question's Bring them does. Asked for by name, it imports even when
 * the question was answered before. `--empty` answers Start empty instead.
 */
export async function runProfile(args: ParsedArgs): Promise<void> {
  const { globals, subcommand, flags } = args
  if (!subcommand || subcommand === 'help' || globals.help) {
    process.stdout.write(PROFILE_HELP)
    return
  }
  if (subcommand !== 'import-from-mousse') exitWithError(`Unknown profile subcommand: ${subcommand}`, globals.mode)

  const ctx = await openMms(globals)
  try {
    const empty = flagBool(flags, 'empty')
    const answered = await ctx.client.request<MousseImportAnswerResponse>('mousseImport.answer', empty ? { answer: 'empty' } : { answer: 'bring', again: true })
    if (globals.mode === 'json') writeOutput(globals.mode, answered)
    else if (answered.result) process.stdout.write(`${mousseImportSummary(answered.result)}\n`)
    else process.stdout.write(empty ? 'Mousse localstaging starts empty. It will not ask again.\n' : 'Already answered.\n')
  } finally {
    await closeMmsContext(ctx)
  }
}
