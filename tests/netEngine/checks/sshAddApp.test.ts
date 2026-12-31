/**
 * Owner check `phase1b.ssh-add-app` (1b §3.4–§3.6): A adds B over SSH through its window, B answering at an SSH
 * test server in process (`Fabric.sshServer`: B's `mousse-cli net-engine ssh` is its daemon's `netEngine.ssh.serve`).
 * With the real helper (`MOUSSE_NET_HELPER`), B answers on the kit's test SSH server, its `mousse-cli` a stand-in
 * that carries the session to B's app in this process, and 1a pairings go over loopback.
 *
 * - an existing profile, one way only: A's row reads "Uses B", B's row connects on A's first inbound, and B holds
 *   no way back; a profile paired elsewhere is listed; a new one is made;
 * - a crash at each prepare step resumes with one profile and one grant;
 * - a removal on B survives A's retries, and a connected row never repeats prepare;
 * - an existing 1a row is kept, and a lost existing reply is answered again;
 * - a crash after the grant was saved, then a removal, then a restart with no retry leaves no grant and no row;
 * - a done request is answered again only while its grant still serves;
 * - `net-engine ssh` never starts a daemon;
 * - nothing the run starts listens outside loopback (after each case, as the OS reports it; `listened_off_loopback`).
 */
import { GRANT_WAYS } from '../../../src/shared/netEngine/local'
import { PassThrough } from 'node:stream'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { runNetEngineCommand } from '../../../src/cli/commands/netEngineSsh'
import type { PrepareStep } from '../../../src/mms/netEngine/ssh/prepare'
import { offLoopbackBinds } from './binds'
import {
  connectedBothWays,
  deviceState,
  eventually,
  Fabric,
  rowFor,
  step,
  type Computer
} from './harness'

vi.hoisted(() => {
  process.env.MOUSSE_NET_ENGINE_TELL_REMOVED_MS = '500'
})

const HOST = 'b.test'
/** Why the last Connect did not go through, for a failed step's message. */
let lastError = ''

