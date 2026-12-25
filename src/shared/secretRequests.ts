import type { SecretBindingView } from './secretServices'
/**
 * Secrets an agent asks for in a thread (#595, the chat part). The agent calls `secret_request`; the person types the
 * value into a private card in the thread; Mousse keeps it in the profile's secret store (the one saved keys use) and
 * the agent gets its name and a private file holding it (`secrets/threads/<thread>/<NAME>`), which it may read and use
 * directly. The value is never part of a message, a tool result, an event, a log or a thread's saved data, and the
 * agent is told never to print it. `secret_run` also gives it to one command as an environment variable or a private
 * file, and `${secret:NAME}` reads it in an MCP server's settings.
 */

import { isKeyName, keyNameOf, MAX_KEY_VALUE_BYTES } from './automationKeys'

/** How long a secret given in a thread is kept: this thread only, 24 hours, or saved in Settings for reuse. */
export type SecretKeep = 'thread' | 'day' | 'saved'

export const SECRET_KEEPS: readonly SecretKeep[] = ['thread', 'day', 'saved']

/** What the card selects first. */
export const DEFAULT_SECRET_KEEP: SecretKeep = 'day'

/** "For a set time": 24 hours from when it was given. */
export const SECRET_DAY_MS = 24 * 60 * 60 * 1000

/** The shortest value Mousse keeps: shorter text would be masked wherever it appears in a thread. */
export const MIN_SECRET_VALUE_LENGTH = 4

/** How long an agent's turn waits on a request by default before carrying on (`guardrails.secretWaitMinutes`). */
export const SECRET_REQUEST_WAIT_MS = 10 * 60 * 1000

/** A request the agent stopped waiting on stays answerable this long, then is dropped. */
export const SECRET_REQUEST_DETACHED_MS = 24 * 60 * 60 * 1000

/** What the agent is told when its wait runs out; the transcript row reads it to say the card is still open. */
export const SECRET_REQUEST_WAITING_TEXT = "Not answered yet. The request stays open in the thread, and you'll get a message here when the person answers or declines it. Carry on with other work, or end your turn."

/** What a bot is told when its owner wrote in the chat while the card was open. Starts as the text above does. */
export const SECRET_REQUEST_PERSON_WROTE_TEXT = "Not answered yet: your owner wrote to you in the chat instead. Answer their message now; if it is not in this turn yet, end this turn and it comes next. The card stays open for up to a day, or until Mousse restarts, and you are told when they answer or decline it, so do not ask for the same secret again meanwhile."

/** One pending request, as a card shows it. Never holds a value. */
export interface SecretRequestView {
  binding?: SecretBindingView
  requestId: string
  threadId: string
  /** What the agent asks for, e.g. "Hugging Face write token". */
  label: string
  /** Why the agent needs it. */
  reason: string
  /** Where to create it (http or https only). */
  link?: string
  /** What it should look like, e.g. "starts with hf_". */
  format?: string
  /** The name it is kept under, unless that name already holds another secret. */
  name: string
  /** A saved secret already has this name: the card offers to use it instead of typing a new one. */
  savedExists: boolean
  createdAt: string
  /** The agent stopped waiting and carried on; the card stays answerable and the answer reaches the thread later. */
  detached?: boolean
}

/** One secret in the store, as Settings lists it. Never holds a value. */
export interface SecretEntryView {
  binding?: SecretBindingView
  name: string
  label?: string
  /** `key`: saved from an automation's key field, kept until removed. */
  keep: SecretKeep | 'key'
  /** When a `day` secret is deleted. */
  expiresAt?: string
  /** The thread that asked for it. */
  threadId?: string
  /** Every thread that may use it by name: the one that asked, and any it was given to later (Use saved). */
  threads?: string[]
  threadTitle?: string
  createdAt?: string
  lastUsedAt?: string
  /** Given with `/secform`: the form it came from. */
  shareId?: string
  /** Deleted after its first use. */
  singleUse?: boolean
}

/** The daemon methods of this feature. A window of the computer that runs the thread calls them; nothing routes them. */
export const SECRET_METHODS = [
  'secrets.keepPasted',
  'secrets.share',
  'secrets.shares.list',
  'secrets.shares.revoke',
  'secrets.requests.list',
  'secrets.requests.answer',
  'secrets.requests.useSaved',
  'secrets.requests.decline',
  'secrets.list',
  'secrets.delete'
] as const

export type SecretMethod = (typeof SECRET_METHODS)[number]

/** The name a request is kept under: the agent's name when it is a key name, else one made from the label. */
export function secretNameFor(input: { name?: unknown; label: string }): string {
  if (isKeyName(input.name)) return input.name
  if (typeof input.name === 'string') {
    const fromName = keyNameOf(input.name)
    if (fromName) return fromName
  }
  return keyNameOf(input.label.replace(/[^A-Za-z0-9 _.-]+/g, ' ').trim().slice(0, 60)) ?? 'SECRET'
}

/** Why a typed value cannot be kept, or undefined when it can. Never repeats the value. */
export function secretValueProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return 'Enter the secret.'
  if (value.length < MIN_SECRET_VALUE_LENGTH) return `A secret is at least ${MIN_SECRET_VALUE_LENGTH} characters.`
  // A command's environment cannot hold a NUL, and a refusal to start one would echo the value.
  if (value.includes('\u0000')) return 'A secret cannot hold a NUL character.'
  if (new TextEncoder().encode(value).length > MAX_KEY_VALUE_BYTES) return 'A secret holds at most 16 KB.'
  return undefined
}

/** What replaces a secret's value wherever it appears in a thread. */
export function secretMask(name: string): string {
  return `[secret ${name} hidden]`
}

/** The first sentence of a `secret_request` result that stored or reused a secret: it names it, never the value. */
export function secretGivenSentence(name: string, kept: string): string {
  return `The user gave the secret. Mousse keeps it as ${name} (${kept}), out of the chat.`
}

/** The name a `secret_request` result says the secret is kept under, in its current wording or the one before. */
export function secretNameInResult(text: string): string | undefined {
  return /(?:Mousse keeps it as|kept by Mousse as) ([A-Z][A-Z0-9_]{0,63})\b/.exec(text)?.[1]
}

/**
 * The card's one line on where the value is kept and for how long. `on`: the computer that runs the thread, when that is
 * another computer than the one showing the card.
 */
export function secretKeepLine(keep: SecretKeep, options: { bound?: string; on?: string } = {}): string {
  const access = options.bound ? `${options.bound} never sees it.` : 'The agent can use it but never shows it in the chat.'
  const where = options.on ? `on ${options.on}` : 'on this computer'
  switch (keep) {
    case 'thread':
      return `Kept in Mousse's secret store ${where} for this thread only, and deleted with the thread. ${access}`
    case 'day':
      return `Kept in Mousse's secret store ${where} for 24 hours, then deleted. ${access}`
    case 'saved':
      return `Kept in Mousse's secret store ${where} until you remove it in Settings → Agents → Secrets. ${access}`
  }
}

export function secretKeepLabel(keep: SecretKeep): string {
  return keep === 'thread' ? 'This thread only' : keep === 'day' ? '24 hours' : 'Save in Settings'
}

/** A link a card may open: http or https only. */
export function safeSecretLink(link: unknown): string | undefined {
  if (typeof link !== 'string' || link.length > 2048) return undefined
  try {
    const url = new URL(link)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : undefined
  } catch {
    return undefined
  }
}
