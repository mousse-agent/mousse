import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { methods, PROTOCOL_VERSION } from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, it } from 'vitest'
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
