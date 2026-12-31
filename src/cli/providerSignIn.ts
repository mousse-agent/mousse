/**
 * Signs a profile in and out of its providers from a terminal, also over SSH
 * (`mousse-cli config providers add|sign-in|sign-out`). The service runs the sign-in and opens no browser for it: it
 * sends each link, code or question as an event, which is shown here and answered from here. A sign-in ends with the
 * connection that started it, so Ctrl+C or a lost SSH session cancels it.
 */
import { createInterface, type Interface } from 'node:readline'
import { Writable } from 'node:stream'
import type { InstanceSnapshot } from '../shared/harness/status'
import type { AddInstanceInput, HarnessDriverKind, ProviderOperationEvent, ProviderOperationStarted, SignInPrompt, SignInResponse } from '../shared/harness/types'
import type { ProtocolEvent } from '../mms/protocol/types'
import { isInteractiveStdin, shouldUseReadlineTerminal, type OutputMode } from './parseArgs'
import { addProvider, deviceSnapshots, providerAddOptions, type ProviderRequester } from './providerSetup'

/** The daemon connection a sign-in needs: its requests and its events. */
export interface SignInClient extends ProviderRequester {
  onEvent(handler: (event: ProtocolEvent) => void): () => void
  onConnectionClosed(handler: (error: Error) => void): () => void
  subscribe(afterSequence: number): Promise<unknown>
}

/** Where a sign-in is shown and answered. */
export interface SignInTerminal {
  show(event: ProviderOperationEvent): void
  note(text: string): void
  /** The next line typed; undefined when the input has ended or `signal` withdrew the question. */
  ask(question: string, options: { secret?: boolean; signal: AbortSignal }): Promise<string | undefined>
}

/** Whose sign-in each agent can run on: this computer's, one of the profile's own, or either. */
const AGENTS: Partial<Record<HarnessDriverKind, { computer: boolean; own: boolean; privateHome?: boolean }>> = {
  claude: { computer: true, own: true, privateHome: true },
  codex: { computer: true, own: true, privateHome: true },
  antigravity: { computer: true, own: true, privateHome: true },
  cursor: { computer: false, own: true },
  opencode: { computer: true, own: false }
}

/** What a command ended with. */
export interface ProviderResult {
  provider: string
  name: string
  state: InstanceSnapshot['auth']['state']
  message: string
}

const result = ({ instanceId, displayName, auth }: InstanceSnapshot, message: string): ProviderResult => ({ provider: instanceId, name: displayName, state: auth.state, message })
const named = (snapshot: InstanceSnapshot) => `${snapshot.displayName} (${snapshot.instanceId})`

/** The profile's entry `provider` names: its id, or a model provider's without `pi:`. */
async function entryOf(client: ProviderRequester, provider: string): Promise<InstanceSnapshot> {
  const snapshots = await deviceSnapshots(client)
  const entry = snapshots.find((snapshot) => snapshot.instanceId === provider) ?? snapshots.find((snapshot) => snapshot.instanceId === `pi:${provider}`)
  if (entry) return entry
  const ids = snapshots.map((snapshot) => snapshot.instanceId)
  throw new Error(`This profile has no provider "${provider}". ${ids.length ? `It has: ${ids.join(', ')}.` : 'Add one with config providers add.'}`)
}

const recheck = async (client: ProviderRequester, instanceId: string): Promise<InstanceSnapshot> =>
  (await client.request<{ snapshot: InstanceSnapshot }>('providers.instances.recheck', { instanceId })).snapshot

/** `sign-in <provider>`: nothing runs for an entry that is signed in, so repeating it is safe. */
export async function signInProvider(client: SignInClient, terminal: SignInTerminal, provider: string, method?: string): Promise<ProviderResult> {
  const { instanceId } = await entryOf(client, provider)
  return connect(client, terminal, instanceId, method, 'is already signed in. Sign out first to use another account.')
}

/** `sign-out <provider>`: of this profile only. */
export async function signOutProvider(client: ProviderRequester, provider: string): Promise<ProviderResult> {
  const { instanceId } = await entryOf(client, provider)
  const { snapshot } = await client.request<{ snapshot: InstanceSnapshot }>('providers.instances.signOut', { instanceId })
  return result(snapshot, `${named(snapshot)}: ${snapshot.auth.message ?? 'Signed out in this profile.'}`)
}

/**
 * `add <provider>`: an agent with a sign-in of the profile's own, or with `thisComputer` on the one this computer has,
 * then its sign-in. A model provider is added once and signed in the way it offers.
 */
