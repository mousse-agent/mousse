import { secretBindingView, type SecretBinding, type SecretBindingView } from '../../shared/secretServices'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import {
  safeSecretLink,
  SECRET_KEEPS,
  SECRET_REQUEST_DETACHED_MS,
  SECRET_REQUEST_PERSON_WROTE_TEXT,
  SECRET_REQUEST_WAIT_MS,
  SECRET_REQUEST_WAITING_TEXT,
  secretGivenSentence,
  secretNameFor,
  secretValueProblem,
  type SecretKeep,
  type SecretRequestView
} from '../../shared/secretRequests'
import type { SecretVault } from './SecretVault'
import type { ThreadWakePayload } from '../run/types'

/** What the agent asked for. */
export interface SecretRequestInput {
  binding?: SecretBinding
  label: string
  reason: string
  link?: string
  format?: string
  /** The name the agent would like it kept under (a key name such as HF_TOKEN). */
  name?: string
}

/** How a request ended, as the agent is told. Never holds a value; `file` is the private file the agent may read. */
export type SecretRequestOutcome =
  | { kind: 'stored'; name: string; keep: SecretKeep; file?: string; binding?: SecretBindingView }
  | { kind: 'saved_reused'; name: string; file?: string; binding?: SecretBindingView }
  | { kind: 'declined' }
  /**
   * The agent's wait ran out, or the person wrote instead (`personWrote`): the request stays open, and the thread gets a
   * notice when the person answers it.
   */
  | { kind: 'waiting'; personWrote?: true }
  | { kind: 'ended'; why: 'stopped' | 'expired' | 'shutdown' }

/** What the service needs from the profile: how long an agent waits, and where a late answer is posted. */
export interface SecretRequestsOptions {
  /** How long the agent's turn waits before the request is left open on its own (Settings → Guardrails). */
  waitMs?: () => number
  /** Posts a notice to the thread's inbox, as a wake-up does: it wakes an idle thread or joins its running turn. */
  post?: (threadId: string, payload: ThreadWakePayload, key: string) => void
}

/** One request's own rules. */
export interface SecretRequestOptions {
  signal?: AbortSignal
  timeoutMs?: number
  /** False: nothing can take a late answer, so the request ends when the agent's wait does. */
  detach?: boolean
  setByRun?: string
  /** Aborted once the person wrote to the agent: it stops waiting at once and the request stays open. */
  personWrote?: AbortSignal
  /** Takes a late outcome instead of the thread's inbox (a bot's chat). */
  late?: (requestId: string, text: string) => void
}

/** A refusal a window is shown; its message never repeats what was typed. */
export class SecretRequestError extends Error {
  constructor(readonly code: 'not_found' | 'invalid' | 'not_saved', message: string) {
    super(message)
    this.name = 'SecretRequestError'
  }
}

interface Pending {
  binding?: SecretBinding
  view: SecretRequestView
  /** The agent stopped waiting: the turn no longer ends it, and its outcome goes to the thread's inbox. */
  detached: boolean
  settle(outcome: SecretRequestOutcome): void
}

/**
 * The secret requests waiting in threads. A request lives in memory only. The agent's turn waits for it a while
 * (`waitMs`, ten minutes by default, or until a bot's owner writes to it); a Stop or the turn ending meanwhile ends it.
 * Then the agent is told it is still open and carries on: the request stays answerable from any device until the person
 * answers or declines it, the daemon stops, or 24 hours pass, and its outcome is posted to the thread's inbox (a bot's:
 * `late`). Only an answer stores anything. The service sees a value only inside `answer`, which hands it straight to the
 * vault.
 */
export class SecretRequests extends EventEmitter {
  private readonly pending = new Map<string, Pending>()

  constructor(private readonly vault: SecretVault, private readonly now: () => number = Date.now, private readonly options: SecretRequestsOptions = {}) {
    super()
    // Every open thread view of another device listens for its thread's requests (`src/mms/bridge/live/thread.ts`): many at once.
    this.setMaxListeners(0)
  }

