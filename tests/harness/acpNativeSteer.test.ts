/**
 * Antigravity's own steer (`AcpQuirks.nativeSteerFrom`): from agy 1.5.0 a steer goes into the running prompt as a
 * second `session/prompt`, with no cancel, through the ACP adapter, the real session core and the real delivery path.
 *
 * The fake agent is hand-authored from a probe of agy 1.5.13 over ACP (two runs, model claude-sonnet-5-5):
 * - a prompt sent while one runs is folded into the running work: the running prompt answers `end_turn` about 30 ms
 *   after the second arrives, and the second answers when the work ends, having done the steer too;
 * - nothing echoes the steer (no `user_message_chunk`) and updates carry no prompt tag: what arrives after the first
 *   answer is the second prompt's;
 * - a second prompt that arrives while the first is already ending: the first answers at its own end and the second
 *   runs next.
 * Older runtimes (1.4) queued the second prompt until the first ended: a steer waits for the prompt's end there, or
 * Send now cancels it. A 1.5 agent that refuses the second prompt falls back to the same. It proves Mousse's side
 * only; the real agent's side is the probe above.
 */
import { methods, PROTOCOL_VERSION, RequestError, type AgentApp } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpSessions, type SavedAcpSession } from '../../src/mms/harness/acp/session'
import { ANTIGRAVITY_QUIRKS } from '../../src/mms/harness/acp/presets/antigravity'
import { ANTIGRAVITY_CAPS } from '../../src/mms/harness/drivers/antigravity'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { inProcessAgent } from '../../src/mms/run/testkit/acpAgent'
import type { LlmModelOption } from '../../src/shared/settings'
import type { AdapterHost, TurnInput, TurnSink } from '../../src/mms/harness/adapter'
import { AcpAdapter } from '../../src/mms/harness/drivers/acp/adapter'
import { deliveryControl } from '../support/deliveryControl'

const sessionsUnderTest: AcpSessions[] = []
afterEach(() => {
  for (const sessions of sessionsUnderTest.splice(0)) sessions.stop()
})

const STEER = 'Also print the date'
const SESSION = { configOptions: [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'fast', options: [{ value: 'fast', name: 'Fast' }] }] }
const toolCall = (id: string) => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'ping -n 4 127.0.0.1', kind: 'execute', status: 'in_progress' })
const toolDone = (id: string) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' })

function gate() {
  let open!: () => void
  const opened = new Promise<void>((resolve) => { open = resolve })
  return { opened, open }
}

interface Work {
  /** The first prompt's text. */
  text: string
  /** Prompts folded into this work so far (the steers). */
  steers: string[]
  update: (update: Record<string, unknown>) => Promise<void>
  notify: (text: string) => Promise<void>
  cancelled: Promise<void>
}

/** An agy-like agent of `version` (see the header); `work` runs a prompt's work, and its result is the stop reason. */
function agyAgent(options: { version: string; refuseSecond?: boolean; beforeAnswer?: Promise<void>; work: (work: Work) => Promise<string> }) {
  const prompts: Array<{ text: string; whileRunning: boolean }> = []
  const cancels: string[] = []
  /** `prompt-N:<stopReason>` as each prompt request is answered. */
  const answers: string[] = []
  const folds = Number(options.version.split('.')[0]) > 1 || Number(options.version.split('.')[1]) >= 5
  const agentApp = inProcessAgent((app: AgentApp) => {
    let running: { label: string; answer: (stopReason: string) => void; steers: string[]; ended: Promise<void>; cancel: () => void } | undefined
    // Work that ended and whose answer is on its way: a prompt arriving now runs once it is answered.
    let answering: Promise<void> | undefined
    app
      .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [], agentInfo: { name: 'agy', version: options.version } }) as never)
      .onRequest(methods.agent.session.new, () => ({ sessionId: 'native-1', ...SESSION }) as never)
      .onRequest(methods.agent.session.setConfigOption, () => ({ configOptions: [] }))
      .onRequest(methods.agent.session.prompt, async (c) => {
        const text = (c.params.prompt[0] as { text: string }).text
        const label = `prompt-${prompts.push({ text, whileRunning: Boolean(running) })}`
        if (running && folds) {
          if (options.refuseSecond) throw RequestError.invalidRequest(undefined, 'a prompt is already running')
          // Folded into the running work: the running prompt answers now, and this one carries the rest of it.
          const work = running
          work.steers.push(text)
          const previous = { label: work.label, answer: work.answer }
          const answered = new Promise<string>((resolve) => { work.answer = resolve; work.label = label })
          answers.push(`${previous.label}:end_turn`)
          previous.answer('end_turn')
          return { stopReason: (await answered) as 'end_turn' }
        }
        // 1.4 queued it until the running work ended.
        if (running) await running.ended
        if (answering) await answering
        let answer!: (stopReason: string) => void
        const answered = new Promise<string>((resolve) => { answer = resolve })
        let cancel!: () => void
        const cancelled = new Promise<void>((resolve) => { cancel = resolve })
        let end!: () => void
        const ended = new Promise<void>((resolve) => { end = resolve })
        const work = { label, answer, steers: [] as string[], ended, cancel }
        running = work
        void options.work({
          text,
          steers: work.steers,
          update: (update) => c.client.notify(methods.client.session.update, { sessionId: 'native-1', update } as never),
          notify: (chunk) => c.client.notify(methods.client.session.update, { sessionId: 'native-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: chunk } } }),
          cancelled
        }).then(async (reason) => {
          running = undefined
          end()
          answering = options.beforeAnswer?.then(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
          await options.beforeAnswer
          answers.push(`${work.label}:${reason}`)
          work.answer(reason)
        })
        return { stopReason: (await answered) as 'end_turn' }
      })
      .onNotification(methods.agent.session.cancel, (c) => {
        cancels.push(c.params.sessionId)
        running?.cancel()
      })
  })
  return { ...agentApp, prompts, cancels, answers }
}

