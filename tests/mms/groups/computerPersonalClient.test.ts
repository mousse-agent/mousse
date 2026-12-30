/**
 * Asking computer (A) side of adding a personal bot from another computer on the same Mousse ID
 * (docs/plans/groups-add-bot-from-any-computer.md, slice 3).
 *
 * Inputs covered:
 * - Account & device filtering: same-account computer offering v1, same-account computer online without v1,
 *   other-account / manual pairing, offline same-account computer (does not block others).
 * - Persistence & recovery: save-before-send failure sends nothing, restart resend with exact same opId and no
 *   duplicate, reconnect resend on offline->online transition, terminal answer (added / refused) clears saved request,
 *   unknown / offline keeps saved request.
 * - Scope & invalidation: sign-out clears saved requests and cached rows, unlink / taken off account clears saved
 *   requests and cached rows, stale list/add reply arriving after account switch is dropped.
 * - Local-window gate: registered handlers refuse bridge callers and routed agents (`access_denied`).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ComputerPersonalClient,
  filePendingComputerAddStore,
  type PendingComputerAddRecord
} from '../../../src/mms/groups/computerPersonalClient'
import { registerGroupComputerMethods } from '../../../src/mms/groups/registerComputerGroups'
import { DomainHandlerRegistry } from '../../../src/mms/protocol/domainRegistry'
import type { HandlerContext } from '../../../src/mms/protocol/handlers'
import { CHAT_CAPABILITY } from '../../../src/shared/chats'
import { newId, type NodeId } from '../../../src/shared/net'
import type { RoutedReply } from '../../../src/shared/bridge/routed'
import type { GroupComputerAddRequest } from '../../../src/shared/groupsComputerPersonal'

const tempDirs: string[] = []
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const groupId = 'a'.repeat(32)
const spaceId = '7'.repeat(32)
const otherSpaceId = '8'.repeat(32)
const channelId = 'b'.repeat(32)
const botId = 'c'.repeat(32)
const snapshotId = 'd'.repeat(64)
const ACCOUNT_1 = '1'.repeat(32)
const ACCOUNT_2 = '2'.repeat(32)

const baseRequest = (opId = 'op-1'): GroupComputerAddRequest => ({
  groupId,
  channelId,
  mousseBotId: 'pip',
  opId,
  snapshotId,
  about: 'Helps with plans',
  skills: [],
  abilities: [{ abilityId: 'answer', version: 1, to: [] }]
})

const listReply = (mousseBotId = 'pip', name = 'Pip'): RoutedReply => ({
  ok: true,
  result: {
    snapshotId,
    rolesVersion: 3,
    bots: [{ mousseBotId, name, about: '', joined: false }],
    template: {
      groupId,
      personal: true,
      about: '',
      skills: [],
      abilities: [{ abilityId: 'answer', name: 'Answer questions', about: '', kind: 'answer', version: 1, to: [] }],
      groupOwner: 'e'.repeat(32),
      agreements: [],
      canEdit: true
    }
  }
})

function makeRig(opts: { filePath?: string; initialAccount?: string | undefined; accountKnown?: boolean } = {}) {
  const dir = opts.filePath ? undefined : mkdtempSync(join(tmpdir(), 'mousse-comp-group-'))
  if (dir) tempDirs.push(dir)
  const filePath = opts.filePath ?? join(dir!, 'pending-computer-adds.json')

  const nodeB = newId('node') as NodeId
  const nodeOffline = newId('node') as NodeId
  const nodeOtherAccount = newId('node') as NodeId
  const nodeNoV1 = newId('node') as NodeId

  let account: string | undefined = 'initialAccount' in opts ? opts.initialAccount : ACCOUNT_1
  let accountKnown = opts.accountKnown ?? true
  const peers = new Map<NodeId, { device: string; pairing: string }>([
    [nodeB, { device: 'comp-b', pairing: 'pair-b1' }],
    [nodeOffline, { device: 'comp-off', pairing: 'pair-off1' }],
    [nodeNoV1, { device: 'comp-old', pairing: 'pair-old1' }]
  ])
  const onlineMap = new Map<NodeId, boolean>([
    [nodeB, true],
    [nodeOffline, false],
    [nodeOtherAccount, true],
    [nodeNoV1, true]
  ])
  const computers = [
    { node: nodeB, name: 'AGIbook' },
    { node: nodeOffline, name: 'Desk' },
    { node: nodeOtherAccount, name: 'Other' },
    { node: nodeNoV1, name: 'OldMac' }
  ]

  const peerListeners = new Set<() => void>()
  const statusListeners = new Set<(node: NodeId) => void>()
  const accountListeners = new Set<() => void>()
  const linkListeners = new Set<(linked: boolean, acct?: string) => void>()
  const emitChanged = vi.fn()
  const listVersion = vi.fn(async (node: NodeId) => (node === nodeNoV1 ? undefined : 1))
  const call = vi.fn(async (): Promise<RoutedReply> => listReply())
  const fileStore = filePendingComputerAddStore(filePath)

  const client = new ComputerPersonalClient({
    profileId: 'prof-1',
    account: () => account,
    accountKnown: () => accountKnown,
    computerPeer: (node) => peers.get(node),
    computers: () => computers,
    online: (node) => onlineMap.get(node) === true,
    listVersion,
    call,
    store: fileStore,
    onPeers: (fn) => (peerListeners.add(fn), () => peerListeners.delete(fn)),
    onStatus: (fn) => (statusListeners.add(fn), () => statusListeners.delete(fn)),
    onAccount: (fn) => (accountListeners.add(fn), () => accountListeners.delete(fn)),
    onLink: (fn) => (linkListeners.add(fn), () => linkListeners.delete(fn)),
    emitChanged,
    listTimeoutMs: 500,
    addTimeoutMs: 500,
    offerTimeoutMs: 500
  })

  return {
    filePath,
    fileStore,
    nodeB,
    nodeOffline,
    nodeOtherAccount,
    nodeNoV1,
    peers,
    onlineMap,
    computers,
    listVersion,
    call,
    emitChanged,
    client,
    setAccount(next: string | undefined, emitLink = true) {
      account = next
      if (emitLink) for (const fn of linkListeners) fn(!!next, next)
    },
    setAccountKnown(next: boolean) {
      accountKnown = next
    },
    notifyPeers() {
      for (const fn of peerListeners) fn()
    },
    notifyStatus(node: NodeId) {
      for (const fn of statusListeners) fn(node)
    },
    notifyAccount() {
      for (const fn of accountListeners) fn()
    }
  }
}

describe('ComputerPersonalClient (asking side A)', () => {
  it('lists same-account computers offering v1, excludes other-account and non-v1, and does not block on offline', async () => {
    const t = makeRig()
    t.client.start()
    // First call starts probes without blocking on them.
    const initial = await t.client.listComputers()
    expect(initial.account).toBe(ACCOUNT_1)
    expect(initial.computers.some((c) => c.node === t.nodeOtherAccount)).toBe(false)
    await vi.waitFor(async () => {
      const next = await t.client.listComputers()
      expect(next.computers.every((c) => !c.probing)).toBe(true)
    })
    const listed = await t.client.listComputers()
    expect(listed.account).toBe(ACCOUNT_1)
    expect(listed.computers.map((c) => [c.node, c.offline])).toEqual([
      [t.nodeB, false],
      [t.nodeOffline, true]
    ])
    expect(t.listVersion).not.toHaveBeenCalledWith(t.nodeOffline, expect.anything())
    expect(t.listVersion).not.toHaveBeenCalledWith(t.nodeOtherAccount, expect.anything())

    // Offline computer returns immediately without calling the peer; online computer still answers.
    const [offRes, onRes] = await Promise.all([
      t.client.listBots(groupId, t.nodeOffline, spaceId),
      t.client.listBots(groupId, t.nodeB, spaceId)
    ])
    expect(offRes.state).toBe('offline')
    expect(onRes.state).toBe('ok')
    expect(onRes.bots?.map((b) => b.mousseBotId)).toEqual(['pip'])
    // Wire list request carries spaceId only (never A's local groupId), and B's template.groupId is stripped.
    expect(t.call).toHaveBeenCalledWith(t.nodeB, 'groups.computer.personal.list', { spaceId }, expect.anything())
    expect(onRes.template).not.toHaveProperty('groupId')
    expect(t.call).toHaveBeenCalledTimes(1)
    t.client.close()
  })

  it('B7: fast computer probe completes and serves rows while a slow computer probe is still pending', async () => {
    const t = makeRig()
    const slowProbe = Promise.withResolvers<number | undefined>()
    t.listVersion.mockImplementation((node) => {
      if (node === t.nodeB) return Promise.resolve(1)
      return slowProbe.promise
    })
    t.client.start()
    const first = await t.client.listComputers()
    expect(first.computers.find((c) => c.node === t.nodeB)?.probing).toBe(true)
    expect(first.computers.find((c) => c.node === t.nodeNoV1)?.probing).toBe(true)
    // B finishes while C (nodeNoV1) is still probing.
    await vi.waitFor(async () => {
      const afterFast = await t.client.listComputers()
      expect(afterFast.computers.find((c) => c.node === t.nodeB)).toMatchObject({ offline: false })
      expect(afterFast.computers.find((c) => c.node === t.nodeB)?.probing).toBeUndefined()
      expect(afterFast.computers.find((c) => c.node === t.nodeNoV1)?.probing).toBe(true)
    })
    const rows = await t.client.listBots(groupId, t.nodeB, spaceId)
    expect(rows.state).toBe('ok')
    expect(rows.bots?.map((b) => b.mousseBotId)).toEqual(['pip'])
    slowProbe.resolve(undefined)
    await vi.waitFor(async () => {
      const settled = await t.client.listComputers()
      expect(settled.computers.some((c) => c.node === t.nodeNoV1)).toBe(false)
    })
    t.client.close()
  })

  it('B2: keeps list refusal separate from capability cache and re-probes on reconnect', async () => {
    const t = makeRig()
    t.client.start()
    await t.client.listComputers()
    await vi.waitFor(async () => {
      expect((await t.client.listComputers()).computers.find((c) => c.node === t.nodeB)?.probing).toBeUndefined()
    })
    // Transient refusal in group 1 must not hide B across Groups.
    t.call.mockResolvedValueOnce({ ok: false, error: { code: 'not_available', message: 'busy' } })
    expect((await t.client.listBots(groupId, t.nodeB, spaceId)).state).toBe('not_available')
    expect((await t.client.listComputers()).computers.some((c) => c.node === t.nodeB)).toBe(true)
    const otherGroup = 'f'.repeat(32)
    t.call.mockResolvedValueOnce(listReply('scout', 'Scout'))
    const second = await t.client.listBots(otherGroup, t.nodeB, otherSpaceId)
    expect(second.state).toBe('ok')
    expect(second.bots?.map((b) => b.mousseBotId)).toEqual(['scout'])

    // Offline -> online transition invalidates cached capability probe so B is probed again.
    t.listVersion.mockClear()
    t.onlineMap.set(t.nodeB, false)
    t.notifyStatus(t.nodeB)
    t.onlineMap.set(t.nodeB, true)
    t.notifyStatus(t.nodeB)
    const afterReconnect = await t.client.listComputers()
    expect(afterReconnect.computers.find((c) => c.node === t.nodeB)?.probing).toBe(true)
    expect(t.listVersion).toHaveBeenCalledWith(t.nodeB, expect.anything())
    t.client.close()
  })

  it('B3: refuses a new add without sending or overwriting when the pending file cannot be read', async () => {
    const call = vi.fn(async (): Promise<RoutedReply> => ({ ok: true, result: { state: 'added', botId } }))
    const save = vi.fn()
    const nodeB = newId('node') as NodeId
    const client = new ComputerPersonalClient({
      profileId: 'prof-1',
      account: () => ACCOUNT_1,
      accountKnown: () => true,
      computerPeer: (node) => (node === nodeB ? { device: 'comp-b', pairing: 'pair-b1' } : undefined),
      computers: () => [{ node: nodeB, name: 'AGIbook' }],
      online: () => true,
      listVersion: async () => 1,
      call,
      store: {
        load: () => {
          throw new Error('corrupt file')
        },
        save
      },
      onPeers: () => () => undefined,
      onStatus: () => () => undefined,
      onAccount: () => () => undefined,
      onLink: () => () => undefined,
      emitChanged: () => undefined
    })

    await expect(client.addBot(nodeB, baseRequest('op-unreadable'), spaceId)).rejects.toMatchObject({ code: 'storage_unavailable' })
    expect(call).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
    client.close()
  })

  it('B1 & B4: retries every saved add for one computer after restart and reconnect, and records terminal outcomes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-comp-multi-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'pending-computer-adds.json')
    const req1: GroupComputerAddRequest = { ...baseRequest('op-pip'), mousseBotId: 'pip' }
    const req2: GroupComputerAddRequest = { ...baseRequest('op-scout'), mousseBotId: 'scout' }

    const first = makeRig({ filePath })
    first.onlineMap.set(first.nodeB, false)
    first.client.start()
    expect((await first.client.addBot(first.nodeB, req1, spaceId)).state).toBe('offline')
    expect((await first.client.addBot(first.nodeB, req2, spaceId)).state).toBe('offline')
    expect(first.fileStore.load()).toHaveLength(2)
    // Reconnect on the same run: BOTH saved adds retry once.
    first.call.mockImplementation(async (_node, _method, params) => {
      const opId = (params as { opId: string }).opId
      if (opId === 'op-pip') return { ok: true, result: { state: 'unknown' } }
      return { ok: true, result: { state: 'refused', reason: 'stale_revision' } }
    })
    first.onlineMap.set(first.nodeB, true)
    first.notifyStatus(first.nodeB)
    await vi.waitFor(() => expect(first.call).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(first.fileStore.load()).toHaveLength(1))
    expect(first.client.listPending(groupId).outcomes).toEqual([
      expect.objectContaining({ opId: 'op-scout', state: 'refused', reason: 'stale_revision' })
    ])
    // Add a second saved request while offline again, then restart.
    first.onlineMap.set(first.nodeB, false)
    first.notifyStatus(first.nodeB)
    const req3: GroupComputerAddRequest = { ...baseRequest('op-third'), mousseBotId: 'clerk' }
    expect((await first.client.addBot(first.nodeB, req3, spaceId)).state).toBe('offline')
    expect(first.fileStore.load()).toHaveLength(2)
    first.client.close()

    // Restart: BOTH saved adds (op-pip and op-third) retry once with spaceId and record terminal outcomes.
    const second = makeRig({ filePath })
    second.peers.set(first.nodeB, { device: 'comp-b', pairing: 'pair-b1' })
    second.onlineMap.set(first.nodeB, true)
    second.computers.push({ node: first.nodeB, name: 'AGIbook' })
    second.call.mockResolvedValue({ ok: true, result: { state: 'added', botId } })
    second.client.start()
    await vi.waitFor(() => expect(second.call).toHaveBeenCalledTimes(2))
    for (const c of second.call.mock.calls) {
      expect(c[2]).toMatchObject({ spaceId })
      expect(c[2]).not.toHaveProperty('groupId')
    }
    expect(second.call.mock.calls.map((c) => (c[2] as { opId: string }).opId).sort()).toEqual(['op-pip', 'op-third'])
    await vi.waitFor(() => expect(second.fileStore.load()).toEqual([]))
    expect(second.client.listPending(groupId).outcomes.map((o) => o.opId).sort()).toEqual(['op-pip', 'op-third'])
    second.client.close()
  })

  it('B8: maps not_in_group joining detail accurately on list and add', async () => {
    const t = makeRig()
    t.client.start()
    t.call.mockResolvedValueOnce({ ok: false, error: { code: 'not_in_group', message: 'joining', details: { joining: true } } })
    expect(await t.client.listBots(groupId, t.nodeB, spaceId)).toMatchObject({ state: 'not_in_group', joining: true })
    t.call.mockResolvedValueOnce({ ok: false, error: { code: 'not_in_group', message: 'not in group', details: { joining: false } } })
    expect(await t.client.listBots(groupId, t.nodeB, spaceId)).toMatchObject({ state: 'not_in_group', joining: false })
    t.call.mockResolvedValueOnce({ ok: false, error: { code: 'not_in_group', message: 'not in group', details: { joining: false } } })
    expect(await t.client.addBot(t.nodeB, baseRequest('op-not-in'), spaceId)).toMatchObject({ state: 'not_in_group', joining: false })
    t.client.close()
  })

  it('saves before sending and sends nothing if saving fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-comp-fail-'))
    tempDirs.push(dir)
    const call = vi.fn(async (): Promise<RoutedReply> => ({ ok: true, result: { state: 'added', botId } }))
    const nodeB = newId('node') as NodeId
    const client = new ComputerPersonalClient({
      profileId: 'prof-1',
      account: () => ACCOUNT_1,
      accountKnown: () => true,
      computerPeer: (node) => (node === nodeB ? { device: 'comp-b', pairing: 'pair-b1' } : undefined),
      computers: () => [{ node: nodeB, name: 'AGIbook' }],
      online: () => true,
      listVersion: async () => 1,
      call,
      store: {
        load: () => [],
        save: () => {
          throw new Error('disk full')
        }
      },
      onPeers: () => () => undefined,
      onStatus: () => () => undefined,
      onAccount: () => () => undefined,
      onLink: () => () => undefined,
      emitChanged: () => undefined
    })

    await expect(client.addBot(nodeB, baseRequest('op-fail'), spaceId)).rejects.toThrow('disk full')
    expect(call).not.toHaveBeenCalled()
    client.close()
  })

  it('resends saved request on restart with the same opId and no duplicate, then clears it on terminal answer', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-comp-restart-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'pending-computer-adds.json')

    // First run: save succeeds, remote returns unknown so the request stays on disk.
    const first = makeRig({ filePath })
    first.call.mockResolvedValueOnce({ ok: true, result: { state: 'unknown' } })
    first.client.start()
    const firstRes = await first.client.addBot(first.nodeB, baseRequest('op-restart'), spaceId)
    expect(firstRes.state).toBe('unknown')
    expect(first.fileStore.load()).toHaveLength(1)
    expect(first.fileStore.load()[0]!.request.opId).toBe('op-restart')
    expect(first.fileStore.load()[0]!.spaceId).toBe(spaceId)
    first.client.close()

    // Second run (restart): reloads from disk and resends the exact same request once on start with spaceId (no groupId).
    const second = makeRig({ filePath })
    second.peers.set(first.nodeB, { device: 'comp-b', pairing: 'pair-b1' })
    second.onlineMap.set(first.nodeB, true)
    second.computers.push({ node: first.nodeB, name: 'AGIbook' })
    second.call.mockResolvedValueOnce({ ok: true, result: { state: 'added', botId } })
    second.client.start()
    await vi.waitFor(() => expect(second.call).toHaveBeenCalledTimes(1))
    expect(second.call).toHaveBeenCalledWith(
      first.nodeB,
      'groups.computer.personal.add',
      expect.objectContaining({ opId: 'op-restart', spaceId, snapshotId, mousseBotId: 'pip' }),
      expect.anything()
    )
    expect(second.call.mock.calls[0]![2]).not.toHaveProperty('groupId')
    await vi.waitFor(() => expect(second.fileStore.load()).toEqual([]))
    // Explicit status change while still online must not send a duplicate.
    second.notifyStatus(first.nodeB)
    expect(second.call).toHaveBeenCalledTimes(1)
    second.client.close()
  })

  it('clears saved request on terminal refused answer and keeps it across offline then reconnect', async () => {
    const t = makeRig()
    t.onlineMap.set(t.nodeB, false)
    t.client.start()
    const offlineRes = await t.client.addBot(t.nodeB, baseRequest('op-reconnect'), spaceId)
    expect(offlineRes.state).toBe('offline')
    expect(t.fileStore.load()).toHaveLength(1)
    expect(t.call).not.toHaveBeenCalled()

    // B comes back online -> resent once, refused -> cleared from disk.
    t.call.mockResolvedValueOnce({ ok: true, result: { state: 'refused', reason: 'stale_revision' } })
    t.onlineMap.set(t.nodeB, true)
    t.notifyStatus(t.nodeB)
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(t.fileStore.load()).toEqual([]))
    expect(t.client.listPending(groupId).pending).toEqual([])
    t.client.close()
  })

  it('clears saved requests and cached rows on sign-out and on unlink', async () => {
    const t = makeRig()
    t.client.start()
    // Populate cached list row and a saved unknown add.
    await t.client.listBots(groupId, t.nodeB, spaceId)
    t.call.mockResolvedValueOnce({ ok: true, result: { state: 'unknown' } })
    await t.client.addBot(t.nodeB, baseRequest('op-unlink'), spaceId)
    expect(t.fileStore.load()).toHaveLength(1)

    // Unlink B -> clears saved request for B and drops cached rows.
    t.peers.delete(t.nodeB)
    t.notifyAccount()
    expect(t.fileStore.load()).toEqual([])
    expect(t.client.listPending(groupId).pending).toEqual([])
    expect((await t.client.listBots(groupId, t.nodeB, spaceId)).state).toBe('not_available')

    // Re-add B, save another pending request, then sign out -> clears everything.
    t.peers.set(t.nodeB, { device: 'comp-b', pairing: 'pair-b2' })
    t.call.mockResolvedValueOnce({ ok: true, result: { state: 'unknown' } })
    await t.client.addBot(t.nodeB, baseRequest('op-signout'), spaceId)
    expect(t.fileStore.load()).toHaveLength(1)
    t.setAccount(undefined, true)
    expect(t.fileStore.load()).toEqual([])
    expect(t.client.listPending(groupId).pending).toEqual([])
    await expect(t.client.listComputers()).resolves.toEqual({ account: null, computers: [] })
    t.client.close()
  })

  it('drops a stale list answer arriving after an account switch', async () => {
    const t = makeRig()
    t.client.start()
    const deferred = Promise.withResolvers<RoutedReply>()
    t.call.mockImplementationOnce(() => deferred.promise)
    const pendingList = t.client.listBots(groupId, t.nodeB, spaceId)
    await vi.waitFor(() => expect(t.call).toHaveBeenCalledTimes(1))

    // Account switches before the old reply returns.
    t.setAccount(ACCOUNT_2, true)
    deferred.resolve(listReply('old-bot', 'Old Bot'))
    const result = await pendingList
    expect(result.state).toBe('not_available')
    expect(result.bots).toBeUndefined()
    t.client.close()
  })

  it('purges mismatched-account records on startup once account is known', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-comp-stale-disk-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'pending-computer-adds.json')
    const store = filePendingComputerAddStore(filePath)
    const old: PendingComputerAddRecord = {
      v: 1,
      profileId: 'prof-1',
      account: ACCOUNT_2,
      node: newId('node'),
      device: 'comp-x',
      pairing: 'pair-x',
      spaceId,
      request: baseRequest('op-other-acct'),
      createdAt: 1,
      state: 'unknown'
    }
    store.save([old])

    const t = makeRig({ filePath, initialAccount: ACCOUNT_1 })
    t.client.start()
    expect(t.fileStore.load()).toEqual([])
    t.client.close()
  })

  it('refuses bridge callers and routed agents on registered local-window handlers', async () => {
    const t = makeRig()
    const domains = new DomainHandlerRegistry()
    registerGroupComputerMethods(domains, async () => t.client)
    const baseConn = {
      id: 'c1',
      binding: { profileId: 'prof-1', epoch: 1 },
      capabilities: new Set([CHAT_CAPABILITY]),
      clientType: 'gui' as const
    }

    const bridgeCtx: HandlerContext = {
      connection: { ...baseConn, clientType: 'bridge', bridgeCaller: { node: t.nodeB, user: 'owner' } }
    } as HandlerContext
    await expect(domains.dispatch(bridgeCtx, 'groups.computers.list', {})).rejects.toMatchObject({ code: 'access_denied' })

    const agentCtx: HandlerContext = {
      connection: baseConn,
      routedAgent: true
    } as HandlerContext
    await expect(domains.dispatch(agentCtx, 'groups.computers.bots.list', { groupId, spaceId, node: t.nodeB })).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(agentCtx, 'groups.computers.bots.add', { node: t.nodeB, spaceId, request: baseRequest() })).rejects.toMatchObject({ code: 'access_denied' })
    await expect(domains.dispatch(agentCtx, 'groups.computers.pending.list', { groupId })).rejects.toMatchObject({ code: 'access_denied' })

    const localCtx: HandlerContext = { connection: baseConn } as HandlerContext
    await expect(domains.dispatch(localCtx, 'groups.computers.list', {})).resolves.toMatchObject({ account: ACCOUNT_1 })
    t.client.close()
  })

  it('ignores a late negative answer from a pre-disconnect probe after reconnect probe succeeds', async () => {
    const t = makeRig()
    const oldProbe = Promise.withResolvers<number | undefined>()
    const newProbe = Promise.withResolvers<number | undefined>()
    let bProbes = 0
    t.listVersion.mockImplementation((node) => {
      if (node !== t.nodeB) return Promise.resolve(undefined)
      bProbes++
      return bProbes === 1 ? oldProbe.promise : newProbe.promise
    })
    t.client.start()
    await t.client.listComputers()
    expect(bProbes).toBe(1)

    // Disconnect and reconnect while the first probe is still in flight.
    t.onlineMap.set(t.nodeB, false)
    t.notifyStatus(t.nodeB)
    t.onlineMap.set(t.nodeB, true)
    t.notifyStatus(t.nodeB)
    await t.client.listComputers()
    expect(bProbes).toBe(2)

    // New probe succeeds first, then old probe fails late: B must stay offered.
    newProbe.resolve(1)
    await vi.waitFor(async () => {
      const listed = await t.client.listComputers()
      const b = listed.computers.find((c) => c.node === t.nodeB)
      expect(b).toMatchObject({ offline: false })
      expect(b?.probing).toBeUndefined()
    })
    t.emitChanged.mockClear()
    oldProbe.resolve(undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))
    const finalListed = await t.client.listComputers()
    expect(finalListed.computers.find((c) => c.node === t.nodeB)).toMatchObject({ offline: false })
    expect(finalListed.computers.find((c) => c.node === t.nodeB)?.probing).toBeUndefined()
    expect(t.emitChanged).not.toHaveBeenCalled()
    t.client.close()
  })

  it('probes again after a pairing is replaced mid-probe, and the old probe never blocks or overwrites it', async () => {
    const t = makeRig()
    const oldProbe = Promise.withResolvers<number | undefined>()
    const newProbe = Promise.withResolvers<number | undefined>()
    let bProbes = 0
    t.listVersion.mockImplementation((node) => {
      if (node !== t.nodeB) return Promise.resolve(undefined)
      bProbes++
      return bProbes === 1 ? oldProbe.promise : newProbe.promise
    })
    t.client.start()
    await t.client.listComputers()
    expect(bProbes).toBe(1)

    // B stays online, with no pending add or cached offer, and its pairing is replaced.
    t.peers.set(t.nodeB, { device: 'comp-b', pairing: 'pair-b2' })
    t.notifyPeers()
    await t.client.listComputers()
    expect(bProbes).toBe(2)

    // The old probe ends first, while the new one is still on its way: nothing it says counts, and no third probe starts.
    oldProbe.resolve(undefined)
    await new Promise((resolve) => setTimeout(resolve, 0))
    await t.client.listComputers()
    expect(bProbes).toBe(2)
    newProbe.resolve(1)
    await vi.waitFor(async () => {
      const b = (await t.client.listComputers()).computers.find((c) => c.node === t.nodeB)
      expect(b).toMatchObject({ offline: false })
      expect(b?.probing).toBeUndefined()
    })
    expect(bProbes).toBe(2)
    t.client.close()
  })

  it('clears a recovered recent outcome when the computer is unlinked with no pending add or cache left', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mousse-comp-outcome-unlink-'))
    tempDirs.push(dir)
    const filePath = join(dir, 'pending-computer-adds.json')
    const nodeB = newId('node') as NodeId
    filePendingComputerAddStore(filePath).save([{
      v: 1,
      profileId: 'prof-1',
      account: ACCOUNT_1,
      node: nodeB,
      device: 'comp-b',
      pairing: 'pair-b1',
      spaceId,
      request: baseRequest('op-recover-unlink'),
      createdAt: 1,
      state: 'unknown'
    }])

    const t = makeRig({ filePath })
    t.peers.set(nodeB, { device: 'comp-b', pairing: 'pair-b1' })
    t.onlineMap.set(nodeB, true)
    t.computers.push({ node: nodeB, name: 'AGIbook' })
    t.call.mockResolvedValueOnce({ ok: true, result: { state: 'added', botId } })
    t.client.start()
    await vi.waitFor(() => {
      expect(t.fileStore.load()).toEqual([])
      expect(t.client.listPending(groupId).outcomes.map((o) => o.opId)).toEqual(['op-recover-unlink'])
    })

    // Only the recent outcome remains (no list/offer cache, no pending add). Unlinking B must drop it.
    t.emitChanged.mockClear()
    t.peers.delete(nodeB)
    t.notifyAccount()
    expect(t.client.listPending(groupId).outcomes).toEqual([])
    expect(t.emitChanged).toHaveBeenCalled()
    t.client.close()
  })

  it.each(['sign-out', 'account-switch', 'unlink'] as const)(
    'clears outcomes-only state and emits change on %s',
    async (event) => {
      const dir = mkdtempSync(join(tmpdir(), `mousse-comp-outcome-${event}-`))
      tempDirs.push(dir)
      const filePath = join(dir, 'pending-computer-adds.json')
      const nodeB = newId('node') as NodeId
      filePendingComputerAddStore(filePath).save([{
        v: 1,
        profileId: 'prof-1',
        account: ACCOUNT_1,
        node: nodeB,
        device: 'comp-b',
        pairing: 'pair-b1',
        spaceId,
        request: baseRequest(`op-${event}`),
        createdAt: 1,
        state: 'unknown'
      }])

      const t = makeRig({ filePath })
      t.peers.set(nodeB, { device: 'comp-b', pairing: 'pair-b1' })
      t.onlineMap.set(nodeB, true)
      t.computers.push({ node: nodeB, name: 'AGIbook' })
      t.call.mockResolvedValueOnce({ ok: true, result: { state: 'added', botId } })
      t.client.start()
      await vi.waitFor(() => {
        expect(t.fileStore.load()).toEqual([])
        expect(t.client.listPending(groupId).outcomes).toHaveLength(1)
      })

      t.emitChanged.mockClear()
      if (event === 'sign-out') {
        t.setAccount(undefined, true)
        expect(t.emitChanged).toHaveBeenCalled()
        t.setAccount(ACCOUNT_1, true)
      } else if (event === 'account-switch') {
        t.setAccount(ACCOUNT_2, true)
        expect(t.emitChanged).toHaveBeenCalled()
      } else {
        t.peers.delete(nodeB)
        t.notifyAccount()
        expect(t.emitChanged).toHaveBeenCalled()
      }
      expect(t.client.listPending(groupId).outcomes).toEqual([])
      t.client.close()
    }
  )
})