  /** Puts a card in the thread and waits for the person. */
  request(threadId: string, input: SecretRequestInput, options: SecretRequestOptions = {}): Promise<SecretRequestOutcome> {
    const label = input.label.trim().slice(0, 120)
    const reason = input.reason.trim().slice(0, 600)
    const link = safeSecretLink(input.link)
    const format = typeof input.format === 'string' && input.format.trim() ? input.format.trim().slice(0, 120) : undefined
    const name = secretNameFor({ name: input.name, label })
    const requestId = randomUUID()
    const view: SecretRequestView = {
      requestId,
      threadId,
      label,
      reason,
      ...(link ? { link } : {}),
      ...(format ? { format } : {}),
      name,
      savedExists: this.vault.isSaved(name, input.binding),
      ...(input.binding ? { binding: secretBindingView(input.binding) } : {}),
      createdAt: new Date(this.now()).toISOString()
    }
    return new Promise<SecretRequestOutcome>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = (): void => finish({ kind: 'ended', why: 'stopped' })
      const entry: Pending = { view, binding: input.binding ? structuredClone(input.binding) : undefined, detached: false, settle: (outcome) => finish(outcome) }
      const finish = (outcome: SecretRequestOutcome): void => {
        if (!this.pending.delete(requestId)) return
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        options.personWrote?.removeEventListener('abort', onPersonWrote)
        this.emit('changed', { threadId })
        if (entry.detached) this.postLate(threadId, requestId, label, outcome, options)
        else resolve(outcome)
      }
      const detach = (personWrote?: true): void => {
        if (!this.pending.has(requestId) || entry.detached) return
        if (timer) clearTimeout(timer)
        options.personWrote?.removeEventListener('abort', onPersonWrote)
        entry.detached = true
        entry.view = { ...entry.view, detached: true }
        options.signal?.removeEventListener('abort', onAbort)
        timer = setTimeout(() => finish({ kind: 'ended', why: 'expired' }), SECRET_REQUEST_DETACHED_MS)
        timer.unref?.()
        this.emit('changed', { threadId })
        resolve({ kind: 'waiting', ...(personWrote ? { personWrote } : {}) })
      }
      const onPersonWrote = (): void => detach(true)
      // Asked again while the card it stopped waiting on is open: the new card takes its place.
      for (const open of [...this.pending.values()]) {
        if (open.detached && open.view.threadId === threadId && open.view.name === name) open.settle({ kind: 'ended', why: 'expired' })
      }
      this.pending.set(requestId, entry)
      if (options.signal?.aborted) {
        finish({ kind: 'ended', why: 'stopped' })
        return
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(options.detach === false ? () => finish({ kind: 'ended', why: 'expired' }) : () => detach(), options.timeoutMs ?? this.options.waitMs?.() ?? SECRET_REQUEST_WAIT_MS)
      timer.unref?.()
      this.emit('changed', { threadId, opened: { requestId, label } })
      if (options.personWrote?.aborted) detach(true)
      else options.personWrote?.addEventListener('abort', onPersonWrote, { once: true })
    })
  }

  /** A detached request was answered, reused or declined: the agent hears it once, by name, never the value. */
  private postLate(threadId: string, requestId: string, label: string, outcome: SecretRequestOutcome, { late, setByRun }: SecretRequestOptions): void {
    if (outcome.kind !== 'stored' && outcome.kind !== 'saved_reused' && outcome.kind !== 'declined') return
    const text = outcome.kind === 'declined'
      ? `The user declined your secret request for ${label}. Nothing was stored. Carry on without it, and do not ask for it again unless the user asks you to.`
      : `The user answered your secret request for ${label}. ${secretOutcomeText(outcome).text}`
    const payload: ThreadWakePayload = {
      kind: 'thread_wake',
      wakeId: `secret:${requestId}`,
      label: outcome.kind === 'declined' ? `Secret declined · ${label}` : `Secret given · ${label}`,
      brief: `Asked for ${label}`,
      text,
      attention: 'needed',
      ...(setByRun ? { setByRun } : {})
    }
    try {
      if (late) late(requestId, text)
      else this.options.post?.(threadId, payload, `secret-request:${requestId}`)
    } catch {
      // The thread is gone: nothing to tell.
    }
  }

  /** The thread's waiting requests, oldest first. */
  list(threadId: string): SecretRequestView[] {
    return [...this.pending.values()].map((entry) => entry.view).filter((view) => view.threadId === threadId)
  }

  /** How many cards of the thread are open, one the agent stopped waiting on included (`Thread.openSecretRequests`). */
  openCount(threadId: string): number {
    let count = 0
    for (const entry of this.pending.values()) if (entry.view.threadId === threadId) count += 1
    return count
  }

  /** Whether an agent's turn of the thread waits on a request; one left open after the wait holds nothing up. */
  waiting(threadId: string): boolean {
    for (const entry of this.pending.values()) if (entry.view.threadId === threadId && !entry.detached) return true
    return false
  }

  /**
   * Save securely: the value goes to the store under the request's name (or the next free one) and the agent is told
   * the name. A request that already ended stores nothing.
   */
  answer(threadId: string, requestId: string, value: unknown, keep: unknown): { name: string } {
    const entry = this.find(threadId, requestId)
    const problem = secretValueProblem(value)
    if (problem) throw new SecretRequestError('invalid', problem)
    if (typeof keep !== 'string' || !(SECRET_KEEPS as readonly string[]).includes(keep)) throw new SecretRequestError('invalid', 'Choose how long to keep it.')
    const name = this.vault.freeName(entry.view.name)
    this.vault.store(name, value as string, { keep: keep as SecretKeep, threadId, label: entry.view.label, binding: entry.binding })
    const file = this.vault.fileFor(name, threadId)
    entry.settle({ kind: 'stored', name, keep: keep as SecretKeep, ...(entry.view.binding ? { binding: entry.view.binding } : {}), ...(file ? { file } : {}) })
    return { name }
  }

  /** Use saved: the thread may use the saved secret of the request's name; nothing new is stored. */
  useSaved(threadId: string, requestId: string): { name: string } {
    const entry = this.find(threadId, requestId)
    const name = entry.view.name
    this.vault.openForWrite()
    if (!this.vault.isSaved(name, entry.binding)) throw new SecretRequestError('not_saved', `No saved secret is named ${name}.`)
    this.vault.grant(name, threadId, entry.binding)
    const file = this.vault.fileFor(name, threadId)
    entry.settle({ kind: 'saved_reused', name, ...(entry.view.binding ? { binding: entry.view.binding } : {}), ...(file ? { file } : {}) })
    return { name }
  }

  decline(threadId: string, requestId: string): void {
    this.find(threadId, requestId).settle({ kind: 'declined' })
  }

  /** Ends the requests a thread's turn waits on (it stopped or ended); one left open after the wait stays. */
  endThread(threadId: string): void {
    for (const entry of [...this.pending.values()]) {
      if (entry.view.threadId === threadId && !entry.detached) entry.settle({ kind: 'ended', why: 'stopped' })
    }
  }

  /** The daemon is stopping: every request ends. */
  dispose(): void {
    for (const entry of [...this.pending.values()]) entry.settle({ kind: 'ended', why: 'shutdown' })
  }

  private find(threadId: string, requestId: string): Pending {
    const entry = this.pending.get(requestId)
    if (!entry || entry.view.threadId !== threadId) throw new SecretRequestError('not_found', 'This request has ended.')
    return entry
  }
}

