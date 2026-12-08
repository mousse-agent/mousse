import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { agyLastError } from '../../src/mms/harness/acp/presets/antigravity/nativeError'
import { acpVerificationReply, googleVerifyUrl } from '../../src/mms/harness/acp/stopReason'
import { VERIFICATION_REQUIRED_CODE } from '../../src/shared/harness/verification'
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

describe("agy's verification notice sent as its answer", () => {
  it.each([
    ['the whole reply', AGY_VERIFICATION_REPLY],
    ['the whole reply, between blank lines', `\n${AGY_VERIFICATION_REPLY}\n`],
    ['the last line after what agy wrote first', `Reading the repository.\n\n${AGY_VERIFICATION_REPLY}`],
    ['with the emoji form of the sign', '⚠️ Verification Required']
  ])('is the verification error, not an answer: %s', (_, reply) => {
    const error = acpVerificationReply(reply, 'Antigravity', 'antigravity')
    expect(error).toMatchObject({ code: VERIFICATION_REQUIRED_CODE, errorInfo: { category: 'denied', retryable: false } })
    expect(error!.message).toMatch(/^Google asks you to verify your Antigravity account\./)
  })

  it.each([
    ['a reply that only mentions it before going on', `The page said "⚠ Verification Required" earlier.\n\nThe build passes now.`],
    ['a heading without the sign', 'Verification Required'],
    ['an ordinary answer', 'Done.']
  ])('leaves %s as the answer', (_, reply) => {
    expect(acpVerificationReply(reply, 'Antigravity', 'antigravity', () => AGY_VERIFICATION_ERROR_TEXT)).toBeUndefined()
  })

  it("links Google's verify page from the error agy recorded, and reads that record only for the notice", () => {
    let reads = 0
    const read = () => { reads += 1; return AGY_VERIFICATION_ERROR_TEXT }
    expect(acpVerificationReply('Done.', 'Antigravity', 'antigravity', read)).toBeUndefined()
    expect(reads).toBe(0)
    const error = acpVerificationReply(AGY_VERIFICATION_REPLY, 'Antigravity', 'antigravity', read)!
    expect(reads).toBe(1)
    expect(error.message).toBe(`Google asks you to verify your Antigravity account. Open the link to verify, then retry: ${VERIFY_URL}`)
    expect(error.details).toMatchObject({ provider: 'antigravity', status: 403, verifyUrl: VERIFY_URL })
  })

  it('still fails with what to do when the record is missing, unreadable or names no link', () => {
    for (const read of [() => undefined, () => { throw new Error('locked') }, () => 'Verification Required\u0012>PERMISSION_DENIED (code 403): Verify your account to continue.']) {
      const error = acpVerificationReply(AGY_VERIFICATION_REPLY, 'Antigravity', 'antigravity', read)!
      expect(error.code).toBe(VERIFICATION_REQUIRED_CODE)
      expect(error.message).toMatch(/verify your Antigravity account\. Sign in to that Google account/)
      expect((error.details as { verifyUrl?: string }).verifyUrl).toBeUndefined()
    }
  })
})

describe("Google's verify link in agy's recorded error", () => {
  it('reads validation_url from the JSON body', () => {
    expect(googleVerifyUrl(AGY_VERIFICATION_ERROR_TEXT)).toBe(VERIFY_URL)
  })

  it.each([
    ['a link that is not on Google account pages', 'https://accounts.google.com.evil.example/verify'],
    ['a plain http link', 'http://accounts.google.com/v3/signin/continue?plt=x'],
    ['a script', 'javascript:alert(1)']
  ])('keeps no link for %s', (_, url) => {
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
})
