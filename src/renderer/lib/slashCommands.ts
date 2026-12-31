import { COMPOSER_COMMANDS, parseComposerCommand, type ComposerCommandDef } from '../../shared/composerCommands'
import type { OrchestratorSteerResult } from '../../shared/types'
import { ipcErrorLine, nothingToForkLine } from './errorText'
import { parseSecform, type SecformSpec } from '../../shared/secform'

/** What the composer has and can do when a command runs. Every action is passed in, so handlers stay testable. */
export interface SlashCommandEnv {
  /** The thread the composer writes to; null on a blank new chat that has no thread yet. */
  threadId: string | null
  /** A turn is running on the thread. */
  turnActive: boolean
  /** Images or files are attached to the message. */
  hasAttachments: boolean
  openUsage(): void
  stop(): Promise<void>
  /** Adds the text to the running turn; false when no turn took it. */
  steer(text: string): Promise<OrchestratorSteerResult>
  newThread(title?: string): Promise<void>
  clearContext(threadId: string): Promise<void>
  compact(threadId: string, focus?: string): Promise<void>
  fork(threadId: string): Promise<void>
  /**
   * Makes a side chat of the thread and shows it in the side panel, its box focused; `question` goes as its first
   * message. Nothing reaches the thread.
   */
  sideChat(threadId: string, question?: string): Promise<void>
  /** The side panel shows this composer's thread's side chats: false in a composer that is itself in the side panel. */
  sideChatsShown: boolean
  rename(threadId: string, title: string): Promise<void>
  /** Opens the thread's rename box; false when none is on screen. */
  openRename(threadId: string): boolean
  /** Archives the thread as the sidebar does; false in the side panel, whose chats have no row there. */
  archive(threadId: string): Promise<boolean>
  /** The thread's goal (`/goal`): `show` answers with it in words. */
  goal(threadId: string, action: 'show' | 'set' | 'clear', text?: string): Promise<{ text?: string }>
  /** Opens `/secform`'s form over the composer, with the fields read from what was typed. */
  openSecform(threadId: string, spec: SecformSpec): void
}

/** What the composer does after a command ran. */
export type SlashOutcome =
  /** Handled: empty the composer. */
  | { kind: 'done' }
  /** Nothing to do yet: leave the composer as it is. */
  | { kind: 'keep' }
  /** Not run: keep the text and show this one line. */
  /** `cause`: the error the refusal came from, which names a computer to update when that one is too old. */
  | { kind: 'refused'; message: string; cause?: unknown }
  /** Handled: empty the composer and show this one line. */
  | { kind: 'info'; message: string }
  /** Send this text as an ordinary message instead; with `adoptGoal`, it becomes the goal of the thread it starts. */
  | { kind: 'send'; text: string; adoptGoal?: true }

export interface SlashCommand {
  def: ComposerCommandDef
  /**
   * A value this command cannot take (attachments, or text after a command that takes none) is sent
   * as an ordinary message. The others refuse it.
   */
  otherwiseSend?: boolean
  /** Runs with attachments on the message; they stay for the next send. */
  withAttachments?: boolean
  /** Runs while a turn is going; the others refuse. */
  duringTurn?: boolean
  /** Needs a thread that exists. */
  needsThread?: boolean
  /** Reaches a model: refused by the composer while no AI is connected (`runsWithoutAi`). */
  needsAi?: boolean
  run(argument: string, env: SlashCommandEnv): Promise<SlashOutcome> | SlashOutcome
}

const DONE: SlashOutcome = { kind: 'done' }
const refused = (message: string, cause?: unknown): SlashOutcome => ({ kind: 'refused', message, ...(cause === undefined ? {} : { cause }) })

function def(name: string): ComposerCommandDef {
  const found = COMPOSER_COMMANDS.find((command) => command.name === name)
  if (!found) throw new Error(`Unknown composer command ${name}`)
  return found
}

/** `/archive`, and `/settle` for the same. */
const archiveCommand = (name: 'archive' | 'settle'): SlashCommand => ({
  def: def(name),
  needsThread: true,
  // The archive itself says what still runs, and offers to stop it.
  duringTurn: true,
  run: async (_argument, env) => (await env.archive(env.threadId!)) ? DONE : refused(`/${name} works on a thread open in the main view.`)
})

