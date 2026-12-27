import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { methods, PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AntigravityProviderService } from '../src/mms/harness/acp/presets/antigravity/AntigravityProviderService'
import { LoginSession } from '../src/mms/providers/LoginSession'
import { UserQuestionService } from '../src/mms/orchestrator/UserQuestionService'
import { resolveBoundServices } from '../src/mms/profiles/admission'
import { decideUsageLimit } from '../src/mms/run/pausePolicy'
import { pausedLine } from '../src/mms/run/pauseText'
import { PROFILES_V1_CAPABILITY } from '../src/shared/profiles/types'
import type { MmsProfileServices } from '../src/mms/MmsProfileServices'
import type { AppError } from '../src/shared/errors'
import { VERIFICATION_REQUIRED_CODE } from '../src/shared/harness/verification'
import { AGY_VERIFICATION_REPLY, VERIFICATION_MESSAGE } from './fixtures/agyVerification'
import { fakeDelivery } from './support/deliveryControl'

const homes: string[] = []
const services: AntigravityProviderService[] = []
afterEach(() => {
  for (const service of services.splice(0)) service.stop()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  vi.restoreAllMocks()
})

/** `fail` may return the error a request rejects with. */
function fixture(blockMethod?: string, installed = false, fail?: (method: string) => unknown, reply?: string) {
  const home = mkdtempSync(join(tmpdir(), 'mousse-acp-lifecycle-'))
  homes.push(home)
  const processes: Array<ReturnType<typeof createProcess>> = []
  // Replace only the external process boundary; exercise the production lifecycle.
  /** The service of a daemon; called again, the next daemon's over the same files. */
  const restart = () => {
    const service = new AntigravityProviderService(home, home, new UserQuestionService(), undefined, {
      connect: () => {
        const active = createProcess()
        processes.push(active)
        return active as never
      }
    })
    services.push(service)
    vi.spyOn(service, 'configured').mockReturnValue(true)
    return service
  }
  const service = restart()
  if (installed) vi.spyOn(service as unknown as { runtime: () => unknown }, 'runtime')
    .mockReturnValue({ binary: join(home, 'agy'), source: 'managed' })
  let finishPrompt: (() => void) | undefined
  function createProcess() {
    const abort = new AbortController()
    const active = {
      child: { exitCode: 0, signalCode: null, kill: vi.fn() },
      connection: {
        signal: abort.signal,
        close: vi.fn(() => abort.abort(new Error('ACP closed'))),
        agent: {
          request: vi.fn(async (method: string, params: { prompt?: Array<{ text?: string }> }) => {
            const failure = fail?.(method)
            if (failure) throw failure
            if (method === blockMethod) {
              await new Promise<void>((resolve, reject) => {
                if (method === methods.agent.session.prompt) finishPrompt = resolve
                abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true })
              })
            }
            if (method === methods.agent.initialize) return { protocolVersion: PROTOCOL_VERSION }
            if (method === methods.agent.session.new || method === methods.agent.session.resume) return {
              sessionId: `session-${processes.length}`,
              configOptions: [{ id: 'model', type: 'select', options: [{ value: 'account-model', name: 'Account Model' }] }]
            }
            if (method === methods.agent.session.prompt) active.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply ?? params.prompt?.[0]?.text } })
            return { stopReason: 'end_turn' }
          }),
          notify: vi.fn(async () => { finishPrompt?.(); blockMethod = undefined })
        }
      },
      onUpdate: undefined as ((update: unknown) => void) | undefined
    }
    return active
  }
  const input = { threadId: 'thread', cwd: home, model: 'account-model', prompt: 'current request', onText: vi.fn() }
  return { service, restart, input, processes }
}

