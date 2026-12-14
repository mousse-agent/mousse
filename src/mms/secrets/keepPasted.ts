import { pastedSecretShape, pastedSecretValue } from '../../shared/secretShapes'
import { SECRET_KEEPS, secretValueProblem, type SecretKeep } from '../../shared/secretRequests'
import type { SecretVault } from './SecretVault'

/** A refusal of a pasted key, in words that never repeat what was pasted. */
export class PastedKeyError extends Error {
  constructor(readonly code: 'invalid' | 'not_found' | 'forbidden', message: string) { super(message) }
}

/** Where a pasted key can be kept: a thread of this profile, or a bot's home thread. */
export interface PastedKeyHomes {
  vault: SecretVault
  homeFor(botId: string): { threadId: string; allowed: boolean }
  threadExists(threadId: string): boolean
}

export const PASTED_KEY_PARAMS = ['threadId', 'botId', 'value', 'keep'] as const

const target = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 256

/** Checks `{ threadId | botId, value, keep }`. Unknown fields are refused without naming them: one may hold a key. */
export function checkPastedKey(params: unknown, extra: readonly string[] = []): Record<string, unknown> {
  const allowed = [...PASTED_KEY_PARAMS, ...extra] as readonly string[]
  if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).some(key => !allowed.includes(key))) throw new PastedKeyError('invalid', 'Enter a key and choose how long to keep it.')
  const p = params as Record<string, unknown>
  const thread = Object.hasOwn(p, 'threadId'), bot = Object.hasOwn(p, 'botId')
  if (thread === bot || !target(thread ? p.threadId : p.botId)) throw new PastedKeyError('invalid', 'Name one thread or one bot.')
  const problem = secretValueProblem(p.value)
  if (problem) throw new PastedKeyError('invalid', problem)
  const shape = pastedSecretShape(p.value as string)
  if (!shape || shape.start !== 0 || shape.end !== (p.value as string).length) throw new PastedKeyError('invalid', 'This does not look like a key.')
  if (!(SECRET_KEEPS as readonly unknown[]).includes(p.keep)) throw new PastedKeyError('invalid', 'Choose how long to keep it.')
  return p
}

/** Keeps a checked key under a free name, granted to the thread (or the bot's home) it was pasted in. */
export function keepPastedKey(homes: PastedKeyHomes, params: Record<string, unknown>): { name: string } {
  let threadId: string
  if (typeof params.botId === 'string') {
    const home = homes.homeFor(params.botId)
    if (!home.allowed) throw new PastedKeyError('forbidden', "This bot is not set up yet, so it can't keep a key.")
    threadId = home.threadId
  } else {
    threadId = params.threadId as string
    if (!homes.threadExists(threadId)) throw new PastedKeyError('not_found', 'This thread is no longer here.')
  }
  const value = params.value as string
  const name = homes.vault.freeName(pastedSecretShape(value)!.name)
  homes.vault.store(name, pastedSecretValue(value), { keep: params.keep as SecretKeep, threadId })
  return { name }
}
