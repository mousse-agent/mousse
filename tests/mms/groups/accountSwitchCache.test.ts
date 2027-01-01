import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { GroupMessageCache } from '../../../src/mms/groups/messageCache'
import { MessageVault } from '../../../src/mms/groups/messageVault'
import { osVault, readable } from './sealedFolder'
import { ManagedHosted } from '../../../src/mms/groups/hosted/ManagedHosted'
import { encodeCbor } from '../../../src/mms/groups/hosted/cbor'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { GROUP_CHAT_METHODS } from '../../../src/shared/groups'
import { wireMessage, wirePage } from '../../fixtures/groups/messages'

const hex = (n: number) => n.toString(16).padStart(32, '0')
const A = hex(0xa), CH = hex(0xc), ME = hex(0xe)

it('kept messages of the last account are never read again after a busy switch, also when the clear fails and Mousse restarts', async () => {
  const home = mkdtempSync(join(tmpdir(), 'switch-cache-'))
  mkdirSync(join(home, 'groups'))
  writeFileSync(join(home, 'groups', 'profile.json'), JSON.stringify({ version: 1, profileId: hex(9), plusIssuers: ['x'] }))
  const channel = { channelId: CH, name: 'general', isGeneral: true, unread: 0, unreadReplies: 0 }
  const summary = { groupId: A, name: 'A plans', revision: '1', myMemberId: ME, role: 'owner', membersCanAddChannels: true, membersCanInvite: true, channels: [channel] }
  const page = wirePage({ groupId: A, channelId: CH }, [wireMessage({ sequence: '1', memberId: ME, text: 'secret of A' })])
  let disk = [summary], clearFails = false, held: (() => void) | undefined, hold = false
  const spawn = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stdin: undefined as never as Writable, kill: vi.fn(() => queueMicrotask(() => child.emit('close'))) })
    child.stdin = new Writable({ write(bytes: Buffer, _e, done) {
      const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
      done()
      const out = (v: object) => queueMicrotask(() => child.stdout.emit('data', Buffer.from(jsonFrame({ re: id, ...v }))))
      if (op === 'hello') return out({ result: { version: input.version, capabilities: [...GROUP_CHAT_METHODS, 'groups.history', 'groups.create', 'groups.create.status', 'groups.pass.supply', 'groups.hosted.clear', 'groups.hosted.sync'] } })
      if (op === 'groups.list') return out({ result: { groups: disk } })
      if (op === 'groups.info') return out({ result: { ...summary, retentionDays: 0, bots: [], members: [{ memberId: ME, name: 'Mina', role: 'owner' }] } })
      if (op === 'groups.open') return hold ? void (held = () => out({ result: page })) : out({ result: page })
      if (op === 'groups.hosted.clear') { if (clearFails) return out({ error: 'storage_unavailable' }); disk = []; return out({ result: { cleared: 1 } }) }
      out({ result: { active: 0, pruned: 0 } })
    } })
    return child as never
  }
  let gen = 1
  const codec = osVault()
  const start = () => {
    const groups = new GroupService('p', home, () => undefined, spawn, () => true, () => true)
    const cache = new GroupMessageCache(new MessageVault(join(home, 'groups', 'message-cache'), () => codec))
    groups.setMessageCache(cache)
    const managed = new ManagedHosted(join(home, 'groups', 'managed.json'), { available: async () => true, linked: () => true, account: () => 'x', linkGeneration: () => gen, post: async () => ({ status: 200, body: encodeCbor(new Map([[1, []]])) }) }, groups, home)
    // As MmsProfileServices does on a link change.
    const account = (name: string) => { cache.setAccount(name); return managed.onLinkChanged(++gen, true, name) }
    return { groups, managed, account, cached: () => groups.cached({ groupId: A, channelId: CH }).page, stop: async () => { managed.dispose(); await groups.close() } }
  }
  const open = (run: ReturnType<typeof start>) => run.groups.call('groups.open', { groupId: A, channelId: CH })
  try {
    let run = start()
    await run.account('a@x')
    await run.groups.call('groups.list', {})
    await open(run)
    expect(run.cached()?.messages[0]?.text).toBe('secret of A')
    hold = true
    const late = Array.from({ length: 8 }, () => open(run).then(() => 'answered', () => 'refused'))
    await vi.waitFor(() => expect(held).toBeTypeOf('function'))
    clearFails = true
    const change = run.account('b@x')
    expect(run.cached()).toBeNull()
    held!()
    expect(new Set(await Promise.all(late))).toEqual(new Set(['refused']))
    await change
    await expect(run.groups.call('groups.list', {})).rejects.toMatchObject({ code: 'unavailable' })
    expect(run.cached()).toBeNull()
    await run.stop()
    hold = false
    run = start()
    await run.account('b@x')
    await expect(run.groups.call('groups.list', {})).rejects.toMatchObject({ code: 'unavailable' })
    clearFails = false
    expect((await run.groups.call('groups.list', {})).groups).toEqual([])
    expect(run.cached()).toBeNull()
    expect(readable(join(home, 'groups', 'message-cache'), codec)).toEqual([])
    expect(readdirSync(join(home, 'groups', 'message-cache'))).toEqual([])
    await run.stop()
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
})