describe('Antigravity turn lifecycle', () => {
  it.each([methods.agent.initialize, methods.agent.session.new, methods.agent.session.setConfigOption])('stops during %s before dispatching a prompt', async (method) => {
    const { service, input, processes } = fixture(method)
    const abort = new AbortController()
    const pending = service.chat({ ...input, signal: abort.signal })
    const failed = expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(processes[0]?.connection.agent.request).toHaveBeenCalledWith(method, expect.anything()))
    abort.abort()
    await failed
    expect(processes[0].connection.agent.request.mock.calls.some(([name]) => name === methods.agent.session.prompt)).toBe(false)
  })

  it('reuses only committed matching history and rebuilds after undo or provider switch', async () => {
    const { service, input, processes } = fixture()
    await service.chat({ ...input, headEntryId: 'previous provider history', history: 'previous provider history' })
    expect(processes[0].connection.agent.request.mock.calls.find(([name]) => name === methods.agent.session.prompt)?.[1].prompt?.[0].text).toContain('previous provider history')
    service.commitConversation(input.threadId, 'completed history')
    await service.chat({ ...input, headEntryId: 'completed history', history: 'completed history' })
    expect(processes).toHaveLength(1)
    service.commitConversation(input.threadId, 'longer completed history')
    await service.chat({ ...input, headEntryId: 'restored branch history', history: 'restored branch history' })
    expect(processes).toHaveLength(2)
    expect(processes[0].connection.close).toHaveBeenCalled()
    expect(processes[1].connection.agent.request.mock.calls.find(([name]) => name === methods.agent.session.prompt)?.[1].prompt?.[0].text).toContain('restored branch history')
  })

  it('replaces an idle agent process after the launch settings change, resuming its session', async () => {
    const { service, input, processes } = fixture()
    await service.chat({ ...input, headEntryId: null, history: '' })
    service.commitConversation(input.threadId, 'committed')
    // The gateway saved new launch settings to the instance config and tells the service.
    service.launchChanged()
    expect(processes[0].connection.close).toHaveBeenCalled()
    await service.chat({ ...input, headEntryId: 'committed', history: 'committed' })
    expect(processes).toHaveLength(2)
    expect(processes[1].connection.agent.request).toHaveBeenCalledWith(methods.agent.session.resume, expect.objectContaining({ sessionId: 'session-1' }))
  })

  it('cancels an active ACP prompt and delivers accepted steer within the same turn', async () => {
    const { service, input, processes } = fixture(methods.agent.session.prompt)
    const delivery = fakeDelivery()
    const onSteerRead = vi.fn()
    const pending = service.chat({ ...input, delivery: delivery.port, onSteerRead })
    await vi.waitFor(() => expect(processes[0]?.connection.agent.request.mock.calls.some(([name]) => name === methods.agent.session.prompt)).toBe(true))
    // Send now: the prompt is cancelled and the message goes in as the next prompt of the same turn.
    const token = delivery.offer('Focus on the bug', 'interrupt')
    await pending
    expect(delivery.reports).toEqual([['providerOwned', token], ['consumed', token]])
    expect(onSteerRead).toHaveBeenCalledOnce()
    expect(processes[0].connection.agent.notify).toHaveBeenCalledWith(methods.agent.session.cancel, expect.anything())
    const prompts = processes[0].connection.agent.request.mock.calls.filter(([name]) => name === methods.agent.session.prompt)
    expect(prompts).toHaveLength(2)
    expect(prompts[1][1].prompt).toEqual([{ type: 'text', text: 'Focus on the bug' }])
  })

  it.each(['stop', 'logout'] as const)('releases profile-owned login work on %s while Google sign-in is pending', async (operation) => {
    const { service, input, processes } = fixture(methods.agent.authenticate, true, (method) => method === methods.agent.session.new && RequestError.authRequired())
    const session = new LoginSession('setup')
    const pending = service.login(session, input.cwd)
    await vi.waitFor(() => expect(processes[0]?.connection.agent.request).toHaveBeenCalledWith(methods.agent.authenticate, expect.anything()))
    await service[operation]()
    expect(await pending).toEqual({ success: false, sessionId: 'setup', error: 'Login cancelled' })
    expect(session.abort.signal.aborted).toBe(true)
  })
})

