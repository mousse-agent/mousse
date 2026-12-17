import { createPublicKey, verify } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodeCbor, encodeCbor, type CborMap, type CborValue } from '../../../src/mms/groups/hosted/cbor'
import {
  hostRecord,
  loadDeviceKey,
  newDeviceKey,
  sec1PublicKey,
  signedHostRequest
} from '../../../src/mms/groups/hosted/record'
import {
  HostedGroups,
  SpacesTransportError,
  type SpacesReply,
  type SpacesRoute
} from '../../../src/mms/groups/hosted/HostedGroups'
import { engineSpacesTransport } from '../../../src/mms/groups/hosted/engineTransport'
import { hostedListMerge } from '../../../src/mms/groups/hosted/methods'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const bytes = (length: number, fill: number) => new Uint8Array(length).fill(fill)

describe('hosted record', () => {
  it('encodes the canonical record bytes of a fixed vector', () => {
    const requestId = Uint8Array.from({ length: 16 }, (_, i) => i)
    const deviceKey = Uint8Array.from([4, ...bytes(64, 0x11)])
    const record = hostRecord(requestId, deviceKey, { action: 'create', name: 'Atlas', display: 'Ana' }, 1_700_000_000_000)
    const expected =
      'a7' +
      '01' + '75' + Buffer.from('mousse-spaces-host-v1').toString('hex') +
      '02' + '50' + '000102030405060708090a0b0c0d0e0f' +
      '03' + '5841' + '04' + '11'.repeat(64) +
      '04' + '66' + Buffer.from('create').toString('hex') +
      '05' + '1b' + '0000018bcfe56800' +
      '06' + '65' + Buffer.from('Atlas').toString('hex') +
      '07' + '63' + Buffer.from('Ana').toString('hex')
    expect(Buffer.from(record).toString('hex')).toBe(expected)
    const open = hostRecord(requestId, deviceKey, { action: 'open' }, 1)
    expect([...(decodeCbor(open) as CborMap).keys()]).toEqual([1, 2, 3, 4, 5])
  })

  it('signs the record with the device key as a raw 64-byte P-256 signature', () => {
    const key = loadDeviceKey(newDeviceKey())
    const requestId = bytes(16, 7)
    const envelope = decodeCbor(
      signedHostRequest(key, requestId, { action: 'create', name: 'Atlas', display: 'Ana' }, 42)
    ) as CborMap
    const record = envelope.get(1) as Uint8Array
    const signature = envelope.get(2) as Uint8Array
    expect(signature.length).toBe(64)
    const fields = decodeCbor(record) as CborMap
    expect(fields.get(3)).toEqual(sec1PublicKey(key))
    expect(verify('sha256', record, { key: createPublicKey(key), dsaEncoding: 'ieee-p1363' }, signature)).toBe(true)
    expect(Buffer.from(record)).toEqual(Buffer.from(hostRecord(requestId, sec1PublicKey(key), { action: 'create', name: 'Atlas', display: 'Ana' }, 42)))
  })

  it('refuses non-canonical CBOR', () => {
    expect(() => decodeCbor(Uint8Array.from([0x18, 0x01]))).toThrow()
    expect(() => decodeCbor(Uint8Array.from([0xa2, 0x02, 0x00, 0x01, 0x00]))).toThrow()
    expect(() => decodeCbor(Uint8Array.from([0x00, 0x00]))).toThrow()
  })
})

