import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { connectAcpProcess } from '../../src/mms/harness/acp/connection'
import { NO_QUIRKS, type AcpQuirks } from '../../src/mms/harness/acp/quirks'
import { AcpSessions } from '../../src/mms/harness/acp/session'
import { acpVerificationReply, mayBeNoticeReply } from '../../src/mms/harness/acp/stopReason'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { inProcessAgent } from '../../src/mms/run/testkit/acpAgent'
import { VERIFICATION_REQUIRED_CODE } from '../../src/shared/harness/verification'
import { AGY_VERIFICATION_REPLY, VERIFICATION_MESSAGE } from '../fixtures/agyVerification'

/** A fake agent process over NDJSON stdio, as `connectAcpProcess` reads a real one: messages go out in the order sent. */
function stdioAgent() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, pid: 4242, exitCode: null, signalCode: null, kill: () => true }) as unknown as ChildProcessWithoutNullStreams
  let handler: (message: { id?: unknown; method?: string }) => void = () => {}
  let pending = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk: string) => {
    const lines = `${pending}${chunk}`.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) if (line.trim()) handler(JSON.parse(line))
  })
  return {
    child,
    onMessage: (next: typeof handler) => { handler = next },
    // Several messages in one write, as they may reach Mousse in one read.
    send: (...messages: unknown[]) => stdout.write(messages.map((message) => JSON.stringify(message)).join('\n') + '\n'),
    close: () => { stdout.destroy(); stdin.destroy(); stderr.destroy() }
  }
}

const SESSION = '424f5d01-2561-4a7a-ad4b-f211232c5c73'

describe("agy's verification notice sent as its answer", () => {
  it.each([
    ['the whole reply', AGY_VERIFICATION_REPLY],
    ['the whole reply, between blank lines', `\n${AGY_VERIFICATION_REPLY}\n`],
    ['with no space after the sign', '\u26A0Verification Required'],
    ['in other case', '\u26A0 VERIFICATION REQUIRED'],
    ['with the emoji form of the sign', '\u26A0\uFE0F Verification Required']
  ])('is the verification error when it is %s', (_, reply) => {
    const error = acpVerificationReply(reply, 'Antigravity', 'antigravity')
    expect(error).toMatchObject({ code: VERIFICATION_REQUIRED_CODE, message: VERIFICATION_MESSAGE, errorInfo: { category: 'denied', retryable: false }, details: { provider: 'antigravity', status: 403 } })
  })

  it.each([
    ['an answer that quotes it on its last line', `Reading the repository.\n\n${AGY_VERIFICATION_REPLY}`],
    ['a reply that only mentions it before going on', `The page said "${AGY_VERIFICATION_REPLY}" earlier.\n\nThe build passes now.`],
    ['the notice with words after it', `${AGY_VERIFICATION_REPLY}, as agy says`],
    ['a heading without the sign', 'Verification Required'],
    ['an ordinary answer', 'Done.']
  ])('leaves %s as the answer', (_, reply) => {
    expect(acpVerificationReply(reply, 'Antigravity', 'antigravity')).toBeUndefined()
  })
})

describe('what a streaming reply shows before it ends', () => {
  // A prompt's whole reply so far, and whether it is held: only while it may still be the notice alone.
  it.each([
    ['', true],
    ['\n  ', true],
    ['\u26A0', true],
    ['\u26A0\uFE0F', true],
    ['\u26A0 Verif', true],
    ['\u26A0Verif', true],
    ['  \u26A0 Verification Required\n\n', true],
    ['\u26A0\uFE0F Verification', true],
    ['\u26A0 VERIFICATION REQUIRED', true],
    // Any other words make it an answer: shown as it streams, whatever its last line is.
    ['Done.', false],
    ['The icon is:\n\u26A0', false],
    ['Done.\n\u26A0 Verification Required', false],
    ['\u26A0 Verification Required, as agy says', false],
    ['\u26A0 Warning: disk full', false],
    ['\u26A0 Verification  Required', false]
  ])('%j is held: %s', (reply, held) => {
    expect(mayBeNoticeReply(reply)).toBe(held)
  })
})

