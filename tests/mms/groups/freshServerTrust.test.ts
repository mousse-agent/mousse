import { createECDH } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it } from 'vitest'
import { GroupService, MANAGED_OPS } from '../../../src/mms/groups/GroupService'
import { HostedGroups } from '../../../src/mms/groups/hosted/HostedGroups'
import { ManagedHosted } from '../../../src/mms/groups/hosted/ManagedHosted'
import { registerGroupCapabilities, registerGroupMethods } from '../../../src/mms/groups/registerMethods'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { GROUP_CHAT_METHODS, GROUP_TRUST_METHODS } from '../../../src/shared/groups'

const review = { locator: 'mousse://spaces/device#msd2_test' }
const candidate = { candidateId: 'a'.repeat(32), fingerprint: 'f'.repeat(64) }
const trust = { ...candidate, operationId: 'trust-1' }
const issuer = createECDH('prime256v1').generateKeys('hex', 'uncompressed')
type Request = { id: number; op: string; input: Record<string, unknown> }

class Client extends EventEmitter {
  readonly requests: Request[] = []
  readonly stdout = new PassThrough()
  reviewed = { ...candidate, host: 'groups.example', network: 'public', expires: Date.now() + 60_000 }
  refusal?: 'expired' | 'changed'
  beforeReviewReply?: () => void
  releaseList?: () => void

  readonly stdin = new Writable({
    write: (bytes: Buffer, _encoding, done) => {
      const req = JSON.parse(bytes.subarray(5).toString()) as Request
      this.requests.push(req)
      done()
      const answer = (reply: object) => {
        this.stdout.emit('data', Buffer.from(jsonFrame({ re: req.id, ...reply })))
      }
      queueMicrotask(() => {
        switch (req.op) {
          case 'hello':
            return answer({ result: {
              version: req.input.version,
              capabilities: [...GROUP_CHAT_METHODS, ...GROUP_TRUST_METHODS, ...MANAGED_OPS, 'groups.issuers.set']
            } })
          case 'groups.server.review':
            this.beforeReviewReply?.()
            return answer({ result: this.reviewed })
          case 'groups.server.trust':
            return answer(this.refusal ? { error: this.refusal } : { result: { state: 'trusted' } })
          case 'groups.list':
            this.releaseList = () => answer({ result: { groups: [] } })
            return
          case 'groups.issuers.set':
            return answer({ result: { generation: req.input.generation } })
          default:
            return answer({ error: 'unsupported' })
        }
      })
    }
  })

  kill() {
    return this.emit('close')
  }
}

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close()
})

function fresh() {
  const home = mkdtempSync(join(tmpdir(), 'groups-trust-'))
  const path = join(home, 'groups', 'profile.json')
  const client = new Client()
  const groups = new GroupService('one', home, () => undefined, () => client, () => true)
  let linked = false
  const transport = {
    available: async () => true,
    linked: () => linked,
    account: () => linked ? 'account' : undefined,
    post: async () => { throw new Error('Unexpected Plus request') }
  }
  const managed = new ManagedHosted(join(home, 'groups', 'managed.json'), transport, groups, home,
    async () => ({ generation: 3, issuers: [issuer] }))
  cleanup.push(async () => {
    managed.dispose()
    await groups.close()
    rmSync(home, { recursive: true, force: true })
  })
  const hosted = new HostedGroups('one', transport, () => 'Owner', managed)
  const domains = new DomainHandlerRegistry()
  registerGroupCapabilities(domains, async () => groups, async () => hosted)
  registerGroupMethods(domains, async () => groups)
  const connection = {
    id: 'local', clientType: 'gui', capabilities: new Set([CHAT_CAPABILITY]),
    binding: { profileId: 'one', epoch: 1 }, lifetime: new AbortController().signal
  }
  const dispatch = (method: string, params: object = {}) =>
    domains.dispatch({ connection } as HandlerContext, method, params)
  return {
    client, path, dispatch, connection,
    signIn: () => {
      linked = true
      return hosted.prepare()
    }
  }
}

