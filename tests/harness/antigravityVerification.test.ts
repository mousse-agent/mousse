import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it } from 'vitest'
import { connectAcpProcess } from '../../src/mms/harness/acp/connection'
import { agyLastError } from '../../src/mms/harness/acp/presets/antigravity/nativeError'
import { NO_QUIRKS, type AcpQuirks } from '../../src/mms/harness/acp/quirks'
import { AcpSessions } from '../../src/mms/harness/acp/session'
import { acpVerificationReply, googleVerifyUrl, noticeTailStart } from '../../src/mms/harness/acp/stopReason'
import { UserQuestionService } from '../../src/mms/orchestrator/UserQuestionService'
import { inProcessAgent } from '../../src/mms/run/testkit/acpAgent'
import { googleAccountsUrl, VERIFICATION_REQUIRED_CODE } from '../../src/shared/harness/verification'
import { AGY_VERIFICATION_ERROR_TEXT, AGY_VERIFICATION_REPLY, VERIFY_URL } from '../fixtures/agyVerification'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A saved conversation as agy 1.5 keeps it (`<app data>/conversations/<session>.db`), with `steps` as `[type, payload]`. */
function conversation(sessionId: string, steps: Array<[number, string]>): string {
  const appData = mkdtempSync(join(tmpdir(), 'mousse-agy-appdata-'))
  dirs.push(appData)
  mkdirSync(join(appData, 'conversations'))
  const db = new DatabaseSync(join(appData, 'conversations', `${sessionId}.db`))
  db.exec('CREATE TABLE `steps` (`idx` integer,`step_type` integer NOT NULL DEFAULT 0,`status` integer NOT NULL DEFAULT 0,`step_payload` blob,PRIMARY KEY (`idx`))')
  const insert = db.prepare('INSERT INTO steps(idx, step_type, status, step_payload) VALUES (?, ?, 3, ?)')
  // The step's protobuf framing comes before its text, as agy writes it.
  steps.forEach(([type, text], index) => insert.run(index, type, Buffer.concat([Buffer.from([0x08, type, 0x20, 0x03, 0x2a]), Buffer.from(text, 'utf8')])))
  db.close()
  return appData
}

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
const MESSAGE = 'Google asks you to verify the Google account Antigravity uses. Verify it, then retry.'

