// A read of the secret store that fails, at any moment of a write: what was saved before must stay. Each operation runs
// once for every read it makes, with that read refused, alone or with every read after it.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SecretRequests } from '../../src/mms/secrets/SecretRequests'
import { SecretShares } from '../../src/mms/secrets/SecretShares'
import { SecretVault } from '../../src/mms/secrets/SecretVault'

const reads = vi.hoisted(() => ({ made: [] as string[], refuse: (_index: number): boolean => false, absent: false }))
// A look that wrongly finds no file, as a refused one does.
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, existsSync: (path: string) => !(reads.absent && String(path).endsWith('.json')) && actual.existsSync(path) }
})
vi.mock('../../src/mms/data/privateAcl', async (original) => {
  const actual = await original<typeof import('../../src/mms/data/privateAcl')>()
  return {
    ...actual,
    readPrivateFile: (path: string) => {
      const index = reads.made.push(path) - 1
      if (reads.refuse(index)) throw Object.assign(new Error('refused'), { code: 'EACCES' })
      return actual.readPrivateFile(path)
    }
  }
})

const homes: string[] = []
afterEach(() => {
  reads.refuse = () => false
  reads.absent = false
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function setup() {
  const home = mkdtempSync(join(tmpdir(), 'mousse-read-fails-'))
  homes.push(home)
  let now = Date.parse('2026-12-01T10:00:00Z')
  const vault = new SecretVault({ profileRoot: home, threadAlive: () => true, now: () => now })
  const shares = new SecretShares({ profileRoot: home, vault, threadAlive: () => true, now: () => now })
  const requests = new SecretRequests(vault)
  vault.store('FIRST_KEY', 'dummy-first', { keep: 'saved', threadId: 't1' })
  vault.store('DAY_KEY', 'dummy-day', { keep: 'day', threadId: 't1' })
  vault.reveal('FIRST_KEY', 't1')
  const { shareId } = shares.share({ threadId: 't1', fields: [{ name: 'SHARED_KEY', value: 'dummy-shared' }], expiry: 'never', singleUse: false, audience: undefined })
  const file = (name: string): Record<string, any> => JSON.parse(readFileSync(join(home, 'secrets', name), 'utf8'))
  /** What was saved above, as the files hold it now. */
  const earlier = () => {
    const [refs, meta, shown, forms] = ['refs.json', 'meta.json', 'shown.json', 'shares.json'].map(file)
    return {
      values: [refs.FIRST_KEY, refs.DAY_KEY, refs.SHARED_KEY],
      kept: ['FIRST_KEY', 'DAY_KEY', 'SHARED_KEY'].map((name) => [meta[name]?.keep, meta[name]?.expiresAt, meta[name]?.threads.filter((id: string) => name !== 'FIRST_KEY' || id !== 't2')]),
      shown: shown.t1,
      form: forms[shareId]
    }
  }
  return { vault, shares, requests, earlier, shareId, file, monthLater: () => { now += 31 * 24 * 60 * 60 * 1000 } }
}
type Store = ReturnType<typeof setup>

const OPERATIONS: Array<[string, (store: Store) => void]> = [
  ['a card asks for a name that is taken', ({ requests }) => {
    void requests.request('t2', { label: 'Key', reason: 'x', name: 'FIRST_KEY' })
    requests.answer('t2', requests.list('t2')[0].requestId, 'dummy-new', 'saved')
  }],
  ['a write names a secret that is there', ({ vault }) => vault.store('FIRST_KEY', 'dummy-new', { keep: 'saved', threadId: 't2' })],
  ['Settings saves another key', ({ vault }) => vault.setKey('OTHER_KEY', 'dummy-new')],
  ['Use saved', ({ vault }) => vault.grant('FIRST_KEY', 't2')],
  ['Use saved of a secret given to one thread for a day', ({ vault }) => vault.grant('DAY_KEY', 't2')],
  ['Use saved of a secret from a form', ({ vault }) => vault.grant('SHARED_KEY', 't2')],
  ['a secret is shown', ({ vault }) => { vault.reveal('FIRST_KEY', 't2') }],
  ['a secret is used', ({ vault }) => vault.markUsed('FIRST_KEY')],
  ['another form is shared', ({ shares, monthLater }) => { monthLater(); shares.share({ threadId: 't2', fields: [{ name: 'FIRST_KEY', value: 'dummy-new' }], expiry: '1d', singleUse: false, audience: undefined }) }],
  ['the expiry check', ({ vault }) => { vault.sweep() }]
]

it.each(OPERATIONS)('keeps what was saved whichever read fails: %s', (_name, run) => {
  const attempt = (refuse: (index: number) => boolean, absent = false) => {
    const store = setup()
    const before = store.earlier()
    reads.made = []
    reads.refuse = refuse
    reads.absent = absent
    try { run(store) } catch { /* Refusing is fine; losing something is not. */ }
    reads.refuse = () => false
    reads.absent = false
    const made = reads.made.map((path) => basename(path))
    expect(store.earlier(), `reads: ${made.join(', ')}`).toEqual(before)
    return made.length
  }
  const count = attempt(() => false)
  expect(count).toBeGreaterThan(0)
  attempt(() => false, true)
  for (let failing = 0; failing < count; failing++) {
    attempt((index) => index === failing)
    attempt((index) => index >= failing)
  }
})

it('never calls a form revoked while its secret is still there, whichever read fails', () => {
  for (let failing = -1, count = 1; failing < count; failing++) {
    const { shares, shareId, file } = setup()
    reads.made = []
    reads.refuse = (index) => index === failing
    try { shares.revoke('t1', shareId) } catch { /* Said to have failed: the person tries again. */ }
    reads.refuse = () => false
    if (failing < 0) count = reads.made.length
    const revoked = Boolean(file('shares.json')[shareId].revokedAt)
    if (failing < 0) expect(revoked).toBe(true)
    if (revoked) expect(file('refs.json').SHARED_KEY).toBeUndefined()
  }
})