it('starts without any trust, keeps the GUI profile and installs Plus issuers on the same client after sign-in', async () => {
  const { client, path, dispatch, signIn } = fresh()
  expect(existsSync(path)).toBe(false)
  await expect(dispatch('groups.capabilities')).resolves.toEqual({
    capabilities: expect.arrayContaining([...GROUP_TRUST_METHODS])
  })
  const original = readFileSync(path, 'utf8')
  expect(JSON.parse(original)).toEqual({ version: 1, profileId: expect.stringMatching(/^[a-f0-9]{32}$/) })
  await expect(dispatch('groups.server.review', review)).resolves.toEqual(client.reviewed)
  await dispatch('groups.capabilities')
  expect(client.requests.map(r => r.op)).toEqual(['hello', 'groups.server.review'])
  await expect(dispatch('groups.server.trust', trust)).resolves.toEqual({ state: 'trusted' })
  await expect(signIn()).resolves.toEqual({ state: 'ready' })
  expect(client.requests.slice(2)).toEqual([
    expect.objectContaining({ op: 'groups.server.trust', input: trust }),
    expect.objectContaining({ op: 'groups.issuers.set', input: { generation: 3, issuers: [issuer] } })
  ])
  expect(readFileSync(path, 'utf8')).toBe(original)
})

it('rejects a malformed candidate from the framed client before exposing a review', async () => {
  const { client, dispatch } = fresh()
  await dispatch('groups.capabilities')
  client.reviewed.fingerprint = '00'
  await expect(dispatch('groups.server.review', review)).rejects.toMatchObject({ code: 'unavailable' })
  expect(client.requests.map(r => r.op)).toEqual(['hello', 'groups.server.review'])
})

it.each(['expired', 'changed'] as const)('surfaces native %s without replaying trust and allows a fresh review', async code => {
  const { client, dispatch } = fresh()
  await dispatch('groups.capabilities')
  await expect(dispatch('groups.server.review', review)).resolves.toEqual(client.reviewed)
  client.refusal = code
  await expect(dispatch('groups.server.trust', trust)).rejects.toMatchObject({ code })
  client.reviewed = { ...client.reviewed, candidateId: 'b'.repeat(32), fingerprint: 'e'.repeat(64) }
  await expect(dispatch('groups.server.review', review)).resolves.toEqual(client.reviewed)
  expect(client.requests.filter(r => r.op === 'groups.server.trust').map(r => r.input)).toEqual([trust])
})

it('discards the in-flight review when the window changes bindings before the reply', async () => {
  const { client, dispatch, connection } = fresh()
  await dispatch('groups.capabilities')
  client.beforeReviewReply = () => {
    connection.binding = { profileId: 'one', epoch: 2 }
  }
  await expect(dispatch('groups.server.review', review)).rejects.toMatchObject({ code: 'unavailable' })
  expect(client.requests.map(r => r.op)).toEqual(['hello', 'groups.server.review'])
})

it('withdraws queued trust when the window rebinds before the pipe can write', async () => {
  const { client, dispatch, connection } = fresh()
  await dispatch('groups.capabilities')
  await dispatch('groups.server.review', review)
  const listing = dispatch('groups.list')
  await setImmediate()
  expect(client.releaseList).toBeDefined()
  const pending = dispatch('groups.server.trust', trust)
  // Drain the dispatch microtasks with the pipe still occupied by the unanswered list.
  await setImmediate()
  connection.binding = { profileId: 'one', epoch: 2 }
  client.releaseList!()
  await expect(pending).rejects.toMatchObject({ code: 'withdrawn' })
  await expect(listing).resolves.toEqual({ groups: [] })
  expect(client.requests.map(r => r.op)).toEqual(['hello', 'groups.server.review', 'groups.list'])
  await expect(dispatch('groups.server.review', review)).resolves.toEqual(client.reviewed)
})

it('denies a local CLI both bootstrap and trust operations, even after a GUI starts the client', async () => {
  const { client, path, dispatch, connection } = fresh()
  connection.clientType = 'cli'
  await expect(dispatch('groups.capabilities')).resolves.toEqual({ capabilities: [] })
  expect(existsSync(path)).toBe(false)
  connection.clientType = 'gui'
  await dispatch('groups.capabilities')
  connection.clientType = 'cli'
  await expect(dispatch('groups.server.review', review)).rejects.toMatchObject({ code: 'access_denied' })
  await expect(dispatch('groups.server.trust', trust)).rejects.toMatchObject({ code: 'access_denied' })
  expect(client.requests.map(r => r.op)).toEqual(['hello'])
})