describe("agy's verification notice sent as its answer", () => {
  it.each([
    ['the whole reply', AGY_VERIFICATION_REPLY],
    ['the whole reply, between blank lines', `\n${AGY_VERIFICATION_REPLY}\n`],
    ['with the emoji form of the sign', '\u26A0\uFE0F Verification Required']
  ])('is the verification error on its own word when it is %s', (_, reply) => {
    const error = acpVerificationReply(reply, 'Antigravity', 'antigravity', () => undefined)
    expect(error).toMatchObject({ code: VERIFICATION_REQUIRED_CODE, message: MESSAGE, errorInfo: { category: 'denied', retryable: false } })
  })

  it.each([
    ['the words alone, outside an error body', 'Verification Required: VALIDATION_REQUIRED was mentioned in a log line'],
    ['another reason, with the words elsewhere', AGY_VERIFICATION_ERROR_TEXT.replaceAll('"reason": "VALIDATION_REQUIRED"', '"reason": "ACCESS_DENIED"').replace('"validation_error_message"', '"note": "VALIDATION_REQUIRED", "validation_error_message"')],
    ['the reason on a detail of another type', AGY_VERIFICATION_ERROR_TEXT.replace('type.googleapis.com/google.rpc.ErrorInfo', 'type.googleapis.com/google.rpc.DebugInfo')],
    ['the reason on a detail with no type', AGY_VERIFICATION_ERROR_TEXT.replace('"@type": "type.googleapis.com/google.rpc.ErrorInfo",', '')],
    ['a 400 body with an untyped detail of that reason', AGY_VERIFICATION_ERROR_TEXT.replaceAll('"code": 403', '"code": 400').replace('"@type": "type.googleapis.com/google.rpc.ErrorInfo",', '')],
    ['a 400 body with a typed ErrorInfo of that reason', AGY_VERIFICATION_ERROR_TEXT.replaceAll('"code": 403', '"code": 400')],
    ['a 403 of another status', AGY_VERIFICATION_ERROR_TEXT.replace('"status": "PERMISSION_DENIED"', '"status": "INVALID_ARGUMENT"')]
  ])("does not take %s in agy's record as Google's refusal", (_, record) => {
    expect(acpVerificationReply(`Reading the repository.\n\n${AGY_VERIFICATION_REPLY}`, 'Antigravity', 'antigravity', () => record)).toBeUndefined()
  })

  it("takes an ErrorInfo with reason VALIDATION_REQUIRED as Google's refusal, also without a usable link", () => {
    const record = AGY_VERIFICATION_ERROR_TEXT.replaceAll(VERIFY_URL.replaceAll('&', '\\u0026'), 'javascript:alert(1)')
    const error = acpVerificationReply(`Reading the repository.\n\n${AGY_VERIFICATION_REPLY}`, 'Antigravity', 'antigravity', () => record)
    expect(error).toMatchObject({ code: VERIFICATION_REQUIRED_CODE })
    expect((error!.details as { verifyUrl?: string }).verifyUrl).toBeUndefined()
  })

  it("after other text, is the error only when agy's record says Google refused the prompt for verification", () => {
    const reply = `Reading the repository.\n\n${AGY_VERIFICATION_REPLY}`
    expect(acpVerificationReply(reply, 'Antigravity', 'antigravity', () => AGY_VERIFICATION_ERROR_TEXT)).toMatchObject({ code: VERIFICATION_REQUIRED_CODE })
    for (const record of [() => undefined, () => 'RESOURCE_EXHAUSTED (code 429): Individual quota reached.', () => { throw new Error('locked') }])
      expect(acpVerificationReply(reply, 'Antigravity', 'antigravity', record)).toBeUndefined()
  })

  it.each([
    ['a reply that only mentions it before going on', `The page said "${AGY_VERIFICATION_REPLY}" earlier.\n\nThe build passes now.`],
    ['a heading without the sign', 'Verification Required'],
    ['an ordinary answer', 'Done.']
  ])('leaves %s as the answer', (_, reply) => {
    expect(acpVerificationReply(reply, 'Antigravity', 'antigravity', () => AGY_VERIFICATION_ERROR_TEXT)).toBeUndefined()
  })

  it("keeps Google's verify link out of the words: only in details, for the Verify account link", () => {
    let reads = 0
    const read = () => { reads += 1; return AGY_VERIFICATION_ERROR_TEXT }
    expect(acpVerificationReply('Done.', 'Antigravity', 'antigravity', read)).toBeUndefined()
    expect(reads).toBe(0)
    const error = acpVerificationReply(AGY_VERIFICATION_REPLY, 'Antigravity', 'antigravity', read)!
    expect(error.message).toBe(MESSAGE)
    expect(error.message).not.toContain('accounts.google.com')
    expect(error.details).toMatchObject({ provider: 'antigravity', status: 403, verifyUrl: VERIFY_URL })
  })
})

describe('what a streaming reply shows before it ends', () => {
  // The reply so far, and how much of it is safe to show: a last line that may still become the notice waits.
  it.each([
    ['', 0],
    ['Done.', 5],
    ['Done.\n', 6],
    ['Done.\n   ', 6],
    ['Done.\n\u26A0', 6],
    ['Done.\n\u26A0 Verif', 6],
    ['Done.\n  \u26A0  Verification Required  ', 6],
    ['Done.\n\u26A0\uFE0F Verification', 6],
    ['\u26A0 Verification Required', 0],
    // Every form the detector reads as the notice is held, with what agy may write after it.
    ['\u26A0 Verification Required\n', 0],
    ['\u26A0 Verification Required\n\n  ', 0],
    ['\u26A0Verification Required', 0],
    ['\u26A0Verif', 0],
    ['Done.\n\u26A0Verification Required\n', 6],
    ['Done.\n\u26A0 VERIFICATION REQUIRED', 6],
    // Whitespace after the last line break may be followed by the notice; trailing spaces on an answer's line wait too.
    ['Done.\n\n', 'all'],
    ['Done.  ', 5],
    ['Done.\n\u26A0 Verification Required, as agy says', 'all'],
    ['Done.\n\u26A0 Warning: disk full', 'all'],
    ['A \u26A0 Verification Required', 'all']
  ])('%j shows its first %s characters', (text, shown) => {
    expect(noticeTailStart(text)).toBe(shown === 'all' ? text.length : shown)
  })
})