describe('a reply streamed through the ACP sessions', () => {
  const opened: AcpSessions[] = []
  afterEach(() => {
    for (const sessions of opened.splice(0)) sessions.stop()
  })
  // Antigravity's quirk alone (its other quirks need its model options); its service is tested in antigravityLifecycle.
  const AGY = { ...NO_QUIRKS, verificationNotice: true }

  /** An agent that writes `updates` (text, or a raw `session/update`) and ends the prompt with `stopReason`. */
  async function turn(quirks: AcpQuirks, updates: Array<string | Record<string, unknown>>, stopReason: 'end_turn' | 'max_tokens' = 'end_turn') {
    const agent = inProcessAgent((app) => {
      app
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
        .onRequest(methods.agent.session.new, () => ({ sessionId: SESSION }) as never)
        .onRequest(methods.agent.session.prompt, async (c) => {
          for (const update of updates) await c.client.notify(methods.client.session.update, { sessionId: SESSION, update: typeof update === 'string' ? { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: update } } : update } as never)
          return { stopReason }
        })
    })
    const sessions = new AcpSessions({
      label: 'Antigravity', usageLimitProvider: 'antigravity', defaultInstanceId: 'acp:fake', questions: new UserQuestionService(),
      connect: agent.connect,
      quirks,
      store: { saved: () => undefined, setSaved: () => {}, models: () => [], setModels: () => {} },
      launchGeneration: () => 0, signInGeneration: () => 0, markSignedOut: () => {}, signInRequiredMessage: 'Sign in'
    })
    opened.push(sessions)
    const shown: string[] = []
    // What the transcript showed of the reply when each tool started.
    const atTools: string[] = []
    const outcome = await sessions.chat({
      threadId: 't', instanceId: 'acp:fake', cwd: process.cwd(), model: 'default', prompt: 'hello', onText: (value) => shown.push(value),
      onTool: (event) => { if (event.phase === 'start') atTools.push(shown.at(-1) ?? '') }
    }).then((text) => ({ text }), (error: unknown) => ({ error: error as { code?: string } }))
    return { outcome, shown, atTools }
  }

  const toolStart = { sessionUpdate: 'tool_call', toolCallId: 'read-1', title: 'Read file', kind: 'read', status: 'in_progress', rawInput: { path: 'a.txt' } }

  it.each([
    ['the words before it', ['The icon is:\n', '\u26A0'], 'The icon is:\n\u26A0'],
    ['a start of the notice alone', ['\u26A0'], '\u26A0']
  ])('keeps %s when the prompt stops at its token limit', async (_, chunks, kept) => {
    const { outcome, shown } = await turn(AGY, chunks, 'max_tokens')
    expect(outcome).toMatchObject({ error: { code: 'acp_incomplete_reply' } })
    expect(shown.at(-1)).toBe(kept)
  })

  it.each([
    ['after words', ['The icon is:\n', '\u26A0'], 'The icon is:\n\u26A0'],
    ['as all the reply so far', ['\u26A0'], '\u26A0']
  ])('shows what it wrote before a tool starts, %s', async (_, chunks, before) => {
    const { outcome, atTools } = await turn(AGY, [...chunks, toolStart, 'Done.'])
    expect(outcome).toMatchObject({ text: `${before}Done.` })
    expect(atTools).toEqual([before])
  })

  it.each([
    ['the whole reply, in pieces', ['\u26A0 Verif', 'ication Required']],
    ['the whole reply, with no space after the sign and a line break after it', ['\u26A0Verification Required', '\n']]
  ])("never shows agy's notice on Antigravity, %s: the turn fails with the verification error", async (_, chunks) => {
    const { outcome, shown } = await turn(AGY, chunks)
    expect(outcome).toMatchObject({ error: { code: VERIFICATION_REQUIRED_CODE } })
    expect(shown.some((text) => text.includes('\u26A0'))).toBe(false)
  })

  /**
   * agy 1.5 over its stdio, with a native steer: the first prompt writes `first`, then answers once the steer's prompt
   * arrives; the steer's prompt writes `second` (when given) at `when` after that answer, and answers. The order on the
   * wire is exact, as Mousse reads it from a real agy.
   */
  async function steered(first: string, second: string | undefined, when: 'with the answer' | 'next tick' | 'later') {
    const fake = stdioAgent()
    let prompts = 0
    let wrote = false
    let firstPromptId: unknown
    const chunk = (text: string) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
    fake.onMessage((message) => {
      if (message.method === 'initialize') fake.send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [], agentInfo: { name: 'agy', version: '1.5.0' } } })
      else if (message.method === 'session/new') fake.send({ jsonrpc: '2.0', id: message.id, result: { sessionId: SESSION } })
      else if (message.method === 'session/prompt' && ++prompts === 1) {
        firstPromptId = message.id
        fake.send(chunk(first))
        wrote = true
      } else if (message.method === 'session/prompt') {
        const answerFirst = { jsonrpc: '2.0', id: firstPromptId, result: { stopReason: 'end_turn' } }
        const reply = [...(second === undefined ? [] : [chunk(second)]), { jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } }]
        if (when === 'with the answer') fake.send(answerFirst, ...reply)
        else {
          fake.send(answerFirst)
          if (when === 'next tick') setImmediate(() => fake.send(...reply))
          else setTimeout(() => fake.send(...reply), 50)
        }
      } else if (message.id !== undefined) fake.send({ jsonrpc: '2.0', id: message.id, result: {} })
    })
    const sessions = new AcpSessions({
      label: 'Antigravity', usageLimitProvider: 'antigravity', defaultInstanceId: 'acp:fake', questions: new UserQuestionService(),
      connect: (request) => connectAcpProcess(fake.child, request.handlers, { onExit: request.onExit }),
      quirks: { ...AGY, nativeSteerFrom: '1.5.0' },
      store: { saved: () => undefined, setSaved: () => {}, models: () => [], setModels: () => {} },
      launchGeneration: () => 0, signInGeneration: () => 0, markSignedOut: () => {}, signInRequiredMessage: 'Sign in'
    })
    opened.push(sessions)
    let steered = false
    const shown: string[] = []
    const outcome = await sessions.chat({
      threadId: 't', instanceId: 'acp:fake', cwd: process.cwd(), model: 'default', prompt: 'hello', onText: (value) => shown.push(value),
      drainSteer: () => (wrote && !steered ? (steered = true, 'and the tests?') : undefined)
    }).then((text) => ({ text }), (error: unknown) => ({ error: error as { code?: string } }))
    fake.close()
    expect(prompts).toBe(2)
    return { outcome, shown }
  }

  it.each(['with the answer', 'next tick', 'later'] as const)(
    "fails a steer's prompt that answers with the notice alone, written %s, though an earlier prompt answered",
    async (when) => {
      const { outcome, shown } = await steered('Answer one.', AGY_VERIFICATION_REPLY, when)
      expect(outcome).toMatchObject({ error: { code: VERIFICATION_REQUIRED_CODE } })
      expect(shown.some((text) => text.includes('Verification Required'))).toBe(false)
      expect(shown.at(-1)?.trimEnd()).toBe('Answer one.')
    })

  it.each(['with the answer', 'later'] as const)(
    "keeps the first prompt's own held line with it, written before its answer, when the steer's prompt writes nothing (%s)",
    async (when) => {
      const { outcome, shown } = await steered('The symbol is:\n\u26A0', undefined, when)
      expect((outcome as { text?: string }).text?.trimEnd()).toBe('The symbol is:\n\u26A0')
      expect(shown.at(-1)?.trimEnd()).toBe('The symbol is:\n\u26A0')
    })

  it("keeps a first answer that quotes the notice on its last line as an answer, when the steer's prompt writes nothing", async () => {
    const first = `The page says:\n${AGY_VERIFICATION_REPLY}`
    const { outcome, shown } = await steered(first, undefined, 'with the answer')
    expect((outcome as { text?: string }).text?.trimEnd()).toBe(first)
    expect(shown.at(-1)?.trimEnd()).toBe(first)
  })

  it('fails on a first prompt whose own reply is the notice alone, before the steer goes on', async () => {
    const { outcome, shown } = await steered(AGY_VERIFICATION_REPLY, 'Here are the tests.', 'with the answer')
    expect(outcome).toMatchObject({ error: { code: VERIFICATION_REQUIRED_CODE } })
    expect(shown.some((text) => text.includes('Verification Required'))).toBe(false)
  })

  it('shows an Antigravity answer whose last line quotes the notice, once its prompt ends', async () => {
    const reply = `Google may show this line:\n${AGY_VERIFICATION_REPLY}`
    const { outcome, shown } = await turn(AGY, ['Google may show this line:\n', AGY_VERIFICATION_REPLY])
    expect(outcome).toEqual({ text: reply })
    expect(shown.at(-1)).toBe(reply)
  })

  it('leaves the notice as the answer of an agent other than Antigravity, streamed as it came', async () => {
    const { outcome, shown } = await turn(NO_QUIRKS, [AGY_VERIFICATION_REPLY])
    expect(outcome).toEqual({ text: AGY_VERIFICATION_REPLY })
    expect(shown).toEqual([AGY_VERIFICATION_REPLY])
  })
})