/** The commands the composer runs itself, by name. `/skills` opens a picker in the composer and is not here. */
export const SLASH_COMMANDS: ReadonlyMap<string, SlashCommand> = new Map(
  ([
    {
      def: def('usage'),
      otherwiseSend: true,
      duringTurn: true,
      run: (_argument, env) => {
        env.openUsage()
        return DONE
      }
    },
    {
      def: def('stop'),
      withAttachments: true,
      duringTurn: true,
      run: async (_argument, env) => {
        await env.stop()
        return DONE
      }
    },
    {
      def: def('steer'),
      needsAi: true,
      withAttachments: true,
      duringTurn: true,
      run: async (argument, env) => {
        if (!argument) return { kind: 'keep' }
        const result = await env.steer(argument)
        if (result && typeof result === 'object' && result.refused) return refused(result.message)
        if (result === 'uncertain') return refused('The steer was not confirmed; check whether it reached the reply.')
        // No turn took it: it becomes next-turn guidance, an ordinary message.
        return result ? DONE : { kind: 'send', text: argument }
      }
    },
    {
      def: def('new'),
      otherwiseSend: true,
      duringTurn: true,
      run: async (argument, env) => {
        await env.newThread(argument || undefined)
        return DONE
      }
    },
    {
      def: def('clear'),
      needsThread: true,
      run: async (_argument, env) => {
        await env.clearContext(env.threadId!)
        return DONE
      }
    },
    {
      def: def('compact'),
      needsAi: true,
      needsThread: true,
      run: async (argument, env) => {
        await env.compact(env.threadId!, argument || undefined)
        return DONE
      }
    },
    {
      def: def('fork'),
      needsThread: true,
      run: async (_argument, env) => {
        await env.fork(env.threadId!)
        return DONE
      }
    },
    {
      def: def('sidechat'),
      needsAi: true,
      needsThread: true,
      // A side chat forks the last finished turn: a running one goes on untouched.
      duringTurn: true,
      run: async (argument, env) => {
        if (!env.sideChatsShown) return refused('Open this thread in the main view to start a side chat.')
        try {
          await env.sideChat(env.threadId!, argument || undefined)
        } catch (error) {
          const line = nothingToForkLine(error, env.turnActive)
          if (line) return refused(line)
          throw error
        }
        return DONE
      }
    },
    {
      def: def('goal'),
      needsAi: true,
      // A goal set while a turn runs starts after it.
      duringTurn: true,
      run: async (argument, env) => {
        const clear = argument.toLowerCase() === 'clear'
        if (!env.threadId) {
          // A new chat: the goal is its first message, and becomes its goal once the thread exists.
          if (!argument || clear) return refused('Type what done looks like: /goal <text>')
          return { kind: 'send', text: argument, adoptGoal: true }
        }
        if (!argument) return { kind: 'info', message: (await env.goal(env.threadId, 'show')).text ?? 'This thread has no goal.' }
        await env.goal(env.threadId, clear ? 'clear' : 'set', clear ? undefined : argument)
        return DONE
      }
    },
    {
      def: def('secform'),
      needsThread: true,
      // Secrets shared while a turn runs reach it as a note.
      duringTurn: true,
      run: (argument, env) => {
        env.openSecform(env.threadId!, parseSecform(`/secform ${argument}`) ?? { fields: [] })
        return DONE
      }
    },
    {
      def: def('rename'),
      needsThread: true,
      // A title changes nothing the turn uses.
      duringTurn: true,
      run: async (argument, env) => {
        if (argument) {
          await env.rename(env.threadId!, argument)
          return DONE
        }
        return env.openRename(env.threadId!) ? DONE : refused('Type a title: /rename <title>')
      }
    },
    archiveCommand('archive'),
    archiveCommand('settle')
  ] satisfies SlashCommand[]).map((command) => [command.def.name, command])
)

/** Whether a composer value is a command that needs no AI, and is never sent as a message instead. */
export function runsWithoutAi(text: string): boolean {
  const parsed = parseComposerCommand(text)
  const command = parsed && SLASH_COMMANDS.get(parsed.command.name)
  return Boolean(command && !command.needsAi && (command.def.argument !== 'none' || !parsed.argument))
}

/**
 * Runs the command a composer value names. Returns null when the value is not one the composer runs,
 * so it is sent as an ordinary message.
 */
export async function runSlashCommand(text: string, env: SlashCommandEnv): Promise<SlashOutcome | null> {
  const parsed = parseComposerCommand(text)
  if (!parsed) return null
  const command = SLASH_COMMANDS.get(parsed.command.name)
  if (!command) return null
  const name = `/${command.def.name}`
  const extraText = command.def.argument === 'none' && parsed.argument !== ''
  const unwantedAttachments = env.hasAttachments && !command.withAttachments
  if (extraText || unwantedAttachments) {
    if (command.otherwiseSend) return null
    return refused(extraText ? `${name} takes no text.` : `Remove the attachments to use ${name}.`)
  }
  if (command.needsThread && !env.threadId) return refused(`Send a message first, then ${name}.`)
  if (env.turnActive && !command.duringTurn) return refused(`Wait for the turn to finish to use ${name}.`)
  try {
    return await command.run(parsed.argument, env)
  } catch (error) {
    return refused(ipcErrorLine(error) || `${name} failed.`, error)
  }
}