describe('Antigravity after a turn that did not finish', () => {
  const promptsOf = (process: { connection: { agent: { request: { mock: { calls: unknown[][] } } } } }) => process.connection.agent.request.mock.calls
    .filter(([name]) => name === methods.agent.session.prompt)
    .map(([, params]) => (params as { prompt: Array<{ text?: string }> }).prompt.map((block) => block.text).join('\n'))
  const quota = () => new RequestError(-32603, 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 4h29m13s.')

  it('resumes the session after a failed prompt, sending only the new message', async () => {
    let failing = false
    const { service, input, processes } = fixture(undefined, false, (method) => failing && method === methods.agent.session.prompt && quota())
    await service.chat({ ...input, prompt: 'first', headEntryId: 'old history', history: 'old history' })
    service.commitConversation(input.threadId, 'after first')
    failing = true
    await expect(service.chat({ ...input, prompt: 'second', headEntryId: 'after first', history: 'after first' })).rejects.toThrow()
    // The adapter reports the head cursor the failed turn left: its request, no reply.
    service.commitConversation(input.threadId, 'after first + second')
    failing = false
    await service.chat({ ...input, prompt: 'third', headEntryId: 'after first + second', history: 'after first + second' })
    expect(processes).toHaveLength(2)
    expect(processes[1].connection.agent.request).toHaveBeenCalledWith(methods.agent.session.resume, expect.objectContaining({ sessionId: 'session-1' }))
    expect(processes[1].connection.agent.request).not.toHaveBeenCalledWith(methods.agent.session.new, expect.anything())
    expect(promptsOf(processes[1])).toEqual(['third'])
  })

  it('resumes the session after a stopped prompt', async () => {
    const { service, input, processes } = fixture()
    await service.chat({ ...input, prompt: 'first' })
    service.commitConversation(input.threadId, 'after first')
    const stop = new AbortController()
    const first = processes[0]
    const answer = first.connection.agent.request.getMockImplementation()!
    first.connection.agent.request.mockImplementation(async (method: string, params: { prompt?: Array<{ text?: string }> }) => {
      if (method !== methods.agent.session.prompt) return answer(method, params)
      // The prompt is running when Stop closes the agent's process.
      return new Promise<never>((_, reject) => {
        first.connection.signal.addEventListener('abort', () => reject(first.connection.signal.reason), { once: true })
        stop.abort()
      })
    })
    await expect(service.chat({ ...input, prompt: 'second', headEntryId: 'after first', history: 'after first', signal: stop.signal })).rejects.toThrow()
    service.commitConversation(input.threadId, 'after first + second')
    await service.chat({ ...input, prompt: 'third', headEntryId: 'after first + second', history: 'after first + second' })
    expect(processes[1].connection.agent.request).toHaveBeenCalledWith(methods.agent.session.resume, expect.objectContaining({ sessionId: 'session-1' }))
    expect(promptsOf(processes[1])).toEqual(['third'])
  })

  // Until the agent works on the prompt, a crash may have come before it was even sent.
  it.each([{ worked: true }, { worked: false }])('resumes the session after a prompt a restart cut off only when the agent had worked on it ($worked)', async ({ worked }) => {
    const { service, restart, input, processes } = fixture()
    await service.chat({ ...input, prompt: 'first' })
    service.commitConversation(input.threadId, 'after first')
    const answer = processes[0].connection.agent.request.getMockImplementation()!
    processes[0].connection.agent.request.mockImplementation((method: string, params: { prompt?: Array<{ text?: string }> }) =>
      method === methods.agent.session.prompt ? new Promise<never>(() => {}) : answer(method, params))
    void service.chat({ ...input, prompt: 'second', headEntryId: 'after first', history: 'after first' }).catch(() => undefined)
    await vi.waitFor(() => expect(promptsOf(processes[0])).toHaveLength(2))
    if (worked) processes[0].onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on' } })

    const next = restart()
    next.commitConversation(input.threadId, 'after first + second')
    await next.chat({ ...input, prompt: 'third', headEntryId: 'after first + second', history: 'after first + second' })
    expect(processes[1].connection.agent.request.mock.calls.some(([method]) => method === methods.agent.session.resume)).toBe(worked)
    expect(promptsOf(processes[1])[0]!.includes('after first + second')).toBe(!worked)
  })

  it('hands the history over again when a new session failed its first prompt before the agent worked on it', async () => {
    // That prompt carried the handed-over history; the agent may never have kept it.
    let failing = true
    const { service, input, processes } = fixture(undefined, false, (method) => failing && method === methods.agent.session.prompt && quota())
    await expect(service.chat({ ...input, prompt: 'first', headEntryId: 'old history', history: 'old history' })).rejects.toThrow()
    service.commitConversation(input.threadId, 'old history + first')
    failing = false
    await service.chat({ ...input, prompt: 'second', headEntryId: 'old history + first', history: 'old history + first' })
    expect(processes[1].connection.agent.request).not.toHaveBeenCalledWith(methods.agent.session.resume, expect.anything())
    expect(promptsOf(processes[1])[0]).toContain('old history + first')
  })

  it('hands the history over again when the failed prompt carried a steer the agent never showed it read', async () => {
    // The steer goes back and runs again: the agent may hold it while Mousse's history does not.
    // While `carrying` counts the turn's prompts, the second one (the one that carries the steer) fails.
    let carrying = -1
    const { service, input, processes } = fixture(undefined, false, (method) => {
      if (method !== methods.agent.session.prompt || carrying < 0) return undefined
      carrying += 1
      return carrying >= 2 && quota()
    })
    await service.chat({ ...input, prompt: 'first' })
    service.commitConversation(input.threadId, 'after first')
    carrying = 0
    const delivery = fakeDelivery()
    let token: string | undefined
    // Offered at the first prompt's end (the boundary): the next prompt of the turn carries it, and fails.
    const port = { ...delivery.port, atBoundary: async () => {
      if (token) return false
      token = delivery.offer('also check the tests', 'boundary')
      return true
    } }
    await expect(service.chat({ ...input, prompt: 'second', headEntryId: 'after first', history: 'after first', delivery: port })).rejects.toThrow()
    expect(token).toBeDefined()
    expect(delivery.reports.filter(([, reported]) => reported === token).map(([event]) => event)).not.toContain('consumed')
    service.commitConversation(input.threadId, 'after first + second')
    carrying = -1
    await service.chat({ ...input, prompt: 'third', headEntryId: 'after first + second', history: 'after first + second' })
    expect(processes[1].connection.agent.request).not.toHaveBeenCalledWith(methods.agent.session.resume, expect.anything())
    expect(promptsOf(processes[1])[0]).toContain('after first + second')
  })
})

describe('Antigravity quota answers', () => {
  // agy 1.5's own words when the account's quota is spent (its session/prompt error).
  const QUOTA = 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4h29m13s.'
  const pauseFor = async (error: unknown) => {
    const { service, input } = fixture(undefined, false, (name) => name === methods.agent.session.prompt && error)
    const failure = await service.chat(input).then(() => undefined, (caught: unknown) => caught)
    return decideUsageLimit({ error: failure, run: {}, lookup: () => null, cap: 3, autoResume: true, nowMs: Date.now() })
  }

  it.each([
    ['as its message', new RequestError(-32603, QUOTA)],
    ['as the data under the SDK label', new RequestError(-32603, 'Internal error', QUOTA)]
  ])('pauses the run until the reset agy names (%s)', async (_, error) => {
    const before = Date.now()
    const decision = await pauseFor(error)
    expect(decision?.action).toBe('pause')
    const pause = decision?.action === 'pause' ? decision.pause : undefined
    const resetMs = ((4 * 60 + 29) * 60 + 13) * 1000
    expect(Date.parse(pause!.until) - before).toBeGreaterThanOrEqual(resetMs - 1000)
    expect(Date.parse(pause!.until) - Date.now()).toBeLessThanOrEqual(resetMs + 1000)
    expect(pause).toMatchObject({ estimated: false, provider: 'antigravity' })
    expect(pausedLine(pause!)).toContain("Antigravity's usage limit was reached (time reported by Antigravity)")
  })

  it('pauses on an estimate when agy names no reset time', async () => {
    const decision = await pauseFor(new RequestError(-32603, 'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits.'))
    expect(decision?.action === 'pause' && decision.pause).toMatchObject({ estimated: true, provider: 'antigravity' })
  })

  it.each([
    'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
    'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 5s.'
  ])('leaves a rate limit that clears in seconds as an ordinary failure: %s', async (text) => {
    expect(await pauseFor(new RequestError(-32603, text))).toBeUndefined()
  })

  // agy 1.5.13 also answers a spent quota as its reply, with a normal end.
  const NOTICE = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h45m30s.'
  const replyOutcome = async (reply: string) => {
    const { service, input } = fixture(undefined, false, undefined, reply)
    return service.chat(input).then((text) => ({ text }), (error: unknown) => ({ error }))
  }

  it.each([
    ['as the whole reply', `\n${NOTICE}\n`],
    ['after what agy wrote first', `Checking the build.\n\n${NOTICE}`]
  ])('fails the turn and pauses the run when agy answers with its quota notice (%s)', async (_, reply) => {
    const before = Date.now()
    const outcome = await replyOutcome(reply)
    expect(outcome).toHaveProperty('error')
    const decision = decideUsageLimit({ error: (outcome as { error: unknown }).error, run: {}, lookup: () => null, cap: 3, autoResume: true, nowMs: Date.now() })
    const pause = decision?.action === 'pause' ? decision.pause : undefined
    expect(pause).toMatchObject({ estimated: false, provider: 'antigravity' })
    expect(Date.parse(pause!.until) - before).toBeGreaterThanOrEqual(((3 * 60 + 45) * 60 + 30) * 1000 - 1000)
  })

  it('keeps a reply that only mentions the notice before going on', async () => {
    const reply = `The log said "Individual quota reached." earlier.\n\nThe build passes now.`
    expect(await replyOutcome(reply)).toEqual({ text: reply })
  })
})

describe('Antigravity failed-request answers', () => {
  // agy 1.5.30's whole reply, word for word, when its model request after the tools ran got Google's 404: the prompt
  // still ends with `end_turn`.
  const NOT_FOUND = '\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n'
  const outcomeOf = async (reply: string, extra: Record<string, unknown> = {}) => {
    const { service, input } = fixture(undefined, false, undefined, reply)
    return service.chat({ ...input, ...extra }).then((text) => ({ text }), (caught: unknown) => ({ error: caught as AppError }))
  }

  it.each([
    ['a thread turn', NOT_FOUND, {}],
    ['a bot chat turn', NOT_FOUND, { bot: true, botAuthority: { check: vi.fn() } }],
    ['a turn whose words came before the failed request', `Saving the schedule.\n${NOT_FOUND}`, {}]
  ])('fails %s with the provider\'s status and message instead of answering with the notice', async (_, reply, extra) => {
    expect(await outcomeOf(reply, extra)).toMatchObject({ error: { code: 'provider_api_error', message: '404 · Requested entity was not found.', details: { provider: 'antigravity', status: 404 } } })
  })

  it.each([
    ['quoted inside a line', 'The turn displayed exactly: `⚠ NOT_FOUND (code 404): Requested entity was not found.`'],
    ['before the answer goes on', `${NOT_FOUND}\nI retried and saved the schedule.`],
    ['without the sign', 'NOT_FOUND (code 404): Requested entity was not found.'],
    ['as an indented code block', 'The CLI printed:\n\n    ⚠ NOT_FOUND (code 404): Requested entity was not found.\n']
  ])('keeps an answer that mentions the notice %s', async (_, reply) => {
    expect(await outcomeOf(reply)).toEqual({ text: reply })
  })
})

describe('Antigravity verification answers', () => {
  // agy 1.5 ends a prompt Google refused with 403 VALIDATION_REQUIRED normally, with its notice as the whole reply.
  const verifyOutcome = async (extra: Record<string, unknown>, reply = AGY_VERIFICATION_REPLY) => {
    const { service, input } = fixture(undefined, false, undefined, reply)
    ;(service as unknown as { settings: unknown }).settings = { nativeSignedIn: true, models: [{ id: 'account-model', label: 'Account Model' }] }
    const shown: string[] = []
    const outcome = await service.chat({ ...input, ...extra, onText: (text: string) => shown.push(text) }).then((text) => ({ text }), (caught: unknown) => ({ error: caught as AppError }))
    return { outcome, service, shown }
  }

  it.each([
    ['a thread turn', {}],
    ['a bot chat turn', { bot: true, botAuthority: { check: vi.fn() } }]
  ])('fails %s with what to do instead of answering with the notice', async (_, extra) => {
    const { outcome, service, shown } = await verifyOutcome(extra)
    expect(outcome).toMatchObject({ error: { code: VERIFICATION_REQUIRED_CODE, message: VERIFICATION_MESSAGE, details: { provider: 'antigravity' } } })
    // The notice never streamed as the turn's text.
    expect(shown.join('')).not.toContain('Verification Required')
    // Signing in again does not clear it: the entry stays signed in.
    expect((service as unknown as { settings: { nativeSignedIn?: boolean } }).settings.nativeSignedIn).toBe(true)
  })

  it('keeps an answer that quotes the notice after its own words', async () => {
    const reply = `The page shows:\n${AGY_VERIFICATION_REPLY}`
    const { outcome, shown } = await verifyOutcome({}, reply)
    expect(outcome).toEqual({ text: reply })
    expect(shown.at(-1)).toBe(reply)
  })
})

describe('Antigravity auth-required answers', () => {
  const authRequired = () => RequestError.authRequired()
  const signedInSettings = { nativeSignedIn: true, models: [{ id: 'account-model', label: 'Account Model' }] }
  const arm = (service: AntigravityProviderService) => {
    ;(service as unknown as { settings: unknown }).settings = { ...signedInSettings }
    const changed = vi.fn()
    service.hooks.changed = changed
    const saved = () => JSON.parse(readFileSync(join((service as unknown as { profileDir: string }).profileDir, 'settings.json'), 'utf8'))
    return { changed, saved }
  }

  it.each([
    ['Not logged in', undefined],
    ['Please sign in', undefined],
    ['Request failed', { type: 'auth_required' }]
  ])('also recognizes Google wording: %s', async (message, data) => {
    const { service, input } = fixture(undefined, false, (name) => name === methods.agent.session.new && new RequestError(-32000, message, data))
    const { changed, saved } = arm(service)
    await expect(service.chat(input)).rejects.toThrow('Sign in to Antigravity in Settings before chatting')
    expect(saved()).toMatchObject({ nativeSignedIn: false, models: [] })
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('needs the -32000 code: the same words under another code are an ordinary failure', async () => {
    const { service, input } = fixture(undefined, false, (name) => name === methods.agent.session.new && new RequestError(-32603, 'Not logged in'))
    const { changed } = arm(service)
    await expect(service.chat(input)).rejects.toThrow('Not logged in')
    expect(changed).not.toHaveBeenCalled()
  })

  it('does not sign out for a request from before the latest sign-in', async () => {
    let holder: AntigravityProviderService | undefined
    const { service, input } = fixture(undefined, false, (name) => {
      if (name !== methods.agent.session.new) return undefined
      ;(holder as unknown as { signInGeneration: number }).signInGeneration += 1 // a login finishes during the request
      return authRequired()
    })
    holder = service
    const { changed } = arm(service)
    await expect(service.chat(input)).rejects.toThrow('Sign in to Antigravity in Settings before chatting')
    expect(changed).not.toHaveBeenCalled()
    expect(service.llmProvider()).toBeDefined()
  })
})

describe('Antigravity profile admission', () => {
  it('routes personal ACP operations to the bound profile and needs a binding for them', async () => {
    const personal = {} as MmsProfileServices
    const host = { activeProfileCount: () => 2, manager: { get: () => ({ id: 'personal', status: 'active' }) }, getProfileServices: vi.fn(async () => personal) }
    const installation = { getInstallationHost: () => host } as unknown as MmsProfileServices
    const args = { installation, binding: { profileId: 'personal', epoch: 1 }, capabilities: new Set([PROFILES_V1_CAPABILITY]) }
    for (const method of ['providers.catalog.addOptions', 'providers.instances.add', 'providers.instances.setSecret', 'providers.instances.signIn', 'providers.instances.remove']) {
      expect((await resolveBoundServices({ ...args, method })).services, method).toBe(personal)
    }
    await expect(resolveBoundServices({ ...args, binding: undefined, method: 'providers.instances.signIn' })).rejects.toMatchObject({ code: 'profile_binding_required' })
  })
})
