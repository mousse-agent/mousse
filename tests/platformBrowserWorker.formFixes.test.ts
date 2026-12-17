/**
 * An agent fills a sign-up form (`site/agent-form.html`) in Mousse's own Chrome, and the page shows what it took:
 * - an empty fill clears the field;
 * - typed text goes after the text already in a field the agent had not put its caret in;
 * - key combinations reach the page's handlers with their modifiers (Control+A selects the field, Control+Enter sends);
 * - a rich editor gets the text once and is read back by its text; a masked field reports what the page made of it.
 * The sidebar's tabs run the same steps in `attachedFormFixes-electron.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { BrowserActionResult, BrowserElement, BrowserObservation, BrowserSessionRecord } from '../src/shared/browser/types'
import { createInProcessBroker, ensureManagedChrome, startFixtureSite, workerRequest } from './fixtures/browser/harness'

const chrome = await ensureManagedChrome()

/** What the page took, from its "Form state" box: `field=[value]` per line. */
function pageState(observation: BrowserObservation): Record<string, string> {
  const box = observation.elements.find((element) => element.role === 'StaticText' && (element.name ?? '').startsWith('name=['))
  return Object.fromEntries([...(box?.name ?? '').matchAll(/(\w+)=\[([^\]]*)\]/g)].map((match) => [match[1]!, match[2]!]))
}