describe('a reply streamed through the ACP sessions', () => {
  const opened: AcpSessions[] = []
  afterEach(() => {
    for (const sessions of opened.splice(0)) sessions.stop()
  })
  // Antigravity's quirk alone (its other quirks need its model options); its service is tested in antigravityLifecycle.
  const AGY = { ...NO_QUIRKS, verificationNotice: true }

  /** An agent that writes `chunks` and ends the prompt normally; `record` is what its saved conversation says. */
  async function turn(quirks: AcpQuirks, chunks: string[], record?: string) {
    const agent = inProcessAgent((app) => {
      app
        .onRequest(methods.agent.initialize, () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {}, authMethods: [] }))
        .onRequest(methods.agent.session.new, () => ({ sessionId: SESSION }) as never)
        .onRequest(methods.agent.session.prompt, async (c) => {
          for (const text of chunks) await c.client.notify(methods.client.session.update, { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } })
          return { stopReason: 'end_turn' as const }
        })
    })
    const reads: string[] = []
    const sessions = new AcpSessions({
      label: 'Antigravity', usageLimitProvider: 'antigravity', defaultInstanceId: 'acp:fake', questions: new UserQuestionService(),
      connect: (request) => Object.assign(agent.connect(request), { nativeError: (sessionId: string) => { reads.push(sessionId); return record } }),
      quirks,
      store: { saved: () => undefined, setSaved: () => {}, models: () => [], setModels: () => {} },
      launchGeneration: () => 0, signInGeneration: () => 0, markSignedOut: () => {}, signInRequiredMessage: 'Sign in'
    })
    opened.push(sessions)
    const shown: string[] = []
    const outcome = await sessions.chat({ threadId: 't', instanceId: 'acp:fake', cwd: process.cwd(), model: 'default', prompt: 'hello', onText: (value) => shown.push(value) })
      .then((text) => ({ text }), (error: unknown) => ({ error: error as { code?: string; details?: { verifyUrl?: string } } }))
    return { outcome, shown, reads }
  }

  it.each([
    ['the whole reply, in pieces', ['\u26A0 Verif', 'ication Required'], undefined, ''],
    ['after what agy wrote first', ['Reading the repository.\n\n', '\u26A0 Verification', ' Required'], AGY_VERIFICATION_ERROR_TEXT, 'Reading the repository.\n\n']
  ])("never shows agy's notice on Antigravity, %s: the turn fails with the verification error", async (_, chunks, record, last) => {
    const { outcome, shown, reads } = await turn(AGY, chunks, record)
    expect(outcome).toMatchObject({ error: { code: VERIFICATION_REQUIRED_CODE } })
    expect(shown.some((text) => text.includes('\u26A0'))).toBe(false)
    expect(shown.at(-1) ?? '').toBe(last)
    expect(reads).toEqual([SESSION])
    if (record) expect((outcome as { error: { details?: { verifyUrl?: string } } }).error.details?.verifyUrl).toBe(VERIFY_URL)
  })

  /**
   * agy 1.5 over its stdio, with a native steer: the first prompt writes `first`, then answers once the steer's prompt
   * arrives; the steer's prompt writes `second` (when given) at `when` after that answer, and answers. The order on the
   * wire is exact, as Mousse reads it from a real agy.
   */
  async function steered(first: string, second: string | undefined, when: 'with the answer' | 'next tick' | 'later', record?: () => string | undefined) {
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
      connect: (request) => Object.assign(connectAcpProcess(fake.child, request.handlers, { onExit: request.onExit }), { nativeError: record ?? (() => { throw new Error('database is locked') }) }),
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
    "fails a steer's prompt that answers with the notice alone, written %s, though an earlier prompt answered and agy's record is unreadable",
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
    const { outcome, shown } = await steered(first, undefined, 'with the answer', () => undefined)
    expect((outcome as { text?: string }).text?.trimEnd()).toBe(first)
    expect(shown.at(-1)?.trimEnd()).toBe(first)
  })

  it('fails on a first prompt whose own reply is the notice alone, before the steer goes on', async () => {
    const { outcome, shown } = await steered(AGY_VERIFICATION_REPLY, 'Here are the tests.', 'with the answer')
    expect(outcome).toMatchObject({ error: { code: VERIFICATION_REQUIRED_CODE } })
    expect(shown.some((text) => text.includes('Verification Required'))).toBe(false)
  })

  it("shows an Antigravity answer whose last line quotes the notice, when agy's record does not back it", async () => {
    const reply = `Google may show this line:\n${AGY_VERIFICATION_REPLY}`
    const { outcome, shown } = await turn(AGY, ['Google may show this line:\n', AGY_VERIFICATION_REPLY])
    expect(outcome).toEqual({ text: reply })
    expect(shown.at(-1)).toBe(reply)
  })

  it('leaves the notice as the answer of an agent other than Antigravity, unread and streamed as it came', async () => {
    const { outcome, shown, reads } = await turn(NO_QUIRKS, [AGY_VERIFICATION_REPLY], AGY_VERIFICATION_ERROR_TEXT)
    expect(outcome).toEqual({ text: AGY_VERIFICATION_REPLY })
    expect(shown).toEqual([AGY_VERIFICATION_REPLY])
    expect(reads).toEqual([])
  })
})