/** A Plus that hosts Groups: one Group per request ID, as `docs/spaces-api.md` describes. */
function fakePlus() {
  const spaces = new Map<string, { spaceId: Uint8Array; name: string }>()
  const sent: { route: SpacesRoute; action?: string; requestId: string; expires?: number }[] = []
  let loseNextReply = false
  let refuse: { status: number; code: string } | undefined
  const reply = (status: number, value: CborValue): SpacesReply => ({ status, body: encodeCbor(value) })
  const active = (space: { spaceId: Uint8Array; name: string }) =>
    new Map<number, CborValue>([
      [1, space.spaceId],
      [2, 'active'],
      [3, 1],
      [4, space.name],
      [5, bytes(16, 0xaa)],
      [6, bytes(16, 0xbb)],
      [7, 'general'],
      [8, 0],
      [9, []]
    ])
  async function post(route: SpacesRoute, body: Uint8Array): Promise<SpacesReply> {
    const map = decodeCbor(body) as CborMap
    if (route === 'status') {
      const requestId = Buffer.from(map.get(1) as Uint8Array).toString('hex')
      sent.push({ route, requestId })
      const space = spaces.get(requestId)
      return space
        ? reply(200, new Map<number, CborValue>([[1, space.spaceId], [2, 'active'], [3, 1]]))
        : reply(404, new Map([[1, 'not_found']]))
    }
    const record = decodeCbor(map.get(1) as Uint8Array) as CborMap
    const requestId = Buffer.from(record.get(2) as Uint8Array).toString('hex')
    const action = record.get(4) as string
    sent.push({ route, action, requestId, expires: record.get(5) as number })
    if (refuse) return reply(refuse.status, new Map([[1, refuse.code]]))
    let space = spaces.get(requestId)
    if (action === 'create' && !space) {
      space = { spaceId: bytes(16, spaces.size + 1), name: record.get(6) as string }
      spaces.set(requestId, space)
    }
    if (!space) return reply(404, new Map([[1, 'not_found']]))
    if (loseNextReply) {
      loseNextReply = false
      throw new SpacesTransportError('unavailable')
    }
    return reply(200, active(space))
  }
  return {
    spaces,
    sent,
    post,
    loseNext: () => (loseNextReply = true),
    refuse: (status: number, code: string) => (refuse = { status, code }),
    allow: () => (refuse = undefined)
  }
}

function setup(options: { linked?: boolean; available?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'hosted-groups-'))
  dirs.push(dir)
  const plus = fakePlus()
  const vault = new Map<string, string>()
  let clock = 1_000
  const make = () =>
    new HostedGroups(
      'profile',
      join(dir, 'hosted.json'),
      { get: (k) => vault.get(k), set: (k, v) => (v === undefined ? vault.delete(k) : vault.set(k, v)) },
      {
        available: async () => options.available ?? true,
        linked: () => options.linked ?? true,
        account: () => 'acct',
        post: plus.post
      },
      () => 'Ana',
      () => (clock += 1000)
    )
  return { plus, vault, hosted: make(), reopen: make }
}

const request = (opId = 'a'.repeat(32)) => ({ opId, target: 'hosted' as const, name: 'Atlas', displayName: 'Ana' })