/** The key combinations the page's "Key log" received, each as "Control+a in #name". */
function keyLog(observation: BrowserObservation): string {
  return observation.elements.filter((element) => element.role === 'StaticText' && / in #/.test(element.name ?? '')).map((element) => element.name).join('\n')
}

function byName(observation: BrowserObservation, name: string, role = 'textbox'): BrowserElement {
  const found = observation.elements.find((element) => element.role === role && (element.name ?? '').includes(name))
  if (!found) throw new Error(`missing ${role} ${name}: ${observation.elements.map((element) => `${element.role}:${element.name}`).join(' | ')}`)
  return found
}

describe.skipIf(!chrome.ok)("an agent fills a form in Mousse's own Chrome", () => {
  let origin = ''
  let closeSite: () => Promise<void> = async () => undefined
  let broker: Awaited<ReturnType<typeof createInProcessBroker>>['broker'] | undefined
  let session: BrowserSessionRecord
  let observation: BrowserObservation
  let step = 0
  const profile = 'profile_form_fixes'

  beforeAll(async () => {
    const site = await startFixtureSite()
    origin = site.origin
    closeSite = site.close
    broker = (await createInProcessBroker()).broker
    const opened = await broker.call(workerRequest(profile, 'session.open', { url: `${origin}/agent-form.html` }))
    if (!opened.ok) throw new Error(JSON.stringify(opened.error))
    const payload = opened.result as { session: BrowserSessionRecord; observation: BrowserObservation }
    session = payload.session
    observation = payload.observation
  }, 120_000)
  afterAll(async () => {
    await broker?.close()
    await closeSite()
  })

  async function observe(): Promise<BrowserObservation> {
    const read = await broker!.call(workerRequest(profile, 'observe', { sessionId: session.id, tabId: observation.tabId, visibleOnly: false }))
    if (!read.ok) throw new Error(JSON.stringify(read.error))
    return read.result as BrowserObservation
  }

  /** One step on the latest reading of the page; the page is read again after it, failed or not. */
  async function act(action: Record<string, unknown>): Promise<{ ok: boolean; result?: BrowserActionResult; error?: { code?: string; message?: string } }> {
    step += 1
    const response = await broker!.call(workerRequest(profile, 'act', {
      requestId: `form_${step}`, sessionId: session.id, tabId: observation.tabId, generation: observation.generation,
      observationId: observation.observationId, controlLeaseId: session.controlLeaseId, timeoutMs: 10_000, action
    }))
    observation = await observe()
    return { ok: response.ok, result: response.result as BrowserActionResult | undefined, error: response.error }
  }
  const ref = (name: string, role?: string) => ({ kind: 'ref', ref: byName(observation, name, role).ref })

  it('fills a field, then clears it with an empty fill', async () => {
    const filled = await act({ type: 'fill', target: ref('Full name'), text: 'Ada Lovelace' })
    expect(filled.ok, JSON.stringify(filled.error)).toBe(true)
    expect(pageState(observation).name).toBe('Ada Lovelace')
    const cleared = await act({ type: 'fill', target: ref('Full name'), text: '' })
    expect(cleared.ok, JSON.stringify(cleared.error)).toBe(true)
    expect(cleared.result?.outcome).toBe('verified')
    expect(pageState(observation).name).toBe('')
  }, 60_000)

  it('types after the text already in a field, not where the click landed', async () => {
    // The notes hold three lines; a click in the box's middle lands in the second.
    const typed = await act({ type: 'type', target: ref('Notes'), text: ' The end.' })
    expect(typed.ok, JSON.stringify(typed.error)).toBe(true)
    expect(pageState(observation).notes).toBe('First line of the notes\nSecond line of the notes\nThird line of the notes The end.')
  }, 60_000)

  it('presses Control+A as a combination the page sees, so typing replaces the field', async () => {
    expect((await act({ type: 'fill', target: ref('Full name'), text: 'Ada Lovelace' })).ok).toBe(true)
    const selected = await act({ type: 'key', target: ref('Full name'), key: 'Control+a' })
    expect(selected.ok, JSON.stringify(selected.error)).toBe(true)
    expect(keyLog(observation)).toContain('Control+a in #name')
    const typed = await act({ type: 'type', target: ref('Full name'), text: 'Grace Hopper' })
    expect(typed.ok, JSON.stringify(typed.error)).toBe(true)
    expect(pageState(observation).name).toBe('Grace Hopper')
  }, 60_000)

  it('presses Control+Enter, Shift+Tab and Control+Z with their modifiers', async () => {
    const undone = await act({ type: 'key', target: ref('Full name'), key: 'Control+z' })
    expect(undone.ok, JSON.stringify(undone.error)).toBe(true)
    expect(keyLog(observation)).toContain('Control+z in #name')
    // Undone, by as much as Chromium groups the typing into one step.
    expect(pageState(observation).name).not.toBe('Grace Hopper')
    const back = await act({ type: 'key', target: ref('Phone'), key: 'Shift+Tab' })
    expect(back.ok, JSON.stringify(back.error)).toBe(true)
    expect(keyLog(observation)).toContain('Shift+Tab in #phone')
    const sent = await act({ type: 'key', target: ref('Bio'), key: 'Control+Enter' })
    expect(sent.ok, JSON.stringify(sent.error)).toBe(true)
    expect(keyLog(observation)).toContain('Control+Enter in #bio')
    expect(pageState(observation).submitted).toBe('Ctrl+Enter')
  }, 60_000)

  it('fills a rich editor once and reads it back by its text, then types at its end and clears it', async () => {
    const filled = await act({ type: 'fill', target: ref('Bio'), text: 'Hello world' })
    expect(filled.ok, JSON.stringify(filled.error)).toBe(true)
    expect(filled.result?.outcome).toBe('verified')
    expect(pageState(observation).bio).toBe('Hello world')
    const replaced = await act({ type: 'fill', target: ref('Bio'), text: 'Second text' })
    expect(replaced.result?.outcome).toBe('verified')
    expect(pageState(observation).bio).toBe('Second text')
    // Another field takes the keyboard: typing into the editor again goes after its text.
    expect((await act({ type: 'fill', target: ref('Full name'), text: 'Ada' })).ok).toBe(true)
    const typed = await act({ type: 'type', target: ref('Bio'), text: ' and more' })
    expect(typed.ok, JSON.stringify(typed.error)).toBe(true)
    expect(pageState(observation).bio).toBe('Second text and more')
    const cleared = await act({ type: 'fill', target: ref('Bio'), text: '' })
    expect(cleared.result?.outcome).toBe('verified')
    expect(pageState(observation).bio).toBe('')
  }, 60_000)

  it('reports what a masked field shows instead of failing the fill', async () => {
    const filled = await act({ type: 'fill', target: ref('Phone'), text: '5551234567' })
    expect(filled.ok, JSON.stringify(filled.error)).toBe(true)
    expect(filled.result?.outcome).toBe('unverified')
    expect(filled.result?.message).toContain('"(555) 123-4567"')
    expect(pageState(observation).phone).toBe('(555) 123-4567')
  }, 60_000)

  it('never says what a password field shows, even when a fill aimed at its wrapper typed into it', async () => {
    expect((await act({ type: 'navigate', url: `${origin}/password-wrapper.html` })).ok).toBe(true)
    const filled = await act({ type: 'fill', target: ref('Secret wrapper', 'group'), text: 'hunter2' })
    expect(filled.ok, JSON.stringify(filled.error)).toBe(true)
    // The field kept four characters: a read-back would have quoted them.
    expect(filled.result?.outcome).toBe('unverified')
    expect(JSON.stringify(filled.result)).not.toMatch(/hunt|"4"|length/)
  }, 60_000)

  it("never quotes a saved password back, even when its field tells the page's scripts it shows other text", async () => {
    expect((await act({ type: 'navigate', url: `${origin}/password-faked-type.html` })).ok).toBe(true)
    const filled = await act({ type: 'fill', target: ref('Site password'), text: 'hunter2', secret: 'SITE_PASSWORD', signInOrigin: origin })
    expect(filled.ok, JSON.stringify(filled.error)).toBe(true)
    expect(filled.result?.outcome).toBe('unverified')
    expect(JSON.stringify(filled.result)).not.toMatch(/hunter|unter2/)
  }, 60_000)
})