export async function addSignedIn(
  client: SignInClient,
  terminal: SignInTerminal,
  provider: string,
  options: { thisComputer?: boolean; method?: string } = {}
): Promise<ProviderResult> {
  const agent = AGENTS[provider as HarnessDriverKind]
  if (!agent) {
    const offered = await providerAddOptions(client)
    const option = offered.find((entry) => entry.id === provider)
    if (option?.runsAs) throw new Error(`Mousse runs ${option.label} through its agent. Run: config providers add ${option.runsAs}`)
    if (options.thisComputer && option && !option.methods.includes('ambient')) throw new Error(`${option.label} has no sign-in on this computer. Leave out --this-computer.`)
    return connect(client, terminal, (await addProvider(client, provider, undefined, offered)).instanceId, options.method)
  }
  const driver = provider as HarnessDriverKind
  if (options.thisComputer && !agent.computer) throw new Error(`${provider} has no sign-in on this computer that Mousse can use. Leave out --this-computer.`)
  if (!options.thisComputer && !agent.own) throw new Error(`${provider} has one sign-in per computer. Add --this-computer to use it in this profile.`)
  // The entry on this computer's own setup has the agent's plain id.
  const own = (await deviceSnapshots(client)).find((snapshot) => snapshot.instanceId === driver)
  const add = async (config: AddInstanceInput['config']) =>
    (await client.request<{ snapshot: InstanceSnapshot }>('providers.instances.add', { driver, config })).snapshot.instanceId
  if (options.thisComputer) {
    if (own && !own.enabled.device) await client.request('providers.instances.setEnabled', { instanceId: driver, enabled: true })
    return connect(client, terminal, own ? driver : await add({ home: 'default' }), options.method)
  }
  const binaryPath = own?.binary?.source === 'override' ? own.config?.binaryPath : undefined
  const instanceId = await add({ ...(agent.privateHome ? { home: 'private' as const } : {}), ...(binaryPath ? { binaryPath } : {}) })
  terminal.note(`Added ${instanceId}.`)
  return connect(client, terminal, instanceId, options.method)
}

/** Signs an entry in, unless a check shows that it is already (then `already` says so). */
async function connect(client: SignInClient, terminal: SignInTerminal, instanceId: string, method?: string, already = 'is signed in.'): Promise<ProviderResult> {
  const before = await recheck(client, instanceId)
  if (before.auth.state === 'signed_in') return result(before, `${named(before)} ${already}`)
  if (before.auth.state === 'not_required') return result(before, `${named(before)} needs no sign-in.`)
  // A model provider needs its method named; an agent picks its own.
  const offered = method ? undefined : (await providerAddOptions(client)).find((option) => option.instanceId === instanceId)?.methods
  const attempt = async () => {
    const end = await runSignIn(client, terminal, instanceId, method ?? (offered?.includes('oauth') ? 'oauth' : offered?.[0]))
    if (end.phase === 'cancelled') throw new Error('The sign-in was cancelled.')
    if (end.phase === 'failed') throw new Error(end.error.message || 'The sign-in failed.')
    return { after: await recheck(client, instanceId), warning: end.warning }
  }
  const missing = ({ after }: Awaited<ReturnType<typeof attempt>>) => after.auth.state === 'signed_out' || after.auth.state === 'expired'
  let done = await attempt()
  // For an agent on this computer's sign-in the first one only ends the sign-out in this profile. The agent may be
  // signed out itself: the second one signs it in.
  if (missing(done)) done = await attempt()
  if (missing(done)) throw new Error(done.after.auth.message ?? `${named(done.after)} is not signed in.`)
  return result(done.after, `${named(done.after)} is signed in.${done.warning ? ` ${done.warning}` : ''}`)
}

type SignInEnd = Extract<ProviderOperationEvent, { phase: 'completed' | 'failed' | 'cancelled' }>

/** Runs one sign-in to its end: shows its prompts and sends the answers. */
async function runSignIn(client: SignInClient, terminal: SignInTerminal, instanceId: string, method: string | undefined): Promise<SignInEnd> {
  let operation: ProviderOperationStarted | undefined
  let asking = new AbortController()
  let end!: (event: SignInEnd) => void
  let fail!: (error: Error) => void
  const ended = new Promise<SignInEnd>((resolve, reject) => { end = resolve; fail = reject })
  ended.catch(() => undefined)
  const respond = (response: SignInResponse) =>
    client.request('providers.instances.respondSignIn', { operationId: operation!.operationId, response }).catch(fail)

  const answer = async (prompt: SignInPrompt, signal: AbortSignal): Promise<void> => {
    if (prompt.type === 'device_code' || (prompt.type === 'auth_url' && !prompt.acceptsRedirectPaste)) return
    // A paste field sent just before its link comes again with that link: only the last of them is asked.
    await new Promise((resolve) => setTimeout(resolve, 100))
    if (signal.aborted) return
    const question = prompt.type === 'auth_url' ? prompt.pasteMessage ?? 'Paste the code, or the address of the page you land on' : prompt.type === 'select' ? 'Choice' : prompt.message
    for (;;) {
      const line = await terminal.ask(question, { secret: prompt.type === 'input' && prompt.secret, signal })
      if (signal.aborted) return
      if (line === undefined) {
        // The browser can still finish a sign-in by its link alone; a question cannot end without an answer.
        if (prompt.type === 'auth_url') return
        fail(new Error('The sign-in needs an answer. Run it in a terminal (over SSH: ssh -t).'))
        return
      }
      const typed = line.trim()
      const value = prompt.type === 'select' ? (prompt.options[Number(typed) - 1] ?? prompt.options.find((option) => option.id === typed))?.id : typed
      if (value) return void (await respond({ promptId: prompt.promptId, kind: prompt.type === 'auth_url' ? 'redirect_url' : prompt.type, value }))
    }
  }
  const take = (event: ProviderOperationEvent) => {
    if (event.phase === 'progress') return terminal.show(event)
    // A new prompt replaces the last one, and the end of the sign-in withdraws it (the browser finished it).
    asking.abort()
    asking = new AbortController()
    if (event.phase !== 'prompt') return end(event)
    terminal.show(event)
    void answer(event.prompt, asking.signal).catch(fail)
  }
  // Events can arrive before the request that starts the sign-in is answered.
  const early: ProviderOperationEvent[] = []
  const stops = [
    client.onEvent((event) => {
      if (event.type !== 'providers.operation') return
      const data = (event.data as { event: ProviderOperationEvent }).event
      if (!operation) early.push(data)
      else if (data.operationId === operation.operationId) take(data)
    }),
    client.onConnectionClosed(() => fail(new Error('The Mousse service closed the connection. Check the sign-in, then try again.')))
  ]
  try {
    await client.subscribe(0)
    operation = (await client.request<{ operation: ProviderOperationStarted }>('providers.instances.signIn', { instanceId, ...(method ? { method } : {}) })).operation
    for (const event of early) if (event.operationId === operation.operationId) take(event)
    return await ended
  } finally {
    asking.abort()
    for (const stop of stops) stop()
  }
}