describe('hosted Groups', () => {
  it('prepares ready when signed in, sign_in when signed out, and stays off with an older helper', async () => {
    expect(await setup().hosted.prepare()).toEqual({ state: 'ready' })
    expect(await setup({ linked: false }).hosted.prepare()).toEqual({ state: 'sign_in' })
    expect(await setup({ available: false }).hosted.prepare()).toEqual({ state: 'failed', errorCode: 'unsupported' })
    expect((await setup({ available: false }).hosted.state()).available).toBe(false)
  })

  it('creates a Group and lists it with #general', async () => {
    const { hosted, vault, plus } = setup()
    const result = await hosted.create(request())
    expect(result).toEqual({ state: 'created', groupId: '01'.repeat(16), channelId: 'bb'.repeat(16) })
    expect(vault.size).toBe(1)
    expect(hosted.list()).toEqual([
      expect.objectContaining({
        groupId: '01'.repeat(16),
        name: 'Atlas',
        role: 'owner',
        channels: [{ channelId: 'bb'.repeat(16), name: 'general', isGeneral: true, unread: 0 }]
      })
    ])
    expect(hosted.info('01'.repeat(16)).members).toEqual([{ memberId: 'aa'.repeat(16), name: 'Ana', role: 'owner' }])
    expect(hosted.channelInfo('01'.repeat(16), 'bb'.repeat(16)).canManage).toBe(false)
    expect(await hosted.open('01'.repeat(16), 'bb'.repeat(16))).toEqual({
      groupId: '01'.repeat(16),
      channelId: 'bb'.repeat(16),
      head: '0',
      messages: []
    })
    expect(plus.sent.map((s) => s.action)).toEqual(['create', 'open'])
  })

  it('refuses a private server target and a signed-out create with fixed codes', async () => {
    expect(await setup().hosted.create({ ...request(), target: { serverHandle: 'h' } })).toEqual({
      state: 'failed',
      errorCode: 'unsupported'
    })
    expect(await setup({ linked: false }).hosted.create(request())).toEqual({ state: 'failed', errorCode: 'unauthorized' })
  })

  it('resolves a lost reply through status and creates one Group for one opId', async () => {
    const { hosted, plus, reopen } = setup()
    plus.loseNext()
    expect(await hosted.create(request())).toEqual({ state: 'pending' })
    // The journal survives a restart; status reads the Group without creating another.
    const again = reopen()
    expect(await again.status('a'.repeat(32))).toEqual({
      state: 'created',
      groupId: '01'.repeat(16),
      channelId: 'bb'.repeat(16)
    })
    expect(await again.create(request())).toEqual(expect.objectContaining({ state: 'created' }))
    expect(plus.spaces.size).toBe(1)
    expect(plus.sent.filter((s) => s.action === 'create')).toHaveLength(1)
  })

  it('retries with the same request ID and a fresh expiry only on an explicit retry', async () => {
    const { hosted, plus } = setup()
    plus.refuse(429, 'rate_limited')
    expect(await hosted.create(request())).toEqual({ state: 'retry' })
    expect(await hosted.status('a'.repeat(32))).toEqual({ state: 'retry' })
    expect(plus.sent.filter((s) => s.action)).toHaveLength(1)
    plus.allow()
    expect(await hosted.create(request())).toEqual(expect.objectContaining({ state: 'created' }))
    const creates = plus.sent.filter((s) => s.action === 'create')
    expect(creates).toHaveLength(2)
    expect(creates[1]!.requestId).toBe(creates[0]!.requestId)
    expect(creates[1]!.expires).toBeGreaterThan(creates[0]!.expires!)
  })

  it('maps Plus errors to fixed codes and keeps upstream text out', async () => {
    for (const [status, code, expected] of [
      [409, 'quota', 'limit'],
      [402, 'not_plus', 'not_plus'],
      [400, 'invalid', 'invalid_request'],
      [400, 'Upstream said something long', 'failed']
    ] as const) {
      const { hosted, plus } = setup()
      plus.refuse(status, code)
      expect(await hosted.create(request())).toEqual({ state: 'failed', errorCode: expected })
      if (expected === 'failed') continue
      // Terminal: a later check answers from the journal without another request.
      expect(await hosted.status('a'.repeat(32))).toEqual({ state: 'failed', errorCode: expected })
      expect(plus.sent).toHaveLength(1)
    }
  })

  it('leaves the opId open after a temporary refusal and resends the same request ID', async () => {
    for (const [status, code] of [
      [401, 'unauthorized'],
      [503, 'no_capacity'],
      [500, 'unavailable']
    ] as const) {
      const { hosted, plus } = setup()
      plus.refuse(status, code)
      expect(await hosted.create(request())).toEqual(expect.objectContaining({ state: 'failed' }))
      plus.allow()
      expect(await hosted.create(request())).toEqual(expect.objectContaining({ state: 'created' }))
      const creates = plus.sent.filter((s) => s.action === 'create')
      expect(creates).toHaveLength(2)
      expect(creates[1]!.requestId).toBe(creates[0]!.requestId)
    }
  })

  it('answers unsupported without saving when the helper has Plus off', async () => {
    const { hosted, plus } = setup()
    const post = plus.post
    let off = true
    ;(hosted as unknown as { transport: { post: typeof post } }).transport.post = async (route, body) => {
      if (off) throw new SpacesTransportError('plus_off')
      return post(route, body)
    }
    expect(await hosted.create(request())).toEqual({ state: 'failed', errorCode: 'unsupported' })
    off = false
    expect(await hosted.create(request())).toEqual(expect.objectContaining({ state: 'created' }))
  })

  it('leaves the opId open when the helper says the profile is signed out', async () => {
    const { hosted, plus } = setup()
    const post = plus.post
    let signedOut = true
    ;(hosted as unknown as { transport: { post: typeof post } }).transport.post = async (route, body) => {
      if (signedOut) throw new SpacesTransportError('not_linked')
      return post(route, body)
    }
    expect(await hosted.create(request())).toEqual({ state: 'failed', errorCode: 'unauthorized' })
    signedOut = false
    expect(await hosted.create(request())).toEqual(expect.objectContaining({ state: 'created' }))
  })

  it('ends an opId whose device key was lost instead of retrying it forever', async () => {
    const { hosted, plus, vault } = setup()
    plus.loseNext()
    expect(await hosted.create(request())).toEqual({ state: 'pending' })
    vault.clear()
    expect(await hosted.status('a'.repeat(32))).toEqual({ state: 'failed', errorCode: 'storage_unavailable' })
    expect(await hosted.create(request())).toEqual({ state: 'failed', errorCode: 'storage_unavailable' })
    const lost = setup()
    lost.plus.refuse(429, 'rate_limited')
    expect(await lost.hosted.create(request())).toEqual({ state: 'retry' })
    lost.vault.clear()
    lost.plus.allow()
    expect(await lost.hosted.create(request())).toEqual({ state: 'failed', errorCode: 'storage_unavailable' })
    expect(await lost.hosted.status('a'.repeat(32))).toEqual({ state: 'failed', errorCode: 'storage_unavailable' })
  })

  it('fails open on a created Group with storage_unavailable once its key is gone', async () => {
    const { hosted, vault } = setup()
    await hosted.create(request())
    vault.clear()
    await expect(hosted.open('01'.repeat(16), 'bb'.repeat(16))).rejects.toMatchObject({ code: 'storage_unavailable' })
  })

  it('reuses the saved display name when the owner renamed themselves before a retry', async () => {
    const { hosted, plus } = setup()
    plus.refuse(429, 'rate_limited')
    await hosted.create(request())
    plus.allow()
    expect(await hosted.create({ ...request(), displayName: 'Ana B' })).toEqual(expect.objectContaining({ state: 'created' }))
    expect(hosted.info('01'.repeat(16)).members[0]!.name).toBe('Ana')
  })

  it('refuses a reused opId with a different intent', async () => {
    const { hosted } = setup()
    await hosted.create(request())
    expect(await hosted.create({ ...request(), name: 'Other' })).toEqual({ state: 'failed', errorCode: 'id_conflict' })
  })
})

