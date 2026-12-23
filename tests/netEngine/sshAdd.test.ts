/**
 * Add over SSH on A (1b §3.4 steps 3–6, retry safety): the journal row is written before `prepare` is sent, B's
 * reply pins it with its SSH route, a lost reply is repeated with the same request id, a removed request stops the
 * repeats, and a row that has been connected never repeats. The helper is a stub that records what it was asked.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { NetError } from '../../src/shared/net/errors'
import { NetDatabase } from '../../src/mms/net/store/database'
import type { EngineHelper } from '../../src/mms/netEngine/helper/connections'
import { SshAdd, sshErrorText } from '../../src/mms/netEngine/ssh/add'
import { EnginePeerStore } from '../../src/mms/netEngine/store'

const cleanups: Array<() => unknown> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const B = 'bb'.repeat(32)
const SELECTOR = 'abcdefghijklmnopqrstuvwxyz'

function a(answers: {
  prepare: (request: Record<string, unknown>) => Record<string, unknown>
  dial?: () => Promise<number>
  /** A helper refusal to throw for `op`, as the helper channel builds it. */
  refuse?: (op: string) => Error | undefined
  /** The shell `ssh.run` answers with; none, as a helper from before Windows remotes answers. */
  shell?: string
}) {
  const dir = mkdtempSync(join(tmpdir(), 'engine-ssh-'))
  const db = new NetDatabase({ profileDir: dir })
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    () => db.close()
  )
  const peers = new EnginePeerStore(db)
  const asked: Array<[string, any]> = []
  /** What the journal held when `prepare` went out. */
  const atPrepare: string[] = []
  let dials = 0
  const helper = {
    ready: () => true,
    claim: () => undefined,
    dial: async () => {
      dials += 1
      return answers.dial ? answers.dial() : 1
    },
    request: async (op: string, fields: any) => {
      asked.push([op, fields])
      const refusal = answers.refuse?.(op)
      if (refusal) throw refusal
      if (op === 'ssh.run') {
        if (fields.request.op === 'prepare') {
          atPrepare.push(peers.all().map((row) => `${row.state}:${row.source}`).join(','))
          return { reply: answers.prepare(fields.request), ...(answers.shell ? { shell: answers.shell } : {}) }
        }
        return {
          reply: { computer: 'B', os: 'macos', profiles: [{ selector: SELECTOR, label: 'Main', networking: true }] },
          ...(answers.shell ? { shell: answers.shell } : {})
        }
      }
      return {}
    }
  } as unknown as EngineHelper
  let now = 1_800_000_000
  const ssh = new SshAdd({
    peers,
    helper: () => helper,
    identity: () => 'aa'.repeat(32),
    name: () => 'A',
    limits: () => ({ deadlineMs: 5_000, maxAgeSecs: 86_400 }),
    changed: () => undefined,
    now: () => now,
    addRoute: async () => undefined
  })
  return {
    ssh,
    peers,
    asked,
    atPrepare,
    dials: () => dials,
    later: (secs: number) => (now += secs)
  }
}

const reply = { identity: B, name: 'B', selector: SELECTOR, grant_id: '4', existing: false, already: false, starts_at_login: true }
const choice = { routeId: 'r1', target: 'me@b', host: 'b', user: 'me', selector: SELECTOR }