/** Runs the steers the work was given, as the agent does at its next step. */
async function doSteers(work: Work): Promise<void> {
  for (const steer of work.steers) await work.notify(`then ${steer}`)
}

/** A turn through the ACP adapter and the real session core, with Antigravity's quirks and caps, on the hold. */
function agyTurn(agent: ReturnType<typeof agyAgent>, options: { promptSilenceMs?: number } = {}) {
  const saved = new Map<string, SavedAcpSession>()
  let models: LlmModelOption[] = []
  const questions = new UserQuestionService()
  const sessions = new AcpSessions({
    label: 'Antigravity',
    defaultInstanceId: 'antigravity',
    questions,
    connect: agent.connect,
    quirks: ANTIGRAVITY_QUIRKS,
    ...(options.promptSilenceMs !== undefined ? { promptSilenceMs: options.promptSilenceMs } : {}),
    store: {
      saved: (threadId) => saved.get(threadId),
      setSaved: (threadId, value) => (value ? saved.set(threadId, value) : saved.delete(threadId)),
      models: () => models,
      setModels: (next) => { models = next }
    },
    launchGeneration: () => 0,
    signInGeneration: () => 0,
    markSignedOut: vi.fn(),
    signInRequiredMessage: 'Sign in first'
  })
  sessionsUnderTest.push(sessions)
  const hold = deliveryControl(ANTIGRAVITY_CAPS)
  const texts: string[] = []
  const sink = hold.wrap({ text: (event: { content: string }) => void texts.push(event.content), thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, compaction: () => {} } as unknown as TurnSink)
  const adapter = new AcpAdapter(() => ({ chat: (input) => sessions.chat(input), commitConversation: () => {}, configured: () => true }), { driver: 'antigravity', label: 'Antigravity', capabilities: ANTIGRAVITY_CAPS })
  const input = { threadId: 't', instanceId: 'antigravity', llmProvider: '', model: 'fast', mode: 'agent', prompt: 'work', cwd: process.cwd(), signal: new AbortController().signal } as unknown as TurnInput
  let settled = false
  const result = adapter.startTurn(input, sink, hold.ctl, { context: { headEntryIdAfterTurn: (text: string) => text } } as unknown as AdapterHost)
  void result.then(() => { settled = true }, () => { settled = true })
  const events = () => hold.log.map(([event, detail]) => `${event}:${event.startsWith('offer') ? detail : ''}`)
  void result.finally(() => hold.close()).catch(() => undefined)
  return { hold, sessions, result, events, texts, settled: () => settled }
}

/** Each step happens, in this order (each found after the one before). */
function order(events: string[], ...steps: string[]) {
  let from = 0
  for (const step of steps) {
    const at = events.indexOf(step, from)
    expect(at, `${step} after ${JSON.stringify(events.slice(0, from))} in ${JSON.stringify(events)}`).toBeGreaterThanOrEqual(0)
    from = at + 1
  }
}

/** A prompt that runs one tool until `finish` opens (or a cancel), then does the steers it was given. */
function toolWork(started: ReturnType<typeof gate>, finish: ReturnType<typeof gate>) {
  return async (work: Work): Promise<string> => {
    if (work.text !== 'work') {
      await work.notify(`then ${work.text}`)
      return 'end_turn'
    }
    await work.update(toolCall('call-1'))
    started.open()
    const cut = await Promise.race([finish.opened.then(() => false), work.cancelled.then(() => true)])
    if (cut) return 'cancelled'
    await work.update(toolDone('call-1'))
    await doSteers(work)
    await work.notify('\n\nAll done.')
    return 'end_turn'
  }
}