describe('phase1b.ssh-add-app', () => {
  const fabric = new Fabric()
  fabric.network.minor = 1
  // As the real helper: B could call A back on A's own connection.
  fabric.network.bothWays = true
  let b: Computer
  let served: Array<Record<string, unknown>>
  let made = 0
  let lan = 0
  /** A computer on the test LAN: 1a pairings between them go over it; the SSH adds go over SSH. */
  const make = (name: string) => {
    fabric.network.routes.set(Buffer.from('endpoint-' + name).toString('hex'), [
      'tcp://192.168.70.' + ++lan + ':47100'
    ])
    return fabric.computer(name)
  }
  beforeAll(async () => {
    b = await make('b')
    served = await fabric.sshServer(HOST, b)
  }, 120_000)
  afterAll(() => fabric.close(), 180_000)
  // One computer, so loopback only: on Windows anything else raises a firewall prompt on the owner's desktop. macOS
  // and Linux runs are fenced to loopback by the kit; where the fence hides the OS's list, the fence holds instead.
  afterEach(async () => {
    if (process.env.MOUSSE_NET_ENGINE_CHECK_ROLE) return
    let binds
    try {
      binds = offLoopbackBinds()
    } catch (error) {
      if (process.platform === 'win32') throw error
      return
    }
    await step('listened_off_loopback', () => expect(binds).toEqual([]))
  }, 60_000)

  /** A's window: resolve, trust the key, list B's profiles. */
  async function begin(a: Computer) {
    const resolved = await step(undefined, () =>
      a.dispatch('netEngine.ssh.resolve', { target: `me@${HOST}` }, true)
    )
    const probe = await step(undefined, () =>
      a.dispatch('netEngine.ssh.probe', { routeId: resolved.routeId, host: HOST }, true)
    )
    await step(undefined, () =>
      a.dispatch(
        'netEngine.ssh.trust',
        { routeId: resolved.routeId, sha256: probe.sha256, host: HOST },
        true
      )
    )
    const list = await step(undefined, () =>
      a.dispatch(
        'netEngine.ssh.profiles',
        { routeId: resolved.routeId, host: HOST, user: 'me' },
        true
      )
    )
    return { resolved, list: list as { profiles: Array<{ selector: string; label: string }> } }
  }

  /** Connect with `choice`; answers whether it went through (a crash or a lost reply does not). */
  async function connect(
    a: Computer,
    routeId: string,
    choice: { selector?: string; newLabel?: string }
  ) {
    return a
      .dispatch(
        'netEngine.ssh.connect',
        { routeId, target: `me@${HOST}`, host: HOST, user: 'me', ...choice },
        true
      )
      .then(
        () => true,
        (error) => {
          lastError = String(error?.message ?? error) + ' ' + JSON.stringify(error?.details ?? {})
          return false
        }
      )
  }

  /**
   * The labels of B's profiles after an add, asked at B itself: `begin` again would be a sixth SSH connection within
   * 30 s, which A's helper holds back until the first is that old (its limit for one computer).
   */
  const labelsAtB = async () =>
    ((await b.mms.sshRemote()!.serve({ op: 'profiles' })).profiles as Array<{ label: string }>).map((profile) => profile.label)
  const bSelector = () => b.mms.sshRemote()!.selectorOf(b.mms.netEngine.profileDir)
  const sshRow = (a: Computer) =>
    a.mms.netEngine.peerRows().find((row) => row.source === 'ssh' && row.state !== 'removed')
  /** A repeats prepare, as its recovery does after a restart. */
  const repeat = (a: Computer) => a.mms.netEngine.sshAdd().prepare(sshRow(a)!)
  const grantsAt = (identity: string, of: string) =>
    fabric.grantsAt(identity).then((grants) => grants.filter((grant) => grant.caller === of))
  const crashOnce = (at: PrepareStep) => {
    b.mms.sshRemote()!.crashAt = (step) => {
      if (step !== at) return false
      b.mms.sshRemote()!.crashAt = undefined
      return true
    }
  }
  const loseOnce = () => {
    fabric.network.sshLose = (request) => {
      if (request.op !== 'prepare') return false
      fabric.network.sshLose = undefined
      return true
    }
  }

  it('adds an existing profile one way; B connects on A’s first inbound; B gets no way back', async () => {
    const a = await make(`a${++made}`)
    const { resolved, list } = await begin(a)
    expect(list.profiles.map((profile) => profile.selector)).toContain(bSelector())
    const from = fabric.crossed.length
    const asked = vi.spyOn(b.mms.netEngine['helper']!['channel'], 'request')
    // Connect reads the list it was shown: B is signed in to once more, for prepare (§3.4's four sessions).
    const listed = served.filter((request) => request.op === 'profiles').length
    expect(listed).toBeGreaterThan(0)
    expect(await connect(a, resolved.routeId, { selector: bSelector() }), lastError).toBe(true)
    expect(served.filter((request) => request.op === 'profiles')).toHaveLength(listed)
    await step('unreachable', () =>
      eventually(() => {
        const row = sshRow(a)!
        expect(deviceState(a, row.localId)).toBe('connected')
        const onB = rowFor(b, a)!
        expect(onB.state).toBe('connected')
        expect(
          b.mms.netEngine.status().devices.find((device) => device.node === onB.localId)?.direction
        ).toBe('in')
      }, 30_000)
    )
    await step('two_way', async () => expect(await grantsAt(a.endpoint, b.endpoint)).toEqual([]))
    // It has none, so it doesn't try: A's helper would refuse each stream, once a second for as long as A is connected.
    await step('called_back', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(asked.mock.calls.filter(([op]) => op === 'stream.open')).toEqual([])
      asked.mockRestore()
    })
    // Added over SSH, A may come in by every way B has on, like any paired device.
    await eventually(async () =>
      expect((await grantsAt(b.endpoint, a.endpoint)).map((grant) => grant.ways)).toEqual([[...GRANT_WAYS]])
    )
    await step('ssh_row_pairback', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(fabric.crossed.slice(from).filter((row) => row.header.t === 'pairback')).toEqual([])
    })
  }, 120_000)

  it('makes no profile unasked: Connect needs a profile picked or a new one named, not both', async () => {
    const a = await make(`a${++made}`)
    const { resolved } = await begin(a)
    const before = served.filter((request) => request.op === 'prepare').length
    for (const choice of [{}, { selector: bSelector(), newLabel: 'Both' }]) {
      expect(await connect(a, resolved.routeId, choice)).toBe(false)
      expect(lastError).toContain('needs selector or newLabel')
    }
    expect(served.filter((request) => request.op === 'prepare')).toHaveLength(before)
    expect(sshRow(a)).toBeUndefined()
  }, 120_000)

  it('lists a profile paired elsewhere, and makes a new one', async () => {
    const c = await make('c')
    await fabric.pair(b, c)
    const a = await make(`a${++made}`)
    const { resolved, list } = await begin(a)
    await step('refused_paired_profile', () =>
      expect(list.profiles.map((profile) => profile.selector)).toContain(bSelector())
    )
    expect(await connect(a, resolved.routeId, { newLabel: 'Fresh' })).toBe(true)
    await step('unreachable', () =>
      eventually(() => expect(sshRow(a)!.state).toBe('connected'), 30_000)
    )
    const labels = await labelsAtB()
    await step('duplicate_after_crash', () =>
      expect(labels.filter((label) => label === 'Fresh')).toHaveLength(1)
    )
  }, 180_000)

  it.each([
    'journaled',
    'profile',
    'networking',
    'row',
    'grant-saved',
    'grant-stored'
  ] as PrepareStep[])(
    'resumes after a crash at %s with one profile and one grant',
    async (at) => {
      const a = await make(`a${++made}`)
      const { resolved } = await begin(a)
      const label = `New ${at}`
      crashOnce(at)
      expect(await connect(a, resolved.routeId, { newLabel: label })).toBe(false)
      expect(sshRow(a)!.state).toBe('ssh_requested')
      await step('remote_failed', () => repeat(a))
      const labels = await labelsAtB()
      await step('duplicate_after_crash', () => expect(labels.filter((made) => made === label)).toHaveLength(1))
      await step('stuck_granting', () =>
        eventually(() => {
          expect(sshRow(a)!.state).toBe('connected')
        }, 30_000)
      )
      const identity = sshRow(a)!.endpoint
      await step('duplicate_grant', async () =>
        expect(await grantsAt(identity, a.endpoint)).toHaveLength(1)
      )
    },
    120_000
  )

  it('keeps a removal on B through A’s retries, and a connected row never repeats prepare', async () => {
    const a = await make(`a${++made}`)
    const { resolved } = await begin(a)
    loseOnce()
    expect(await connect(a, resolved.routeId, { selector: bSelector() })).toBe(false)
    await eventually(() => expect(rowFor(b, a)?.state).toBe('ssh_granted'))
    await b.dispatch('netEngine.remove', { node: rowFor(b, a)!.localId }, true)
    await step('removal_undone', async () => {
      await expect(repeat(a)).rejects.toMatchObject({ details: { reason: 'removed' } })
      expect(sshRow(a)).toBeUndefined()
      expect(rowFor(b, a)).toBeUndefined()
      expect(await grantsAt(b.endpoint, a.endpoint)).toEqual([])
    })

    // Connected, then removed on B: A's restart must not send prepare again.
    const a2 = await make(`a${++made}`)
    const second = await begin(a2)
    expect(await connect(a2, second.resolved.routeId, { selector: bSelector() })).toBe(true)
    await eventually(() => expect(sshRow(a2)!.state).toBe('connected'), 30_000)
    const id = sshRow(a2)!.ssh!.requestId
    await b.dispatch('netEngine.remove', { node: rowFor(b, a2)!.localId }, true)
    const before = served.filter((request) => request.request_id === id).length
    await fabric.restartHelper(a2)
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    await step('removal_undone', () =>
      expect(served.filter((request) => request.request_id === id).length).toBe(before)
    )
  }, 180_000)

  it('keeps an existing 1a row and answers a lost existing reply again', async () => {
    const a = await make(`a${++made}`)
    const { ownerOnCaller } = await fabric.pair(b, a)
    // A drops its side and B does not hear of it: B's row for A stays, with A's grant.
    fabric.decide = (row) => (row.from === a.endpoint && row.header.t === 'access.state' ? 'drop' : undefined)
    await a.dispatch('netEngine.remove', { node: ownerOnCaller }, true)
    const kept = rowFor(b, a)!
    const { resolved } = await begin(a)
    loseOnce()
    expect(await connect(a, resolved.routeId, { selector: bSelector() })).toBe(false)
    // An add that is not finished may have paired the two again: B is not told of the removal before it.
    fabric.decide = undefined
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    await step('existing_reply_lost', async () => {
      const row = await repeat(a)
      expect(row.state).toBe('ssh_granted')
    })
    await step('1a_row_lost', () => {
      const now = rowFor(b, a)!
      expect(now.localId).toBe(kept.localId)
      expect(now.source).toBeUndefined()
      expect(now.grant).toBe(kept.grant)
    })
  }, 180_000)

  it('adds a computer removed a moment ago, which could not end the old pairing yet', async () => {
    const a = await make(`a${++made}`)
    const { ownerOnCaller } = await fabric.pair(b, a)
    const { resolved } = await begin(a)
    // Its first try fails; until the next one it answers a request to be added with `busy`.
    b.fake?.refuse('grant.remove', 'store_failed')
    await a.dispatch('netEngine.remove', { node: ownerOnCaller }, true)
    if (b.fake) await eventually(() => expect(b.mms.netEngine.peerRows().find((row) => row.endpoint === a.endpoint)?.state).toBe('removing'))
    expect(await connect(a, resolved.routeId, { selector: bSelector() }), lastError).toBe(true)
    for (const [on, other] of [[a, b], [b, a]] as const) {
      expect(on.mms.netEngine.peerRows().filter((row) => row.endpoint === other.endpoint && row.state !== 'removed')).toHaveLength(1)
      expect(rowFor(on, other)).toMatchObject({ state: expect.stringMatching(/^(connected|ssh_granted)$/) })
    }
    expect(await grantsAt(b.endpoint, a.endpoint)).toHaveLength(1)
  }, 180_000)

  it('leaves no grant and no row after a crash past the grant, a removal and a restart with no retry', async () => {
    const a = await make(`a${++made}`)
    const { resolved } = await begin(a)
    crashOnce('grant-saved')
    expect(await connect(a, resolved.routeId, { selector: bSelector() })).toBe(false)
    const onB = rowFor(b, a)!
    expect(onB.state).toBe('ssh_granting')
    await b.dispatch('netEngine.remove', { node: onB.localId }, true)
    await fabric.restartEngine(b)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    await step('grant_survived_removal', async () => {
      expect(await grantsAt(b.endpoint, a.endpoint)).toEqual([])
      expect(rowFor(b, a)).toBeUndefined()
    })
  }, 180_000)

  it('never lets a prepare running through a removal on B record its grant or row', async () => {
    const a = await make(`a${++made}`)
    const { resolved } = await begin(a)
    let removal: Promise<void> | undefined
    // B's owner removes A while prepare is between its row and its grant: the removal waits for that prepare.
    b.mms.sshRemote()!.crashAt = (at) => {
      if (at !== 'row') return false
      b.mms.sshRemote()!.crashAt = undefined
      removal = b.mms.netEngine.pairing().remove(rowFor(b, a)!.localId)
      return false
    }
    expect(await connect(a, resolved.routeId, { selector: bSelector() })).toBe(false)
    expect(lastError).toContain('removed')
    await removal
    // Nothing is left of the add at A.
    expect(sshRow(a)).toBeUndefined()
    const id = String(served.filter((request) => request.op === 'prepare').at(-1)!.request_id)
    await step('grant_survived_removal', async () => {
      expect(await grantsAt(b.endpoint, a.endpoint)).toEqual([])
      expect(rowFor(b, a)).toBeUndefined()
      expect(b.mms.sshRemote()!.requests.get(id)?.state).toBe('removed')
    })
  }, 120_000)

  it('removes the unrecorded grant of a request gone past its age, and owes no pairing for it', async () => {
    const a = await make(`a${++made}`)
    const { resolved } = await begin(a)
    crashOnce('grant-saved')
    expect(await connect(a, resolved.routeId, { selector: bSelector() })).toBe(false)
    expect(rowFor(b, a)?.state).toBe('ssh_granting')
    expect(await grantsAt(b.endpoint, a.endpoint)).toHaveLength(1)
    // The request ages out of B's journal; B's next start finds the row's request gone.
    b.mms.sshRemote()!.requests.prune(Date.now() / 1000 + 1)
    await fabric.restartHelper(b)
    await step('grant_survived_removal', () =>
      eventually(async () => {
        expect(await grantsAt(b.endpoint, a.endpoint)).toEqual([])
        expect(rowFor(b, a)).toBeUndefined()
      }, 10_000)
    )
    await fabric.restartHelper(b)
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    await step('ssh_row_pairback', () => expect(rowFor(b, a)).toBeUndefined())
  }, 120_000)

  it('answers a done request again only while its grant still serves', async () => {
    const a = await make(`a${++made}`)
    const { resolved } = await begin(a)
    loseOnce()
    expect(await connect(a, resolved.routeId, { selector: bSelector() })).toBe(false)
    await eventually(() => expect(rowFor(b, a)?.state).toBe('ssh_granted'))
    const [grant] = await grantsAt(b.endpoint, a.endpoint)
    // The grant goes without the request hearing of it.
    await b.engine.request('grant.remove', { grant: grant!.grant })
    await step('removed_grant_reported_live', () =>
      expect(repeat(a)).rejects.toMatchObject({ details: { reason: 'removed' } })
    )
  }, 120_000)

  it('converts both rows of an SSH add only on a Send link’s PAIRED, and then pairs both ways', async () => {
    const a = await make(`a${++made}`)
    const { resolved } = await begin(a)
    expect(await connect(a, resolved.routeId, { selector: bSelector() }), lastError).toBe(true)
    await eventually(() => expect(sshRow(a)!.state).toBe('connected'), 30_000)
    // A sends B a link; B opens it and types the code A shows.
    const link = await a.dispatch('netEngine.invite', { kind: 'link', way: 'lan' }, true)
    const joined = b
      .dispatch('netEngine.join', { ticket: link.uri, arrival: 'link', access: { level: 'full' } }, true)
      .then(
        () => undefined,
        (error: unknown) => error
      )
    await eventually(() =>
      expect(
        b.mms.netEngine.status().joins?.find((join) => join.invitation === link.invitation)?.needsCode
      ).toBe(true)
    )
    const code = a.mms.netEngine.pairing().inviteShare(link.invitation).code
    await b.dispatch('netEngine.join.code', { invitation: link.invitation, code }, true)
    expect(await joined).toBeUndefined()
    // A row that kept `source: "ssh"` (the `ssh-row-not-converted` control) never finishes pairing.
    await step('stuck_finishing', () => connectedBothWays(a, b))
    await step('stuck_finishing', () => {
      expect(rowFor(a, b)?.source).toBeUndefined()
      expect(rowFor(b, a)?.source).toBeUndefined()
    })
  }, 180_000)

  it('never starts a daemon from net-engine ssh', async () => {
    const asked: Array<{ disableAutoStart?: boolean }> = []
    const stdin = new PassThrough()
    let out = ''
    const done = runNetEngineCommand(
      { subcommand: 'ssh', globals: { homeDir: '' } } as never,
      (async (options: { disableAutoStart?: boolean }) => {
        asked.push(options)
        throw new Error('no daemon')
      }) as never,
      { stdin, stdout: { write: (text: string) => (out += text) } }
    )
    stdin.end('{"op":"profiles"}\n')
    await done
    await step('daemon_started', () =>
      expect(asked.map((options) => options.disableAutoStart)).toEqual([true])
    )
    expect(out).toContain('"remote_not_running"')
  })
})
