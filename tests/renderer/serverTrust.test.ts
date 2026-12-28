import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatGroupJoin } from '../../src/renderer/stores/chatGroupJoin'
import { serverCreation } from '../../src/renderer/stores/serverGroupCreation'

const fingerprint = 'a'.repeat(64)
const host = 'spaces.example:8443'
const coded = (code: string) => Object.assign(new Error(code), { code })
type Answers = Record<string, (input: Record<string, unknown>, saved: { known: boolean }) => unknown>

/** The client of a profile that knows no server. `known` is what it has saved: only `groups.server.trust` changes it. */
function client(answers: Answers = {}) {
  const saved = { known: false }
  const defaults: Answers = {
    'groups.join.preview': () => ({
      kind: 'standalone', host: 'https://' + host, fingerprint, expires: Date.now() + 3600e3, trust: saved.known ? 'known' : 'new'
    }),
    'groups.server.review': () => ({ candidateId: 'reviewed', host, fingerprint, network: 'private', expires: Date.now() + 60e3 }),
    'groups.server.trust': () => {
      saved.known = true
      return { state: 'trusted' }
    },
    'groups.join': ({ operationId }) => ({ operationId, state: 'pending', comparison: 'c'.repeat(12), expires: Date.now() + 3600e3 }),
    'groups.protect': () => ({ codeHandle: 'held' }),
    'groups.connect': () => ({
      candidateId: saved.known ? 'known' : 'unknown', host, fingerprint, trust: saved.known ? 'verified' : 'new', capabilities: ['create']
    }),
    'groups.confirm': () => ({ state: 'ready', serverHandle: 'server' })
  }
  const call = vi.fn(async (method: string, input: Record<string, unknown>) => (answers[method] ?? defaults[method])(input, saved))
  const asked = () => call.mock.calls.map(([method]) => method)
  const inputs = (method: string) => call.mock.calls.filter(([m]) => m === method).map(([, input]) => input)
  return { call, saved, asked, inputs }
}
afterEach(() => vi.useRealTimers())