describe('Add over SSH (A)', () => {
  it('journals before sending, then pins B with its SSH route and dials', async () => {
    const s = a({ prepare: () => reply })
    const row = await s.ssh.connect(choice)
    expect(s.atPrepare).toEqual(['ssh_requested:ssh'])
    expect(row).toMatchObject({ endpoint: B, state: 'ssh_granted', source: 'ssh', name: 'B' })
    const prepare = s.asked.find(([op, fields]) => op === 'ssh.run' && fields.request.op === 'prepare')![1]
    expect(prepare.request).toMatchObject({ request_id: row.ssh!.requestId, selector: SELECTOR, joiner: 'aa'.repeat(32), joiner_name: 'A' })
    expect(row.ssh!.requestId).toMatch(/^[0-9a-f]{32}$/)
    expect(s.asked.find(([op]) => op === 'peer.add')![1]).toEqual({
      identity: B,
      name: 'B',
      ssh: { route_id: 'r1', selector: SELECTOR, shell: 'sh' },
      // The one B gave its `grant.add`.
      receipt: row.ssh!.requestId
    })
    s.ssh.connected(s.peers.get(row.localId)!)
    expect(s.peers.get(row.localId)).toMatchObject({ state: 'connected', ssh: { everConnected: true } })
  })

  it('keeps a row made with this computer\'s old key when the same computer is added again', async () => {
    const s = a({ prepare: () => reply })
    const old = await s.ssh.connect(choice)
    s.ssh.connected(s.peers.get(old.localId)!)
    s.peers.retireForNewKey(1)
    const again = await s.ssh.connect({ ...choice, routeId: 'r2' })
    expect(again).toMatchObject({ endpoint: B, state: 'ssh_granted' })
    // Its history stays until the owner removes it; the list shows only the new pairing.
    expect(s.peers.get(old.localId)).toMatchObject({ state: 'key_replaced', source: 'ssh' })
  })

  it('repeats a lost reply with the same request id', async () => {
    let first = true
    const ids: unknown[] = []
    const s = a({
      prepare: (request) => {
        ids.push(request.request_id)
        if (first) {
          first = false
          return { error: 'remote_failed' }
        }
        return { ...reply, already: true }
      }
    })
    await expect(s.ssh.connect(choice)).rejects.toMatchObject({ details: { reason: 'remote_failed' } })
    const row = s.peers.all()[0]!
    expect(row.state).toBe('ssh_requested')
    await s.ssh.prepare(row)
    expect(ids[0]).toBe(ids[1])
    expect(s.asked.filter(([op]) => op === 'peer.add').map(([, fields]) => fields.receipt)).toEqual([ids[0]])
    expect(s.peers.all()).toHaveLength(1)
  })

  it('takes up an unfinished add of the same profile, over the login Connect was pressed with now', async () => {
    let answer: Record<string, unknown> = { error: 'remote_failed' }
    const ids: unknown[] = []
    const s = a({
      prepare: (request) => {
        ids.push(request.request_id)
        return answer
      }
    })
    await expect(s.ssh.connect(choice)).rejects.toBeTruthy()
    answer = reply
    const row = await s.ssh.connect({ ...choice, routeId: 'r2' })
    expect(ids[0]).toBe(ids[1])
    expect(s.peers.all()).toHaveLength(1)
    expect(row).toMatchObject({ state: 'ssh_granted', ssh: { routeId: 'r2' } })
    // Another profile of that computer is another add.
    answer = { error: 'remote_failed' }
    await expect(s.ssh.connect({ ...choice, selector: undefined, newLabel: 'Work' })).rejects.toBeTruthy()
    expect(ids[2]).not.toBe(ids[0])
  })

  it('asks anew when the unfinished add it takes up is over at B', async () => {
    const answers = [{ error: 'remote_failed' }, { error: 'removed' }, reply]
    const ids: unknown[] = []
    const s = a({
      prepare: (request) => {
        ids.push(request.request_id)
        return answers.shift()!
      }
    })
    await expect(s.ssh.connect(choice)).rejects.toBeTruthy()
    expect((await s.ssh.connect(choice)).state).toBe('ssh_granted')
    expect(new Set(ids).size).toBe(2)
    expect(s.asked.filter(([op]) => op === 'peer.add').map(([, fields]) => fields.receipt)).toEqual([ids[2]])
    expect(s.peers.all().filter((row) => row.state !== 'removed')).toHaveLength(1)
  })

  it('says in words that B ended the pairing before the last step, and leaves no row', async () => {
    const s = a({
      prepare: () => reply,
      refuse: (op) =>
        op === 'peer.add'
          ? new NetError('peer_offline', 'pair again (NOT_PAIRED)', { details: { reason: 'not_paired', helper: 'not_paired' } })
          : undefined
    })
    await expect(s.ssh.connect(choice)).rejects.toMatchObject({ message: sshErrorText('removed', 'b'), details: { reason: 'not_paired' } })
    expect(s.peers.all().filter((row) => row.state !== 'removed')).toEqual([])
  })

  it('stops repeating once B removed it, once it has connected, and past the maximum age', async () => {
    const s = a({ prepare: () => ({ error: 'removed' }) })
    await expect(s.ssh.connect(choice)).rejects.toMatchObject({ message: sshErrorText('removed', 'b') })
    expect(s.peers.all()[0]!.state).toBe('removed')

    const t = a({ prepare: () => reply })
    const row = await t.ssh.connect(choice)
    t.ssh.connected(t.peers.get(row.localId)!)
    const before = t.asked.length
    await expect(t.ssh.prepare(t.peers.get(row.localId)!)).rejects.toBeTruthy()
    expect(t.asked.length).toBe(before)

    const u = a({ prepare: () => ({ error: 'remote_failed' }) })
    await expect(u.ssh.connect(choice)).rejects.toBeTruthy()
    u.later(90_000)
    await expect(u.ssh.prepare(u.peers.all()[0]!)).rejects.toMatchObject({ details: { reason: 'expired' } })
    expect(u.peers.all()[0]!.state).toBe('removed')
  })

  it('records nothing over a removal made here while B answered', async () => {
    let s!: ReturnType<typeof a>
    s = a({
      prepare: () => {
        const row = s.peers.all()[0]!
        s.peers.advance(row.localId, ['ssh_requested'], { state: 'removing' })
        return reply
      }
    })
    await expect(s.ssh.connect(choice)).rejects.toMatchObject({ details: { reason: 'removed_here' } })
    expect(s.peers.all()[0]!.state).toBe('removing')
    expect(s.dials()).toBe(0)
  })

  it('parks a first dial on an SSH login only the owner can fix, and tries other failures again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    cleanups.push(() => vi.useRealTimers())
    // Past `pairingRetryMs` (5 s by default) a few times over.
    const wait = () => vi.advanceTimersByTimeAsync(20_000)
    const refused = (why: string) => async () => {
      throw new NetError('peer_offline', undefined, { details: { helper: 'unreachable', why } })
    }
    for (const why of ['auth_denied', 'host_key_changed', 'host_key_unknown']) {
      const s = a({ prepare: () => reply, dial: refused(why) })
      await s.ssh.connect(choice)
      await wait()
      expect(s.dials()).toBe(1)
    }
    const t = a({ prepare: () => reply, dial: refused('timeout') })
    await t.ssh.connect(choice)
    await wait()
    expect(t.dials()).toBeGreaterThan(1)
    t.ssh.dispose()
    const after = t.dials()
    await wait()
    expect(t.dials()).toBe(after)
  })

  it('shows a helper refusal by its reason, never the remote output or an internal error', async () => {
    const output = "'exec' is not recognized as an internal or external command, operable program or batch file."
    // What the helper channel builds for `{code: 'windows_remote_unsupported', reason: <the remote's output>}`: the
    // code is no Net error code, so it arrives as `internal` with the output as its text.
    const s = a({
      prepare: () => reply,
      refuse: (op) =>
        op === 'ssh.run'
          ? new NetError('internal', output, {
              details: { reason: 'windows_remote_unsupported', helper: 'windows_remote_unsupported' }
            })
          : undefined
    })
    const refused = await s.ssh.profiles('r1', 'animatrix', 'me').catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(NetError)
    expect(refused).toMatchObject({
      code: 'bad_request',
      message: sshErrorText('windows_remote_unsupported', 'animatrix', 'me'),
      details: { reason: 'windows_remote_unsupported', detail: output }
    })
  })

  it('says what was said with a failure it has no line for, never its code', async () => {
    const s = a({
      prepare: () => ({ error: 'remote_failed', message: 'the profile\nis locked' }),
      refuse: (op) =>
        op === 'ssh.resolve'
          ? new NetError('internal', 'the config is odd', { details: { reason: 'some_new_code', helper: 'some_new_code' } })
          : undefined
    })
    await expect(s.ssh.resolve('me@b')).rejects.toMatchObject({
      message: "Mousse on me@b didn't answer as expected (the config is odd).",
      details: { reason: 'some_new_code', detail: 'the config is odd' }
    })
    await expect(s.ssh.connect(choice)).rejects.toMatchObject({
      message: "Mousse on b didn't answer as expected (the profile is locked).",
      details: { reason: 'remote_failed', detail: 'the profile is locked' }
    })
  })

  it('keeps the shell the helper learned for B (Windows cmd or PowerShell) and binds the route with it', async () => {
    for (const shell of ['cmd', 'powershell'] as const) {
      const s = a({ prepare: () => reply, shell })
      expect((await s.ssh.profiles('r1', 'b', 'me')).shell).toBe(shell)
      const row = await s.ssh.connect(choice)
      expect(row.ssh!.shell).toBe(shell)
      expect(s.asked.find(([op]) => op === 'peer.add')![1].ssh).toEqual({ route_id: 'r1', selector: SELECTOR, shell })
    }
    // No shell in the answer (an older helper) is sh.
    const t = a({ prepare: () => reply })
    expect((await t.ssh.profiles('r1', 'b', 'me')).shell).toBe('sh')
  })

  it('lists only well-formed profile selectors', async () => {
    const s = a({ prepare: () => reply })
    expect((await s.ssh.profiles('r1', 'b', 'me')).profiles.map((item) => item.selector)).toEqual([SELECTOR])
  })
})