/** What a step of a sign-in says in a terminal. */
export function signInText(event: ProviderOperationEvent): string {
  if (event.phase === 'progress') return event.message
  if (event.phase !== 'prompt') return ''
  const { prompt } = event
  if (prompt.type === 'auth_url') return [prompt.instructions ?? 'Sign in in your browser.', '', `  ${prompt.url}`, ''].join('\n')
  if (prompt.type === 'device_code') return ['Open this page and enter the code.', '', `  ${prompt.verificationUri}`, `  Code: ${prompt.userCode}`, ''].join('\n')
  if (prompt.type === 'select') return [prompt.message, ...prompt.options.map((option, i) => `  ${i + 1}. ${option.label}${option.description ? ` (${option.description})` : ''}`)].join('\n')
  return ''
}

/**
 * The terminal the command runs in. Text goes to stderr, so stdout holds only the result; with `json` each step is one
 * line on stdout instead. Answers are read from the terminal or, one a line, from a pipe. A secret is not shown.
 */
export class CommandTerminal implements SignInTerminal {
  private input?: Interface
  private readonly lines: string[] = []
  private waiting?: (line: string | undefined) => void
  private ended = false
  private muted = false
  private shown = ''

  constructor(private readonly mode: OutputMode) {}

  show(event: ProviderOperationEvent): void {
    if (this.mode === 'json') return void process.stdout.write(`${JSON.stringify(event)}\n`)
    const text = signInText(event)
    // The same link comes again once it takes a pasted answer.
    if (text && text !== this.shown) process.stderr.write(`${text}\n`)
    this.shown = text
  }

  note(text: string): void {
    if (this.mode === 'text') process.stderr.write(`${text}\n`)
  }

  ask(question: string, { secret, signal }: { secret?: boolean; signal: AbortSignal }): Promise<string | undefined> {
    const input = this.open()
    if (signal.aborted) return Promise.resolve(undefined)
    if (this.mode === 'text') {
      input.setPrompt(/[.?!:]$/.test(question) ? `${question} ` : `${question}: `)
      input.prompt()
    }
    if (this.lines.length || this.ended) return Promise.resolve(this.lines.shift())
    this.muted = secret === true
    return new Promise((resolve) => {
      const done = (line: string | undefined) => {
        signal.removeEventListener('abort', withdraw)
        this.waiting = undefined
        this.muted = false
        // A hidden line has not moved the cursor, and a withdrawn question leaves it behind the text.
        if (this.mode === 'text' && (secret || line === undefined)) process.stderr.write('\n')
        resolve(line)
      }
      const withdraw = () => done(undefined)
      signal.addEventListener('abort', withdraw, { once: true })
      this.waiting = done
    })
  }

  close(): void {
    this.input?.close()
  }

  private open(): Interface {
    if (this.input) return this.input
    const output = new Writable({ write: (chunk, _encoding, done) => { if (!this.muted) process.stderr.write(chunk); done() } })
    this.input = createInterface({ input: process.stdin, output, terminal: shouldUseReadlineTerminal() })
    this.input.on('line', (line) => {
      if (this.waiting) this.waiting(line)
      // Answers sent ahead through a pipe wait for their question; keys pressed in a terminal do not.
      else if (!isInteractiveStdin()) this.lines.push(line)
    })
    this.input.on('close', () => { this.ended = true; this.waiting?.(undefined) })
    // Readline takes Ctrl+C from the terminal, so it no longer ends the command by itself.
    this.input.on('SIGINT', () => { process.stderr.write('\n'); process.exit(130) })
    return this.input
  }
}