describe('joining on a private server this profile does not know', () => {
  async function joining(answers?: Answers, trusts = true) {
    const native = client(answers)
    const port = chatGroupJoin('chat:p', native.call as never, undefined, trusts ? (native.call as never) : undefined)
    const operationId = 'op'
    const preview = port['groups.connect']({ intent: 'join', locator: 'invitation', operationId, codeHandle: port.protectInput('msj2_link') })
    const { candidateId } = await preview
    const confirm = (more: { decision: 'connect' } | { decision: 'trust'; fingerprint: string }) =>
      port['groups.confirm']({ operationId, candidateId, ...more })
    return { ...native, port, preview: await preview, confirm, candidateId, operationId }
  }

  it('shows the link first, then what the server answered, and applies only after it is trusted', async () => {
    const { preview, confirm, asked, inputs, port, candidateId, operationId } = await joining()
    expect(preview).toMatchObject({ host, fingerprint, trust: 'new' })
    expect(asked()).toEqual(['groups.join.preview'])
    await expect(confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'trust', server: { host, fingerprint, network: 'private' } })
    // Nobody trusted anything yet: the link and the review are not enough to join.
    expect(asked()).not.toContain('groups.server.trust')
    await expect(port['groups.join']({ opId: operationId, candidateId, displayName: 'Jo' })).rejects.toBeTruthy()
    await expect(confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ state: 'ready' })
    expect(inputs('groups.server.trust')).toEqual([{ operationId: expect.any(String), candidateId: 'reviewed', fingerprint }])
    await expect(port['groups.join']({ opId: operationId, candidateId, displayName: 'Jo' })).resolves.toMatchObject({ state: 'pending' })
  })

  it('cannot trust before the review, or another fingerprint than the reviewed one', async () => {
    const { confirm, asked } = await joining()
    await expect(confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ state: 'failed', errorCode: 'trust_failed' })
    await confirm({ decision: 'connect' })
    await expect(confirm({ decision: 'trust', fingerprint: 'b'.repeat(64) })).resolves.toMatchObject({ state: 'failed', errorCode: 'trust_failed' })
    expect(asked()).not.toContain('groups.server.trust')
  })

  it.each([
    ['another fingerprint', { fingerprint: 'b'.repeat(64) }],
    ['another host', { host: 'other.example:8443' }],
    ['another port', { host: 'spaces.example' }]
  ])('refuses a server that answers with %s than the link names', async (_, answer) => {
    const { confirm, asked } = await joining({
      'groups.server.review': () => ({ candidateId: 'reviewed', host, fingerprint, network: 'public', expires: Date.now() + 60e3, ...answer })
    })
    await expect(confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'failed', errorCode: 'trust_failed' })
    await expect(confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ state: 'failed' })
    expect(asked()).not.toContain('groups.server.trust')
  })

  it('rejects a review that arrives expired and keeps no candidate to trust', async () => {
    const { confirm, asked, saved } = await joining({
      'groups.server.review': () => ({ candidateId: 'reviewed', host, fingerprint, network: 'private', expires: Date.now() })
    })
    await expect(confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'failed', errorCode: 'expired' })
    await expect(confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ state: 'failed' })
    expect(asked()).not.toContain('groups.server.trust')
    expect(saved.known).toBe(false)
  })

  it('never leads on from a server whose identity changed', async () => {
    const { preview, confirm, asked } = await joining({
      'groups.join.preview': () => ({ kind: 'standalone', host, fingerprint, expires: Date.now() + 3600e3, trust: 'changed' })
    })
    expect(preview).toMatchObject({ trust: 'changed' })
    await expect(confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'failed', errorCode: 'changed' })
    await expect(confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ state: 'failed', errorCode: 'changed' })
    expect(asked()).toEqual(['groups.join.preview'])
  })

  it('asks again after the person declined, and saves nothing until they confirm', async () => {
    let declined = true
    const join = await joining({
      'groups.server.trust': (_, saved) => {
        if (declined) throw coded('not_confirmed')
        saved.known = true
        return { state: 'trusted' }
      }
    })
    await join.confirm({ decision: 'connect' })
    await expect(join.confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ state: 'failed', errorCode: 'not_confirmed' })
    expect(join.saved.known).toBe(false)
    declined = false
    // The app's own prompt takes a review once: only a new one can be confirmed.
    await expect(join.confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ state: 'failed', errorCode: 'trust_failed' })
    await expect(join.confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'trust' })
    await expect(join.confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ state: 'ready' })
  })

  it('finds a server that was saved although the answer was lost, and asks nobody twice', async () => {
    const join = await joining({
      'groups.server.trust': (_, saved) => {
        saved.known = true
        throw new Error('no answer')
      }
    })
    await join.confirm({ decision: 'connect' })
    await expect(join.confirm({ decision: 'trust', fingerprint })).rejects.toThrow('no answer')
    await expect(join.confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'ready' })
    expect(join.inputs('groups.server.review')).toHaveLength(1)
    expect(join.inputs('groups.server.trust')).toHaveLength(1)
  })

  it('has to review again once the review ran out', async () => {
    const join = await joining({ 'groups.server.trust': () => Promise.reject(coded('expired')) })
    await join.confirm({ decision: 'connect' })
    await expect(join.confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ errorCode: 'expired' })
    await expect(join.confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ errorCode: 'trust_failed' })
    expect(join.inputs('groups.server.trust')).toHaveLength(1)
    await expect(join.confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'trust' })
  })

  it('does not go on when the dialog left while the person was asked', async () => {
    const gate = Promise.withResolvers<void>()
    const join = await joining({ 'groups.server.trust': async () => (await gate.promise, { state: 'trusted' }) })
    await join.confirm({ decision: 'connect' })
    const answer = join.confirm({ decision: 'trust', fingerprint })
    await join.port['groups.cancel']({ operationId: join.operationId })
    gate.resolve()
    await expect(answer).resolves.toMatchObject({ state: 'failed' })
    await expect(join.port['groups.join']({ opId: join.operationId, candidateId: join.candidateId, displayName: 'Jo' })).rejects.toBeTruthy()
  })

  it('refuses an unknown server when the client cannot review one, and an older client works as before', async () => {
    await expect(joining(undefined, false)).rejects.toMatchObject({ code: 'trust_failed' })
    const join = await joining({ 'groups.join.preview': () => ({ kind: 'standalone', host, fingerprint, expires: Date.now() + 3600e3 }) }, false)
    expect(join.preview).not.toHaveProperty('trust')
    await expect(join.confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'ready' })
  })
})