describe('Spaces transport', () => {
  const engine = (answer: (op: string, fields: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
    const helper = { request: (op: string, fields: Record<string, unknown> = {}) => answer(op, fields) }
    return {
      currentHelper: () => helper,
      plus: { linked: () => true, view: () => ({ plus: { linkedAccount: 'ana@example.com' } }) }
    }
  }
  const helperError = (code: string) => Object.assign(new Error(code), { details: { helper: code } })

  it('stays off with an older helper and on when the helper knows plus.spaces', async () => {
    const older = engineSpacesTransport(engine(async () => Promise.reject(helperError('unknown_op'))))
    expect(await older.available()).toBe(false)
    const newer = engineSpacesTransport(engine(async () => Promise.reject(helperError('invalid'))))
    expect(await newer.available()).toBe(true)
  })

  it('posts base64 CBOR and refuses bodies over 16384 bytes before the helper sees them', async () => {
    const calls: Record<string, unknown>[] = []
    const transport = engineSpacesTransport(
      engine(async (_op, fields) => {
        calls.push(fields)
        return { status: 200, body: Buffer.from(encodeCbor(new Map([[1, 'x']]))).toString('base64') }
      })
    )
    const reply = await transport.post('status', Uint8Array.from([0xa0]))
    expect(reply.status).toBe(200)
    expect(calls[0]).toEqual({ route: 'status', body: 'oA==' })
    await expect(transport.post('group', new Uint8Array(16385))).rejects.toMatchObject({ code: 'too_large' })
    expect(calls).toHaveLength(1)
  })

  it('maps helper failures to fixed codes', async () => {
    const transport = engineSpacesTransport(engine(async () => Promise.reject(helperError('not_linked'))))
    await expect(transport.post('group', new Uint8Array(1))).rejects.toMatchObject({ code: 'not_linked' })
  })
})

describe('Groups list with hosted Groups', () => {
  it('keeps the chat list and its failure unchanged with an older helper', async () => {
    const { hosted } = setup({ available: false })
    await expect(hostedListMerge(hosted, {}, () => Promise.reject(new Error('no chat')))).rejects.toThrow('no chat')
  })

  it('shows hosted Groups even when local chat Groups are unavailable', async () => {
    const { hosted } = setup()
    await hosted.create(request())
    const page = await hostedListMerge(hosted, {}, () => Promise.reject(new Error('no chat')))
    expect(page.groups.map((g) => g.name)).toEqual(['Atlas'])
    expect(page.chatUnavailable).toBe(true)
  })

  it('marks the list when the chat side fails and the profile has no hosted Groups yet', async () => {
    const { hosted } = setup()
    expect(await hostedListMerge(hosted, {}, () => Promise.reject(new Error('no chat')))).toEqual({
      groups: [],
      chatUnavailable: true
    })
  })
})