/**
 * What the agent's tool returns for an outcome: the name and the private file, never the value. The secret is kept out
 * of the transcript, not out of the agent's hands: it may read the file and use the value wherever the work needs it.
 */
export function secretOutcomeText(outcome: SecretRequestOutcome): { text: string; isError?: boolean } {
  switch (outcome.kind) {
    case 'stored':
    case 'saved_reused': {
      const kept = outcome.kind === 'saved_reused' ? 'a saved secret' : outcome.keep === 'thread' ? 'for this thread only' : outcome.keep === 'day' ? 'for 24 hours' : 'saved in Settings'
      if (outcome.binding?.signIn) return { text: `${secretGivenSentence(outcome.name, kept)} It is the password for signing in at ${outcome.binding.host}. To sign in, open the site's sign-in page in your browser, fill the other fields yourself, click its password field, then type the password with browser_act {"action": "type", "secret": "${outcome.name}"}. Mousse types it only into a password field on ${outcome.binding.host}; you never see it.` }
      if (outcome.binding) return { text: `${secretGivenSentence(outcome.name, kept)} It is bound to ${outcome.binding.service ?? outcome.binding.host}, read only. Use secret_fetch when available; Mousse keeps the value and adds it only to that service's requests.` }
      return {
        text: [
          secretGivenSentence(outcome.name, kept),
          outcome.file
            ? `It is in a private file you may use directly with your own tools: ${outcome.file}. Use it as you would any credential the user handed you, in commands, config files, API calls and logins, by passing the file inside the command so the value never comes back as output: gh auth login --with-token < "${outcome.file}", curl -H "Authorization: Bearer $(cat "${outcome.file}")", or a program option that reads a file; to put it in a config file, write it there with a command too. Never open the file to look at it (a file read, cat, type, Get-Content): whatever a tool returns stays in your session's saved history, and where Mousse can it shows you the value hidden anyway.`
            : '',
          outcome.file
            ? `secret_run with secrets [{ "name": "${outcome.name}" }] also gives it to one command as the environment variable ${outcome.name} (or as a file whose path is in ${outcome.name}_FILE), and \${secret:${outcome.name}} reads it in an MCP server's settings.`
            : `Use it with secret_run: secrets [{ "name": "${outcome.name}" }] gives it to one command as the environment variable ${outcome.name} (or as a file whose path is in ${outcome.name}_FILE), and its output comes back masked. In commands, config files, API calls and logins, refer to it there (e.g. gh auth login --with-token < "$${outcome.name}_FILE"). This runtime keeps its own tools' results as they are, so Mousse gives it no file to read. \${secret:${outcome.name}} reads it in an MCP server's settings.`,
          'Output that holds it is masked. Keep it out of logs, notifications and web addresses.'
        ].filter(Boolean).join(' ')
      }
    }
    case 'declined':
      return { text: 'The user declined to give the secret. Nothing was stored. Carry on without it, and do not ask for it again unless the user asks you to.', isError: true }
    case 'waiting':
      return { text: outcome.personWrote ? SECRET_REQUEST_PERSON_WROTE_TEXT : SECRET_REQUEST_WAITING_TEXT }
    case 'ended':
      return {
        text: outcome.why === 'expired'
          ? 'The user did not answer the secret request in time. Nothing was stored.'
          : 'The secret request ended before the user answered (the turn stopped or ended). Nothing was stored.',
        isError: true
      }
  }
}