describe("Antigravity's own steer: a second prompt into the running one (agy 1.5.0 and newer)", () => {
  it("a person's steer during a running tool goes in as a second prompt with no cancel; the tool finishes and the turn ends when the work ends", async () => {
    const started = gate()
    const finish = gate()
    const agent = agyAgent({ version: '1.5.13', work: toolWork(started, finish) })
    const turn = agyTurn(agent)
    await started.opened
    turn.hold.steer(STEER)
    // Sent while the first prompt runs: the tool is not stopped.
    await vi.waitFor(() => expect(agent.prompts).toEqual([{ text: 'work', whileRunning: false }, { text: STEER, whileRunning: true }]))
    await vi.waitFor(() => expect(agent.answers).toContain('prompt-1:end_turn'))
    await new Promise((resolve) => setTimeout(resolve, 50))
    // The first prompt's answer is not the turn's end: the work goes on under the steer's prompt.
    expect(turn.settled()).toBe(false)
    // The agent has it, and gets to it once its tool ends: it still waits for that.
    expect(turn.hold.wait()?.reason.kind).toBe('tool')
    expect(turn.hold.taken()).toEqual([])
    finish.open()
    expect((await turn.result).text).toBe(`then ${STEER}\n\nAll done.`)
    expect(agent.cancels).toEqual([])
    expect(agent.answers).toEqual(['prompt-1:end_turn', 'prompt-2:end_turn'])
    // Read once the agent took it in and worked on it.
    order(turn.events(), `offer:mid_turn:${STEER}`, 'providerOwned:', 'consumed:')
    expect(turn.hold.read).toEqual([STEER])
    expect(turn.events().filter((event) => event.startsWith('rejected'))).toEqual([])
  })

  it.each([
    ['cancels the prompt while it only writes: no call starts first, and the steer is the next prompt', undefined],
    ['goes in as a second prompt while the turn has a background subagent, which a cancel could end', 'running'],
    ['cancels the prompt once the agent answered that subagent', 'answered']
  ] as const)("a person's steer with no call running %s", async (_name, subagent) => {
    const background = subagent === 'running'
    const writing = gate()
    const goOn = gate()
    let calls = 0
    const agent = agyAgent({
      version: '1.6.1',
      work: async (work) => {
        if (work.text !== 'work') {
          await work.notify(`then ${work.text}`)
          return 'end_turn'
        }
        if (subagent) {
          await work.update({ sessionUpdate: 'tool_call', toolCallId: 'sub-1', name: 'invoke_subagent', title: 'invoke_subagent', status: 'in_progress', rawInput: { Subagents: [{ Role: 'Scout', Prompt: 'look' }] } })
          await work.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', status: 'completed' })
        }
        // Two answers of the agent after the launch (each a step with words): its subagent is over.
        for (const words of subagent === 'answered' ? ['On', ' it.'] : ['On it.']) {
          await work.notify(words)
          await work.update({ sessionUpdate: 'usage_update', used: 1, size: 100 })
        }
        writing.open()
        if (await Promise.race([goOn.opened.then(() => false), work.cancelled.then(() => true)])) return 'cancelled'
        calls += 1
        await work.update(toolCall('call-1'))
        await work.update(toolDone('call-1'))
        await doSteers(work)
        return 'end_turn'
      }
    })
    const turn = agyTurn(agent)
    await writing.opened
    await vi.waitFor(() => expect(turn.texts.some((text) => text.includes('On it.'))).toBe(true))
    turn.hold.steer(STEER)
    await vi.waitFor(() => expect(agent.prompts).toHaveLength(2))
    goOn.open()
    expect((await turn.result).text).toBe(`On it.\n\nthen ${STEER}`)
    expect(agent.prompts[1]).toEqual({ text: STEER, whileRunning: background })
    expect(agent.cancels).toEqual(background ? [] : ['native-1'])
    expect(calls).toBe(background ? 1 : 0)
    expect(turn.hold.read).toEqual([STEER])
  })

  it("a steer never cancels the prompt while a background subagent may still run: an answer to an earlier steer does not mean it is over", async () => {
    const launched = gate()
    const answered = gate()
    const finish = gate()
    const agent = agyAgent({
      version: '1.6.1',
      work: async (work) => {
        await work.update({ sessionUpdate: 'tool_call', toolCallId: 'sub-1', name: 'invoke_subagent', title: 'invoke_subagent', status: 'in_progress', rawInput: { Subagents: [{ Role: 'Scout', Prompt: 'look' }] } })
        await work.update({ sessionUpdate: 'tool_call_update', toolCallId: 'sub-1', status: 'completed' })
        await work.notify('On it.')
        await work.update({ sessionUpdate: 'usage_update', used: 1, size: 100 })
        launched.open()
        await vi.waitFor(() => expect(work.steers).toHaveLength(1))
        await work.notify('Noted.')
        await work.update({ sessionUpdate: 'usage_update', used: 2, size: 100 })
        answered.open()
        await Promise.race([finish.opened, work.cancelled])
        return 'end_turn'
      }
    })
    const turn = agyTurn(agent)
    await launched.opened
    await vi.waitFor(() => expect(turn.texts.some((text) => text.includes('On it.'))).toBe(true))
    turn.hold.steer(STEER)
    await answered.opened
    await vi.waitFor(() => expect(turn.texts.some((text) => text.includes('Noted.'))).toBe(true))
    turn.hold.steer('And the time')
    await vi.waitFor(() => expect(agent.prompts).toHaveLength(3))
    expect(agent.cancels).toEqual([])
    finish.open()
    await turn.result
    expect(turn.hold.read).toEqual([STEER, 'And the time'])
    // It stays background work after the turn, so the next turn's steer does not cancel it either.
    expect(turn.sessions.stopThread('t')).toBe('stopped')
  })

  it('a steer that arrives as the prompt ends runs next, and is read once', async () => {
    const answer = gate()
    const wrote = gate()
    const agent = agyAgent({
      version: '1.5.13',
      beforeAnswer: answer.opened,
      work: async (work) => {
        if (work.text !== 'work') {
          await work.notify(`then ${work.text}`)
          return 'end_turn'
        }
        await work.notify('Ran it.')
        wrote.open()
        return 'end_turn'
      }
    })
    const turn = agyTurn(agent)
    // The work is over, and its answer is on its way when the steer goes out.
    await wrote.opened
    await vi.waitFor(() => expect(turn.texts.some((text) => text.includes('Ran it.'))).toBe(true))
    turn.hold.steer(STEER)
    // Too late to cancel anything: the agent answers the prompt as it was.
    await vi.waitFor(() => expect(agent.cancels).toEqual(['native-1']))
    answer.open()
    expect((await turn.result).text).toBe(`Ran it.\n\nthen ${STEER}`)
    expect(agent.prompts[1]).toEqual({ text: STEER, whileRunning: false })
    expect(agent.answers).toEqual(['prompt-1:end_turn', 'prompt-2:end_turn'])
    expect(turn.hold.read).toEqual([STEER])
  })

  it('a prompt that carries a steer and has no answer yet: the steer no longer waits, and is read only when the agent answers', async () => {
    const writing = gate()
    const goOn = gate()
    const agent = agyAgent({
      version: '1.6.1',
      work: async (work) => {
        if (work.text !== 'work') {
          await goOn.opened
          await work.notify(`then ${work.text}`)
          return 'end_turn'
        }
        await work.notify('On it.')
        writing.open()
        await work.cancelled
        return 'cancelled'
      }
    })
    const turn = agyTurn(agent)
    await writing.opened
    await vi.waitFor(() => expect(turn.texts.some((text) => text.includes('On it.'))).toBe(true))
    const item = turn.hold.steer(STEER)
    await vi.waitFor(() => expect(agent.prompts).toHaveLength(2))
    await vi.waitFor(() => expect(turn.hold.taken()).toEqual([item.id]))
    expect(turn.hold.wait()).toBeUndefined()
    expect(turn.hold.read).toEqual([])
    goOn.open()
    await turn.result
    expect(turn.hold.read).toEqual([STEER])
    expect(turn.hold.taken()).toEqual([])
  })

  it("a second prompt the agent refuses: the steer waits for the running tool only, then goes in by Send now's path as the next prompt", async () => {
    const started = gate()
    const finish = gate()
    const agent = agyAgent({ version: '1.5.13', refuseSecond: true, work: toolWork(started, finish) })
    const turn = agyTurn(agent)
    await started.opened
    turn.hold.steer(STEER)
    await vi.waitFor(() => expect(turn.events()).toContain('rejected:'))
    await vi.waitFor(() => expect(turn.hold.wait()?.reason.kind).toBe('tool'))
    expect(turn.hold.state(STEER)).toBe('queued')
    expect(agent.cancels).toEqual([])
    // The tool ends: the agent takes nothing into the running prompt, so the prompt is cancelled for the steer.
    finish.open()
    expect((await turn.result).text).toBe(`\n\nAll done.\n\nthen ${STEER}`)
    order(turn.events(), `offer:mid_turn:${STEER}`, 'rejected:', `offer:interrupt:${STEER}`, 'providerOwned:', 'consumed:')
    expect(agent.cancels).toEqual(['native-1'])
    expect(turn.hold.read).toEqual([STEER])
  })

  it("a second steer while the first one's prompt rides is held for that prompt's end: it waits for the tool with Send now, then the prompt is cancelled for it", async () => {
    const started = gate()
    const finish = gate()
    const agent = agyAgent({
      version: '1.5.13',
      work: async (work) => {
        if (work.text !== 'work') {
          await work.notify(`then ${work.text}`)
          return 'end_turn'
        }
        await work.update(toolCall('call-1'))
        started.open()
        await finish.opened
        await work.update(toolDone('call-1'))
        await doSteers(work)
        // A long answer, a word every 50 ms, until it is cancelled.
        for (let i = 0; i < 100; i++) {
          if (await Promise.race([work.cancelled.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 50))])) return 'cancelled'
          await work.notify('.')
        }
        return 'end_turn'
      }
    })
    const turn = agyTurn(agent)
    await started.opened
    // Two steers at once: the first rides as a second prompt, the second waits for the prompt after it.
    turn.hold.steer(STEER)
    await turn.hold.settle()
    turn.hold.steer('Second thought')
    await vi.waitFor(() => expect(turn.hold.state('Second thought')).toBe('provider_owned'))
    await vi.waitFor(() => expect(turn.hold.wait()).toMatchObject({ reason: { kind: 'tool', interruptible: true } }))
    expect(agent.cancels).toEqual([])
    // The tool ends and the model only writes: Send now's path cancels the prompt for the held steer.
    finish.open()
    await vi.waitFor(() => expect(agent.cancels).toEqual(['native-1']), { timeout: 1_500 })
    await turn.result
    expect(turn.hold.read).toEqual([STEER, 'Second thought'])
  })

  it("Stop while the steer's prompt runs cancels the work, and waits for that prompt's end", async () => {
    const started = gate()
    const finish = gate()
    const agent = agyAgent({ version: '1.5.13', work: toolWork(started, finish) })
    const turn = agyTurn(agent)
    await started.opened
    turn.hold.steer(STEER)
    await vi.waitFor(() => expect(agent.answers).toContain('prompt-1:end_turn'))
    expect(await turn.sessions.interrupt('native-1')).toBe('interrupted')
    // The steer's prompt ended with the cancel before the stop reported back.
    expect(agent.answers).toEqual(['prompt-1:end_turn', 'prompt-2:cancelled'])
    await turn.result.catch(() => undefined)
    expect(agent.cancels).toEqual(['native-1'])
    expect(agent.connections[0].killed).toBe(false)
  })

  it("a steer's prompt that goes silent fails the turn on the silence watchdog", async () => {
    const started = gate()
    const agent = agyAgent({ version: '1.5.13', work: toolWork(started, gate()) })
    const turn = agyTurn(agent, { promptSilenceMs: 800 })
    await started.opened
    turn.hold.steer(STEER)
    await expect(turn.result).rejects.toThrow('did not answer')
    expect(agent.answers).toEqual(['prompt-1:end_turn'])
    expect(agent.connections[0].killed).toBe(true)
  })
})

describe('an older Antigravity (1.4) takes a steer at the prompt\'s end, or Send now cancels it', () => {
  it("a person's steer during a tool waits; Send now cancels the tool, and the steer goes in as the next prompt", async () => {
    const started = gate()
    const agent = agyAgent({ version: '1.4.2', work: toolWork(started, gate()) })
    const turn = agyTurn(agent)
    await started.opened
    turn.hold.steer(STEER)
    await vi.waitFor(() => expect(turn.hold.wait()?.reason).toMatchObject({ kind: 'tool', interruptible: true }))
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(agent.prompts).toHaveLength(1)
    expect(agent.cancels).toEqual([])
    expect(turn.hold.interrupt()).toEqual({ ok: true })
    expect((await turn.result).text).toBe(`then ${STEER}`)
    expect(agent.cancels).toEqual(['native-1'])
    expect(agent.prompts).toEqual([{ text: 'work', whileRunning: false }, { text: STEER, whileRunning: false }])
    order(turn.events(), `offer:mid_turn:${STEER}`, 'rejected:', `offer:interrupt:${STEER}`, 'providerOwned:', 'consumed:')
  })
})
