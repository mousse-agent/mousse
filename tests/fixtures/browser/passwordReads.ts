import type { BrowserActionResult, BrowserElement, BrowserObservation, BrowserSessionRecord, BrowserWorkerRequest, BrowserWorkerResponse } from '../../../src/shared/browser/types'

/**
 * An agent reads a sign-in page (`site/password-reads.html`) with every read it has, in either browser: the page holds a
 * password it typed, one a script set, one in a shadow root, one in a frame, and one a "Show password" button turned
 * into a plain field after it was typed. `call` is the browser's own request handler (the worker's broker, or the
 * sidebar's attached backend). Each reply is kept whole, as the agent gets it, so the test can look for any part of a
 * password, or its length, in it.
 */
export const PAGE_PASSWORDS = {
  typed: 'qZ7kX4wV',
  scripted: 'Jm5Rt8Lb',
  shadow: 'Hn2Ys6Dq',
  framed: 'Vc9Pf3Ng',
  flipped: 'Bw4Xk7Mz'
} as const

/** The reads, in the order they run: each name is one reply the agent gets. */
export const PASSWORD_READS = [
  'open', 'fillTyped', 'fillFlipped', 'clickShow', 'refillShown', 'observeVisible', 'observeAll', 'findTextbox', 'findCode',
  'extract', 'extractFlipped', 'extractTyped', 'waitTyped', 'waitFlipped', 'waitScripted'
] as const
export type PasswordRead = typeof PASSWORD_READS[number]

/** Every part of a password (four characters or more) found in `text`, and any run of mask characters (its length). */
export function passwordParts(text: string): string[] {
  const found: string[] = []
  for (const password of Object.values(PAGE_PASSWORDS)) {
    for (let start = 0; start + 4 <= password.length; start += 1) {
      const part = password.slice(start, start + 4)
      if (text.includes(part)) { found.push(`${password}: "${part}"`); break }
    }
  }
  const masks = text.match(/[\u2022\u25cf\u2219\u25e6*]{2,}/g)
  if (masks) found.push(...masks.map((mask) => `mask of ${mask.length}`))
  if (/valueLength/.test(text)) found.push('valueLength')
  return found
}

type Call = (request: BrowserWorkerRequest) => Promise<BrowserWorkerResponse>

export async function readPasswordPage(call: Call, request: (method: BrowserWorkerRequest['method'], params: Record<string, unknown>) => BrowserWorkerRequest, opened: { session: BrowserSessionRecord; observation: BrowserObservation }): Promise<Record<PasswordRead, string>> {
  const { session } = opened
  const replies = { open: JSON.stringify(opened) } as Record<PasswordRead, string>
  const reply = (response: BrowserWorkerResponse) => JSON.stringify(response.ok ? { ok: true, result: response.result } : { ok: false, error: response.error })
  const observe = async (params: Record<string, unknown> = {}) => {
    const read = await call(request('observe', { sessionId: session.id, visibleOnly: false, ...params }))
    if (!read.ok) throw new Error('observe failed: ' + read.error?.message)
    return read.result as BrowserObservation
  }
  const field = (observation: BrowserObservation, name: string): BrowserElement => {
    const found = observation.elements.find((element) => element.role === 'textbox' && (element.name ?? '').includes(name))
    if (!found) throw new Error(`no field ${name}: ${observation.elements.map((element) => `${element.role}:${element.name}`).join(' | ')}`)
    return found
  }
  const act = async (action: Record<string, unknown>, target: (observation: BrowserObservation) => BrowserElement) => {
    const observation = await observe()
    const response = await call(request('act', {
      requestId: 'req_pw_' + Math.random().toString(36).slice(2), sessionId: session.id, tabId: observation.tabId, generation: observation.generation,
      observationId: observation.observationId, controlLeaseId: session.controlLeaseId, timeoutMs: 10_000,
      action: { ...action, target: { kind: 'ref', ref: target(observation).ref } }
    }))
    return response
  }
  replies.fillTyped = reply(await act({ type: 'fill', text: PAGE_PASSWORDS.typed }, (observation) => field(observation, 'Typed code')))
  replies.fillFlipped = reply(await act({ type: 'fill', text: PAGE_PASSWORDS.flipped }, (observation) => field(observation, 'Passphrase')))
  const clicked = await act({ type: 'click' }, (observation) => {
    const button = observation.elements.find((element) => element.role === 'button' && element.name === 'Show')
    if (!button) throw new Error('no Show button')
    return button
  })
  replies.clickShow = reply(clicked)
  // A fill of the shown field the page refuses: what the field still shows is the password, never quoted.
  replies.refillShown = reply(await act({ type: 'fill', text: 'zz' }, (observation) => field(observation, 'Passphrase')))
  replies.observeVisible = JSON.stringify(await observe({ visibleOnly: true }))
  const all = await observe()
  replies.observeAll = JSON.stringify(all)
  replies.findTextbox = reply(await call(request('find', { sessionId: session.id, role: 'textbox', visibleOnly: false, maxResults: 50 })))
  replies.findCode = reply(await call(request('find', { sessionId: session.id, name: 'code', visibleOnly: false, maxResults: 50 })))
  replies.extract = reply(await call(request('extract', { sessionId: session.id, visibleOnly: false })))
  replies.extractFlipped = reply(await call(request('extract', { sessionId: session.id, observationId: all.observationId, ref: field(all, 'Passphrase').ref })))
  const again = await observe()
  replies.extractTyped = reply(await call(request('extract', { sessionId: session.id, observationId: again.observationId, ref: field(again, 'Typed code').ref })))
  // A wait for a password's text is never met: it would tell the agent the guess was right.
  const wait = async (text: string) => {
    const response = await call(request('wait', { sessionId: session.id, condition: { type: 'text', text }, timeoutMs: 300 }))
    return JSON.stringify({ met: response.ok, reply: response.ok ? response.result : response.error })
  }
  replies.waitTyped = await wait(PAGE_PASSWORDS.typed)
  replies.waitFlipped = await wait(PAGE_PASSWORDS.flipped)
  replies.waitScripted = await wait(PAGE_PASSWORDS.scripted)
  return replies
}
