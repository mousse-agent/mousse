import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { OrchestratorSendRequest, ThreadSetupFailure } from '../../shared/types'
import { atomicWriteJsonSync } from '../data/AtomicFs'

/** The thread folder's copy of the messages whose folder could not be set up, for Retry (`OrchestratorService.retrySetup`). */
export const SETUP_RETRY_FILE = 'setup-retry.json'
/** What each Retry sent as one message, until that message is in the chat (`RetrySent`). */
const RETRY_SENT_FILE = 'setup-retry-sent.json'

/**
 * One message kept for Retry. `returned`: a window's composer sent it and has it back. Any other (from the queue, another
 * computer, an agent, the command line) is only here.
 */
export type KeptMessage = Pick<OrchestratorSendRequest, 'content' | 'images' | 'mode'> & { returned?: true }

/** The same words and pictures. Pictures sent without words all have the same content. */
export function sameMessage(one: KeptMessage, other: KeptMessage): boolean {
  const pictures = (message: KeptMessage): string[] => (message.images ?? []).map((image) => image.data)
  return one.content === other.content && isDeepStrictEqual(pictures(one), pictures(other))
}

/** `kept` and the messages that `failed` after them. The same one is kept once, as sent last; it is only here if either was. */
export function keepTogether(kept: readonly KeptMessage[], failed: readonly KeptMessage[]): KeptMessage[] {
  const all = [...kept]
  for (const message of failed) {
    const at = all.findIndex((before) => sameMessage(before, message))
    if (at < 0) {
      all.push(message)
      continue
    }
    const { returned, ...rest } = message
    all[at] = { ...rest, ...(returned && all[at]!.returned ? { returned } : {}) }
  }
  return all
}

/**
 * What is kept when `message`, which a Retry of `messages` sent, fails too: each one as it was. It can be edited while it
 * waits in the queue: a new mode is then the mode of each, and with new words it is one message.
 */
export function keptAgain(messages: readonly KeptMessage[], message: KeptMessage): KeptMessage[] {
  const joined = joinKept(messages)
  if (joined.content !== message.content) return [message]
  if (isDeepStrictEqual(joined.mode, message.mode)) return [...messages]
  return messages.map((one) => ({ ...one, mode: message.mode }))
}

/** The kept messages as the one that Retry sends, in the mode of the last. */
export function joinKept(messages: readonly KeptMessage[]): KeptMessage {
  const mode = messages.at(-1)?.mode
  const images = messages.flatMap((message) => message.images ?? [])
  return { content: messages.map((message) => message.content).join('\n\n'), ...(images.length ? { images } : {}), ...(mode ? { mode } : {}) }
}

/** The messages in a kept file; none when it can't be read. */
export function readKeptMessages(file: string): KeptMessage[] {
  try {
    const { messages } = JSON.parse(readFileSync(file, 'utf8')) as { messages?: unknown }
    return Array.isArray(messages) ? (messages as KeptMessage[]).filter((message) => typeof message?.content === 'string' && message.content) : []
  } catch {
    return []
  }
}

/** The run `runId` is a Retry of `messages`, whose notice was `failure`. When it doesn't get into the chat, they are kept as they were. */
export interface RetrySent { runId: string; messages: KeptMessage[]; failure: ThreadSetupFailure }

function readRetriesSent(threadDir: string): RetrySent[] {
  try {
    const { retries } = JSON.parse(readFileSync(join(threadDir, RETRY_SENT_FILE), 'utf8')) as { retries?: unknown }
    return Array.isArray(retries) ? (retries as RetrySent[]).filter((retry) => Array.isArray(retry?.messages)) : []
  } catch {
    return []
  }
}

/** Remembers a Retry, with the earlier ones that are still `waiting` in the queue. */
export function addRetrySent(threadDir: string, sent: RetrySent, waiting: (runId: string) => boolean): void {
  atomicWriteJsonSync(join(threadDir, RETRY_SENT_FILE), { retries: [...readRetriesSent(threadDir).filter((retry) => waiting(retry.runId)), sent] })
}

/** What the Retry `runId` sent, once; undefined when it can't be read. */
export function takeRetrySent(threadDir: string, runId: string): RetrySent | undefined {
  const retries = readRetriesSent(threadDir)
  const sent = retries.find((retry) => retry.runId === runId)
  if (!sent) return undefined
  const rest = retries.filter((retry) => retry !== sent)
  try {
    if (rest.length) atomicWriteJsonSync(join(threadDir, RETRY_SENT_FILE), { retries: rest })
    else rmSync(join(threadDir, RETRY_SENT_FILE), { force: true })
  } catch {
    // Its run has ended or goes on without it: a record left behind is dropped with the next Retry.
  }
  return sent
}

export function writeKeptMessages(threadDir: string, messages: readonly KeptMessage[]): void {
  atomicWriteJsonSync(join(threadDir, SETUP_RETRY_FILE), { schemaVersion: 1, messages })
}
