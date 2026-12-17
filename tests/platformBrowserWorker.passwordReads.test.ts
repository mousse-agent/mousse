/**
 * No read an agent has of a page shows a password's value or its length, in Mousse's own Chrome: a password it typed,
 * one a script set, one in a shadow root, one in a frame, and one a "Show" button turned into a plain field after it was
 * typed (`fixtures/browser/passwordReads.ts`). The sidebar runs the same reads in `attachedFormFixes-electron.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BrowserObservation, BrowserSessionRecord } from '../src/shared/browser/types'
import { createInProcessBroker, ensureManagedChrome, startCrossOriginFixtureSite, workerRequest } from './fixtures/browser/harness'
import { PASSWORD_READS, passwordParts, readPasswordPage, type PasswordRead } from './fixtures/browser/passwordReads'

const chrome = await ensureManagedChrome()

describe.skipIf(!chrome.ok)("an agent's reads of a sign-in page in Mousse's own Chrome", () => {
  let closeSite: () => Promise<void> = async () => undefined
  let broker: Awaited<ReturnType<typeof createInProcessBroker>>['broker'] | undefined
  let replies: Record<PasswordRead, string>
  const profile = 'profile_password_reads'

  beforeAll(async () => {
    // The frame is from another site, so Chrome runs it apart from the page: Mousse's own Chrome reads such frames too.
    const site = await startCrossOriginFixtureSite()
    closeSite = site.close
    broker = (await createInProcessBroker({ chromeExtraArgs: ['--host-resolver-rules=MAP foo.test 127.0.0.1'] })).broker
    const opened = await broker.call(workerRequest(profile, 'session.open', { url: `${site.parentOrigin}/password-reads.html` }))
    if (!opened.ok) throw new Error(JSON.stringify(opened.error))
    replies = await readPasswordPage((request) => broker!.call(request), (method, params) => workerRequest(profile, method, params),
      opened.result as { session: BrowserSessionRecord; observation: BrowserObservation })
  }, 120_000)
  afterAll(async () => {
    await broker?.close()
    await closeSite()
  })

  it.each(PASSWORD_READS)('%s shows no part of any password, and no length', (read) => {
    expect(passwordParts(replies[read])).toEqual([])
  })

  it('typed both passwords and pressed Show', () => {
    for (const read of ['fillTyped', 'fillFlipped', 'clickShow'] as const) expect(JSON.parse(replies[read]).ok, replies[read]).toBe(true)
  })

  it('never meets a wait for a password\'s text', () => {
    for (const read of ['waitTyped', 'waitFlipped', 'waitScripted'] as const) expect(JSON.parse(replies[read]).met, read).toBe(false)
  })

  it('still lists each password field by its name, as a secret field', () => {
    const observation = JSON.parse(replies.observeAll) as BrowserObservation
    for (const name of ['Typed code', 'Scripted code', 'Shadow code', 'Frame code', 'Passphrase', 'Current code']) {
      const field = observation.elements.find((element) => element.role === 'textbox' && element.name === name)
      expect(field, name).toBeDefined()
      expect(field!.states, name).toContain('secret')
    }
  })

  it('lists an ordinary field in a form kept out of autofill with autocomplete=new-password, with its text', () => {
    const street = (JSON.parse(replies.observeAll) as BrowserObservation).elements.find((element) => element.role === 'textbox' && element.name === 'Street')
    expect(street?.text).toBe('12 Main St')
    expect(street?.states).not.toContain('secret')
  })
})