describe("Google's verify link in agy's recorded error", () => {
  it('reads validation_url from the JSON body', () => {
    expect(googleVerifyUrl(AGY_VERIFICATION_ERROR_TEXT)).toBe(VERIFY_URL)
  })

  it.each([
    ['a link that is not on Google account pages', 'https://accounts.google.com.evil.example/verify'],
    ['a plain http link', 'http://accounts.google.com/v3/signin/continue?plt=x'],
    ['a blob address with Google’s origin', 'blob:https://accounts.google.com/0f1e2d3c'],
    ['a script', 'javascript:alert(1)']
  ])('keeps no link for %s', (_, url) => {
    expect(googleAccountsUrl(url)).toBeUndefined()
    expect(googleVerifyUrl(AGY_VERIFICATION_ERROR_TEXT.replaceAll(VERIFY_URL.replaceAll('&', '\\u0026'), url))).toBeUndefined()
  })

  it('keeps no link for another 403 reason', () => {
    expect(googleVerifyUrl(AGY_VERIFICATION_ERROR_TEXT.replaceAll('VALIDATION_REQUIRED', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT'))).toBeUndefined()
  })
})

describe("agy's saved conversation", () => {
  it("reads the error step that ended the session's last prompt", () => {
    const appData = conversation(SESSION, [[14, 'user input'], [15, 'planner reply'], [17, AGY_VERIFICATION_ERROR_TEXT]])
    expect(googleVerifyUrl(agyLastError(appData, SESSION)!)).toBe(VERIFY_URL)
  })

  it('reads nothing when the last step is not an error, or for another or a malformed session', () => {
    const appData = conversation(SESSION, [[17, AGY_VERIFICATION_ERROR_TEXT], [15, 'planner reply']])
    expect(agyLastError(appData, SESSION)).toBeUndefined()
    expect(agyLastError(appData, '00000000-0000-0000-0000-000000000000')).toBeUndefined()
    expect(agyLastError(appData, '../conversations/x')).toBeUndefined()
  })

  it('skips an error step larger than it reads, rather than loading it', () => {
    const appData = conversation(SESSION, [[17, AGY_VERIFICATION_ERROR_TEXT + 'x'.repeat(70_000)]])
    expect(agyLastError(appData, SESSION)).toBeUndefined()
  })
})