describe('adding this computer from a device link', () => {
  const groupId = '1'.repeat(32)
  const locator = 'mousse://spaces/device#msd2_link'
  const pending = { operationId: 'op', state: 'pending', requestId: '2'.repeat(32), comparison: 'c'.repeat(12), expires: Date.now() + 600e3 }
  async function adding(add: Answers['x'], trust: 'known' | 'new' = 'known') {
    const native = client({
      'groups.join.preview': (_, saved) => ({ kind: 'device', host, fingerprint, expires: Date.now() + 300e3, trust: saved.known ? 'known' : trust }),
      'groups.devices': add,
      'groups.info': () => ({ groupId, myMemberId: 'mina' })
    })
    const port = chatGroupJoin('chat:p', native.call as never, undefined, native.call as never)
    const preview = await port['groups.connect']({ intent: 'join', locator: 'invitation', operationId: 'op', codeHandle: port.protectInput(locator) })
    const binding = { operationId: 'op', candidateId: preview.candidateId }
    const apply = () => port['groups.join']({ opId: 'op', candidateId: preview.candidateId, displayName: '' })
    return { ...native, port, preview, binding, apply }
  }

  it('asks once, finishes by the same call, and names the member it belongs to', async () => {
    let approved = false
    const device = await adding(() => (approved ? { operationId: 'op', state: 'added', groupId } : pending))
    expect(device.preview).toMatchObject({ kind: 'standalone', device: true })
    await expect(device.apply()).rejects.toBeTruthy()
    await device.port['groups.confirm']({ ...device.binding, decision: 'connect' })
    await expect(device.apply()).resolves.toMatchObject({ state: 'pending', comparison: 'c'.repeat(12) })
    approved = true
    await expect(device.port['groups.status'](device.binding)).resolves.toMatchObject({ state: 'joined', groupId, memberId: 'mina' })
    expect(device.inputs('groups.devices')).toEqual([1, 2].map(() => ({ action: 'add', operationId: 'op', locator })))
    expect(device.asked()).not.toContain('groups.join')
  })

  it('asks a new server for nothing before the person trusts it', async () => {
    const device = await adding(() => pending, 'new')
    await expect(device.port['groups.confirm']({ ...device.binding, decision: 'connect' })).resolves.toMatchObject({ state: 'trust' })
    await expect(device.apply()).rejects.toBeTruthy()
    expect(device.asked()).not.toContain('groups.devices')
    await device.port['groups.confirm']({ ...device.binding, decision: 'trust', fingerprint })
    await expect(device.apply()).resolves.toMatchObject({ state: 'pending' })
  })

  it('reads a lost answer back by the same call, and a stopped one asks nothing more', async () => {
    let lost = true
    const device = await adding(() => {
      if (lost) throw new Error('no answer')
      return pending
    })
    await device.port['groups.confirm']({ ...device.binding, decision: 'connect' })
    await expect(device.apply()).rejects.toThrow('no answer')
    lost = false
    await expect(device.port['groups.status'](device.binding)).resolves.toMatchObject({ state: 'pending' })
    const before = device.call.mock.calls.length
    await expect(device.port['groups.cancel']({ operationId: 'op' })).resolves.toMatchObject({ state: 'cancelled' })
    expect(device.call.mock.calls).toHaveLength(before)
  })

  it.each([['existing', 'device_existing'], ['access_denied', 'device_access_denied'], ['trust_failed', 'trust_failed']])('ends with %s', async (code, errorCode) => {
    const device = await adding(() => Promise.reject(coded(code)))
    await device.port['groups.confirm']({ ...device.binding, decision: 'connect' })
    await expect(device.apply()).resolves.toMatchObject({ state: 'failed', errorCode })
  })
})

