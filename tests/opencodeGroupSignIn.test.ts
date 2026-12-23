/**
 * The user's OpenCode sign-in for a bot's turn in a chat Group, which runs on a server with its database in memory. That
 * server gets a copy that it never renews. One about to end is renewed by the user's own OpenCode, in the user's own
 * database, and copied then. First against a stand-in for the server's sign-in calls; then with the real OpenCode, a
 * loopback model and a fake account whose renewals are counted (`stubAccountPlugin`), where there is one.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OpencodeClient } from '../src/mms/harness/opencode/client'
import { handSignIn, usesSignIn, type HandedSignIn } from '../src/mms/harness/opencode/oneShot'
import { OpencodeSessions } from '../src/mms/harness/opencode/sessions'
import { noDelivery } from '../src/mms/orchestrator/DeliveryController'
import { modelStub, opencodeBinary, opencodeRuntime, STUB_ACCOUNT_METHOD, stubAccount, stubAccountPlugin, stubProviderConfig, throwawayUser } from './harness/realOpencode'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const account = (n: number, expires: number) => ({ type: 'oauth', methodID: 'm', access: `access-${n}`, refresh: `refresh-${n}`, expires })
const TABLE = 'CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, label TEXT NOT NULL DEFAULT \'\', value TEXT NOT NULL, connector_id TEXT, method_id TEXT, active INTEGER, time_created INTEGER, time_updated INTEGER)'

describe('what is handed over', () => {
  let dir: string
  let path: string
  let held: Array<{ id: string; integrationID: string; value: Record<string, unknown> }>
  let made: number
  let deleteFails: boolean
  let renew: ReturnType<typeof vi.fn<(row: string) => Promise<void>>>
  const post = (body: { integrationID: string; value: Record<string, unknown> }) => { const one = { id: `copy_${++made}`, ...structuredClone(body) }; held.push(one); return one }
  const client = {
    request: async (method: string, at: string, more?: { body?: { integrationID: string; value: Record<string, unknown> } }) => {
      if (method === 'POST') post(more!.body!)
      else if (deleteFails) throw new Error('gone')
      else held = held.filter((one) => !at.endsWith(`/${one.id}`))
    },
    data: async (_method: string, _path: string, { body }: { body: { integrationID: string; value: Record<string, unknown> } }) => post(body)
  } as unknown as OpencodeClient
  const on = (work: (db: DatabaseSync) => void) => { const db = new DatabaseSync(path); try { work(db) } finally { db.close() } }
  const put = (id: string, integration: string, value: unknown, active = 1) => on((db) => db.prepare('INSERT OR REPLACE INTO credential (id, integration_id, value, active, time_created, time_updated) VALUES (?, ?, ?, ?, 1, 1)').run(id, integration, JSON.stringify(value), active))
  const rows = () => { let all: unknown; on((db) => { all = db.prepare('SELECT id, value, active FROM credential ORDER BY id').all() }); return JSON.stringify(all) }
  const hand = (before?: HandedSignIn, integration = 'openai') => handSignIn(client, path, integration, renew, undefined, before)

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'opencode-group-sign-in-'))
    path = join(dir, 'opencode.db')
    held = []
    made = 0
    deleteFails = false
    renew = vi.fn(async () => undefined)
    on((db) => db.exec(TABLE))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('is the model’s sign-in alone, said to last a day, and theirs is left as it is', async () => {
    const until = Date.now() + 40 * MINUTE
    put('a', 'openai', account(1, until))
    put('b', 'elsewhere', { type: 'key', key: 'not-for-this-turn' })
    const before = rows()
    expect(await hand()).toEqual({ row: 'a', copy: 'copy_1', until: until - 2 * MINUTE })
    expect(held).toEqual([{ id: 'copy_1', integrationID: 'openai', value: { ...account(1, 0), expires: expect.any(Number) } }])
    expect(held[0]!.value.expires).toBeGreaterThan(Date.now() + DAY - MINUTE)
    expect(renew).not.toHaveBeenCalled()
    expect(rows()).toBe(before)
  })

  it('is what their own OpenCode renewed, when theirs is about to end', async () => {
    put('a', 'openai', account(1, Date.now() + MINUTE))
    renew.mockImplementation(async () => put('a', 'openai', account(2, Date.now() + 60 * MINUTE)))
    await hand()
    expect(renew).toHaveBeenCalledOnce()
    expect(held.map((one) => one.value.access)).toEqual(['access-2'])
  })

  it('is never something the server would renew, also when theirs could not be renewed or has no usable end', async () => {
    put('a', 'openai', account(1, 1))
    expect((await hand())!.until).toBeLessThan(Date.now())
    expect(held[0]!.value.expires).toBeGreaterThan(Date.now() + DAY - MINUTE)
    put('a', 'openai', { ...account(1, 0) })
    expect(await hand()).toEqual({ row: 'a', copy: 'copy_2' })
    expect(renew).toHaveBeenCalledOnce()
  })

  it('stays the same account in a long turn, though they switch to another meanwhile', async () => {
    put('a', 'openai', account(1, Date.now() + 40 * MINUTE))
    const first = await hand()
    put('a', 'openai', account(2, Date.now() + 80 * MINUTE), 0)
    put('z', 'openai', account(9, Date.now() + 80 * MINUTE))
    expect(await hand(first)).toMatchObject({ row: 'a', copy: 'copy_2' })
    expect(held.map((one) => [one.id, one.value.access])).toEqual([['copy_2', 'access-2']])
    // An old copy that can't be taken away is only unused; an account they removed leaves the turn with what it has.
    deleteFails = true
    const third = await hand(first)
    expect(third).toMatchObject({ row: 'a', copy: 'copy_3' })
    on((db) => db.prepare("DELETE FROM credential WHERE id = 'a'").run())
    expect(await hand(third)).toBe(third)
  })

  it('is renewed at the very moment its timer ends', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    try {
      put('a', 'openai', account(1, Date.now() + 40 * MINUTE))
      const first = await hand()
      vi.setSystemTime(first!.until!)
      renew.mockImplementation(async () => put('a', 'openai', account(2, Date.now() + 60 * MINUTE)))
      expect((await hand(first))!.until).toBeGreaterThan(Date.now())
      expect(held.map((one) => one.value.access)).toEqual(['access-2'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('is the account the turn began with, also when they switch while it is renewed, and no other is renewed for it', async () => {
    put('a', 'openai', account(1, Date.now() + MINUTE))
    renew.mockImplementation(async () => {
      put('a', 'openai', account(2, Date.now() + MINUTE), 0)
      put('z', 'openai', account(9, Date.now() + 60 * MINUTE))
    })
    const first = await hand()
    expect(first).toMatchObject({ row: 'a' })
    expect(held.map((one) => one.value.access)).toEqual(['access-2'])
    // Their OpenCode uses the other account now, so asking it would renew that one (`usesSignIn`, before it is asked).
    await hand(first)
    expect(renew.mock.calls).toEqual([['a'], ['a']])
    expect([await usesSignIn(path, 'openai', 'a'), await usesSignIn(path, 'openai', 'z')]).toEqual([false, true])
  })

  it('is a key as it is, and nothing where they have no sign-in', async () => {
    put('b', 'elsewhere', { type: 'key', key: 'a-key' })
    expect(await hand(undefined, 'elsewhere')).toBeUndefined()
    expect(held.map((one) => one.value)).toEqual([{ type: 'key', key: 'a-key' }])
    expect(await hand()).toBeUndefined()
    expect(await handSignIn(client, undefined, 'openai', renew)).toBeUndefined()
    expect(held).toHaveLength(1)
  })
})

const binary = opencodeBinary()
describe.skipIf(!binary)('with the real OpenCode', () => {
  const cleanups: Array<() => unknown> = []
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks() })
  // The fake account comes with a plugin, and Mousse runs no bot beside one: only here is that check left out.
  beforeEach(() => { vi.spyOn(OpencodeSessions.prototype, 'pluginsBlocking').mockResolvedValue(undefined) })

  it.each([
    ['ended', 1, [], ['refresh-1'], 'access-2'],
    ['lasts', Date.now() + DAY, [], [], 'access-1'],
    ['lasts, and the provider refuses it', Date.now() + DAY, [401], [], 'access-1']
  ] as const)('a Group turn on an account sign-in that %s: only their own OpenCode ever renews it', async (_how, expires, statuses, renewals, used) => {
    const user = throwawayUser()
    cleanups.push(user.remove)
    const stub = await modelStub('The answer.')
    cleanups.push(() => stub.close())
    stub.statuses = [...statuses]
    const data = join(user.env.XDG_DATA_HOME!, 'opencode')
    mkdirSync(data, { recursive: true })
    const config = stubProviderConfig(stub, undefined, 'stub', 'stub-model', [stubAccountPlugin(join(user.root, 'account-plugin'), stub)])
    const runtime = opencodeRuntime(binary!, user.env, user.profile, {}, { OPENCODE_CONFIG_CONTENT: config })
    cleanups.push(() => runtime.stop())
    const files = join(user.root, 'files')
    mkdirSync(files)
    const turn = (unwritten: boolean) => runtime.adapter.startTurn(
      { runId: 'r', attemptId: 'a', threadId: unwritten ? 'groups' : 'other', instanceId: 'opencode:opencode', llmProvider: '', model: 'stub/stub-model', modelPinned: true, mode: 'agent', permissionMode: 'ask', prompt: 'canary-group', ...(unwritten ? { unwritten: true } : {}), messages: [], cwd: files, headEntryId: null, signal: AbortSignal.timeout(60_000) } as never,
      { text: () => {}, thinking: () => {}, tool: () => {}, progress: () => {}, providerRef: () => {}, usage: () => {}, providerMetrics: () => {}, status: () => {}, toolAwaiting: () => {} } as never,
      { delivery: noDelivery(), heartbeat: () => {} } as never,
      { tools: {}, bot: { check: () => ({ ok: true }) }, context: { headEntryIdAfterTurn: (text: string) => text } } as never
    )
    // Their OpenCode makes its database at its first start; the sign-in is put there as it keeps it.
    await runtime.auth({ force: true, signal: AbortSignal.timeout(30_000) } as never)
    await runtime.launchChanged?.()
    const path = join(data, 'opencode.db')
    await vi.waitFor(() => { const db = new DatabaseSync(path); try { db.prepare("INSERT INTO credential (id, integration_id, label, value, active, time_created, time_updated) VALUES ('cred_theirs', 'stub', 'default', ?, 1, 1, 1)").run(JSON.stringify(stubAccount(expires))) } finally { db.close() } }, { timeout: 10_000 })
    const answered = await turn(true).then((result) => result.text, (e) => { if (!statuses.length) throw e; return 'failed' })
    if (!statuses.length) expect(answered).toBe('The answer.')
    expect(stub.renewals).toEqual(renewals)
    const group = stub.requests.filter((request) => JSON.stringify(request.body).includes('canary-group'))
    expect(group.length).toBeGreaterThan(0)
    expect(new Set(group.map((request) => request.authorization))).toEqual(new Set([`Bearer ${used}`]))
    // What their own OpenCode was asked for the renewal says nothing of the Group.
    expect(stub.requests.filter((request) => !group.includes(request)).every((request) => !JSON.stringify(request.body).includes('canary'))).toBe(true)
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const theirs = JSON.parse(String(db.prepare("SELECT value FROM credential WHERE id = 'cred_theirs'").get()!.value)) as Record<string, unknown>
      expect(theirs).toMatchObject({ methodID: STUB_ACCOUNT_METHOD, access: used })
    } finally {
      db.close()
    }
  }, 120_000)
})
