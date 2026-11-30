/**
 * A bot's terminal: a shell in the bot's files folder, on this computer or on another of the owner's computers, opened
 * from the bot's side panel. It belongs to no thread. The service keeps it under the owner key `__bot__<botId>` where a
 * thread's terminal keeps its thread id, so every rule that matches a terminal to a thread (a thread's list, its
 * terminal panel, another computer's reach into a thread's terminals) never matches a bot's: a thread id is a UUID, and
 * only the keys of no thread (`__unbound__`, this one) start with `__`. The key stays a valid record name
 * (`isLifecycleIdentity`), as a bot's id has only letters, digits and `-`.
 */

const PREFIX = '__bot__'

/** The owner key a bot's terminals are kept under in place of a thread id. */
export const botTerminalOwner = (botId: string): string => `${PREFIX}${botId}`

/** The bot an owner key names, or undefined for a thread's (or a terminal of no thread). */
export const terminalOwnerBot = (owner: string): string | undefined =>
  owner.startsWith(PREFIX) ? owner.slice(PREFIX.length) : undefined

/** What a bot's terminal is started with, and answers when it starts: the folder it runs in there. */
export interface BotTerminalCreated {
  ptyId: string
  /** The bot's files folder on the computer the shell runs on (created if it was missing). */
  folder: string
}

/** Which bot's terminal a window acts on, and where: on this computer, or on `node` (another of the owner's computers). */
export interface BotTerminalRef {
  botId: string
  node?: string
}