describe('creating on a private server this profile does not know', () => {
  async function creating(answers?: Answers, trusts = true) {
    const native = client(answers)
    const port = serverCreation(native.call as never, { recoveryScope: 's', displayName: 'Mina' }, undefined, trusts ? (native.call as never) : undefined)
    const shown = await port['groups.connect']({ intent: 'create', locator: 'server_link', codeHandle: port.protectInput('mousse:setup/abc 123456') })
    const confirm = (more: { decision: 'connect' } | { decision: 'trust'; fingerprint: string }) =>
      port['groups.confirm']({ operationId: 'op', candidateId: shown.candidateId, ...more })
    return { ...native, port, shown, confirm }
  }

  it('reviews by the link alone, and pairs with the code only once the server is trusted', async () => {
    const { shown, confirm, inputs, asked } = await creating()
    expect(shown.trust).toBe('new')
    await expect(confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'trust', server: { host, fingerprint } })
    expect(inputs('groups.server.review')).toEqual([{ locator: 'mousse:setup/abc' }])
    expect(asked()).not.toContain('groups.confirm')
    await expect(confirm({ decision: 'trust', fingerprint })).resolves.toEqual({ state: 'ready', serverHandle: 'server' })
    expect(inputs('groups.confirm')).toEqual([{ operationId: 'op', decision: 'connect', candidateId: 'known' }])
  })

  it('resumes a pairing that did not finish with the same candidate, without asking for trust again', async () => {
    let done = false
    const create = await creating({
      'groups.confirm': () => (done ? { state: 'ready', serverHandle: 'server' } : { state: 'failed', errorCode: 'pairing_pending' })
    })
    await create.confirm({ decision: 'connect' })
    await expect(create.confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ errorCode: 'pairing_pending' })
    done = true
    await expect(create.confirm({ decision: 'connect' })).resolves.toMatchObject({ state: 'ready' })
    expect(create.inputs('groups.server.trust')).toHaveLength(1)
    expect(create.inputs('groups.confirm').map((input) => input.candidateId)).toEqual(['known', 'known'])
  })

  it('does not pair when the person declines, leaves meanwhile, or the server is another one afterwards', async () => {
    const declined = await creating({ 'groups.server.trust': () => Promise.reject(coded('not_confirmed')) })
    await declined.confirm({ decision: 'connect' })
    await expect(declined.confirm({ decision: 'trust', fingerprint })).resolves.toMatchObject({ errorCode: 'not_confirmed' })
    expect(declined.asked()).not.toContain('groups.confirm')

    const gate = Promise.withResolvers<void>()
    const left = await creating({ 'groups.server.trust': async () => (await gate.promise, { state: 'trusted' }) })
    await left.confirm({ decision: 'connect' })
    const answer = left.confirm({ decision: 'trust', fingerprint })
    await left.port['groups.cancel']({ operationId: 'op' })
    gate.resolve()
    await expect(answer).resolves.toMatchObject({ state: 'failed' })
    expect(left.asked()).not.toContain('groups.confirm')

    let connects = 0
    const other = await creating({
      'groups.connect': () => ({ candidateId: 'c', host, fingerprint: connects++ ? 'b'.repeat(64) : fingerprint, trust: connects > 1 ? 'verified' : 'new', capabilities: ['create'] })
    })
    await expect(other.confirm({ decision: 'connect' })).resolves.toMatchObject({ errorCode: 'trust_failed' })
    expect(other.asked()).not.toContain('groups.confirm')
  })

  it('stays refused when the client cannot review an unknown server', async () => {
    const { shown } = await creating(undefined, false)
    expect(shown.trust).toBe('mismatch')
  })
})
