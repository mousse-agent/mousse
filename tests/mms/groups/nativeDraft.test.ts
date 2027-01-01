import { EventEmitter } from 'node:events'
import { PassThrough, Writable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { GROUP_CHAT_METHODS, GROUP_DEVICE_ABILITIES } from '../../../src/shared/groups'
import { GroupService } from '../../../src/mms/groups/GroupService'
import { draftOps } from '../../../src/mms/groups/runtime/nativeDraft'
import { profileDrafts } from '../../../src/mms/groups/runtime/approvalDraftWorker'
import { jsonFrame } from '../../../src/mms/netEngine/helper/appChannel'
import { disposeFixtures, memoryFixture } from '../../bots/memory/memoryFixture'

const groupId = '1'.repeat(32), jobId = '2'.repeat(32), botId = '3'.repeat(32)
const memberId = '4'.repeat(32), askerId = '5'.repeat(32), channelId = '6'.repeat(32)
const event = { ev: 'groups.approvals.draft.needed', groupId, jobId }
const methods = ['groups.features', 'groups.rights.read', 'groups.personal.list', 'groups.personal.add',
  'groups.personal.status', 'groups.private.channels', 'groups.private.list', 'groups.private.start',
  'groups.private.open', 'groups.private.history', 'groups.private.send', 'groups.private.people',
  'groups.private.preview', 'groups.private.status', 'groups.approvals.list', 'groups.approvals.decide',
  'groups.approvals.revise', 'groups.approvals.end']
const LONG = 'Lunch is at noon. '.repeat(300).trim()
const services: GroupService[] = []
afterEach(async () => {
  await Promise.all(services.splice(0).map(service => service.close()))
  disposeFixtures()
})

type Mode = 'ok' | 'missing' | 'unavailable' | 'changed' | 'empty' | 'revoked' | 'owner' | 'expired' |
  'watch' | 'refusedWatch' | 'untold' | 'untoldNo' | 'untoldEnds' |
  'runner' | 'source' | 'rights' | 'key' | 'unsupported' | 'device' | 'legacy' | 'member' | 'resume'

async function setup(mode: Mode) {
  const context = {
    jobId, groupId, bot: { botId, mousseBotId: 'local', keyHash: 'e'.repeat(64),
      runnerDeviceId: mode === 'runner' ? 'bad' : '1'.repeat(32) },
    ownerId: mode === 'owner' ? askerId : memberId, requestId: jobId, messageId: jobId,
    rightsVersion: 'server:2:abc', sourceVersion: '2:def', issued: Date.now() - 1000,
    channelId, conversationId: '7'.repeat(32), askerId, askerName: 'Jo', question: 'When is lunch?',
    questionVersion: '8'.repeat(64), selection: {}, expires: Date.now() + (mode === 'expired' ? -1 : 60000),
    audience: { version: 1, everyone: false, laterReadEarlier: false,
      readers: [{ memberId, name: 'Sam', why: 'you' }, { memberId: askerId, name: 'Jo', why: 'started' }],
      bots: [{ botId, name: 'Pip' }] }
  }
  // The client says what the owner's devices take after its watch answered. Every draft here is over the old 4,000.
  const long = ['untold', 'untoldNo', 'untoldEnds'].includes(mode)
  const sayUncapped = (approvals: boolean) =>
    receive({ ev: 'groups.changed', groupId, reason: 'uncapped', uncapped: { approvals, botText: approvals }, watchId: '1' })
  const frames: { op: string; input: unknown }[] = []
  let unavailable = mode === 'unavailable' || mode === 'resume'
  const receive = (value: unknown) => child.stdout.emit('data', Buffer.from(jsonFrame(value)))
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new Writable({ write(bytes: Buffer, _, done) {
      const { id, op, input } = JSON.parse(bytes.subarray(5).toString())
      frames.push({ op, input })
      done()
      setImmediate(() => {
        const reply = (result: unknown) => receive({ re: id, result })
        switch (op) {
          case 'hello': {
            const hello = { version: 2, capabilities: [...GROUP_CHAT_METHODS, 'groups.owner.session',
              'groups.rights.answer', 'groups.bots.reply.checked', ...methods,
              ...(mode === 'unsupported' ? draftOps.slice(1) : draftOps)],
              ...(long ? { abilities: [...GROUP_DEVICE_ABILITIES] } : {}) }
            if (long || mode === 'watch' || mode === 'refusedWatch') {
              hello.capabilities.push('groups.watch')
              return reply(hello)
            }
            // Rust announces pending work after the v2 reply. Also exercise
            // a notice arriving while the first request is still in flight.
            if (mode === 'resume') reply(hello)
            receive(event)
            receive(event)
            if (mode !== 'resume') reply(hello)
            return
          }
          case 'groups.watch':
            receive(event)
            receive(event)
            setImmediate(() => {
              if (mode === 'refusedWatch') receive({ re: id, error: 'access_denied' })
              else reply({ groupId, channels: [{ channelId, place: 'p', head: '4' }], watchId: '1', revision: '5' })
            })
            return
          case 'groups.features': return reply({ private: true, methods: [
            ...(mode === 'missing' ? methods.slice(0, -1) : methods),
            ...(mode === 'member' ? [] : draftOps)
          ] })
          case 'groups.owner.session': return reply({ groupId, profileId: groupId, ownerId: 'a'.repeat(64),
            epoch: 'b'.repeat(64), actor: { memberId, stay: memberId } })
          case draftOps[0]:
            if (unavailable) return receive({ re: id, error: 'cannot_check' })
            if (mode === 'legacy') {
              const { runnerDeviceId: _, ...bot } = context.bot
              return reply({ ...context, bot: { ...bot, runnerDevice: '04' + '1'.repeat(128) } })
            }
            return reply(context)
          case 'groups.personal.list': return reply({ groupId, current: true, rolesVersion: 1, snapshotId: 'c'.repeat(64),
            owner: memberId, groupOwner: memberId, joined: ['local'], roles: [],
            members: [memberId, askerId].map(stay => ({ memberId: stay, stay })) })
          case 'groups.rights.read': return reply({ groupId, botId, version: 1, rolesVersion: 1,
            personal: true, set: true, canEdit: true, about: '', groupOwner: memberId, skills: [], agreements: [],
            abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, to: [{ kind: 'everyone' }] }],
            privateAnswers: [{ kind: 'everyone' }],
            runner: { channelId, mousseBotId: 'local', opId: 'add', admission: { owner: memberId, name: 'Pip',
              about: '', skills: [], grants: ['answer', 'private_answers'].map(ability => ({
                ability, abilityVersion: 1, groupOwner: memberId, scope: [], to: ['everyone'], agreed: [], alone: false
              })) } } })
          case draftOps[1]: case draftOps[2]: return reply({})
          default: return receive({ re: id, error: 'unavailable' })
        }
      })
    } }),
    kill() { return child.emit('close') }
  })
  const service = new GroupService('desktop', 'home', vi.fn(), () => child, undefined, undefined, true, long)
  services.push(service)
  const { store, clock } = memoryFixture()
  clock.now = Date.now()
  if (mode !== 'empty') store.save('local', { lane: 'owner_ui', kind: 'owner', text: 'Lunch at noon.' })
  const model = vi.fn(async () => {
    if (mode === 'changed') context.questionVersion = 'f'.repeat(64)
    if (mode === 'key') context.bot.keyHash = 'd'.repeat(64)
    if (mode === 'device') context.bot.runnerDeviceId = 'd'.repeat(32)
    if (mode === 'source') context.sourceVersion = '3:abc'
    if (mode === 'rights') context.rightsVersion = 'server:4:def'
    if (mode === 'revoked') receive({ ev: 'groups.changed', groupId, reason: 'permissions', what: 'rights' })
    return { text: long ? LONG : 'At noon.', files: [] as [] }
  })
  service.setPersonalProfile({
    chat: { list: () => ({ bots: [{ id: 'local', name: 'Pip', look: { colour: 'teal', accessory: 'glasses' } }] }) },
    choices: async () => ({ skills: [], calendars: [], enabled: ['answer', 'private_answers'] }),
    drafts: profileDrafts('desktop', store, () => ({ instanceId: 'p', model: 'chosen' }), model)
  })
  const visible = await service.capabilities()
  for (const op of draftOps) expect(visible).not.toContain(op)
  const jobs = (): number => Reflect.get(service, 'draftJobs').size
  const settled = () => vi.waitFor(() => expect(Reflect.get(service, 'draftJobs').size).toBe(0))
  if (long || mode === 'watch' || mode === 'refusedWatch') {
    const ready = service.watch({ groupId, channelIds: [channelId] }, 'window', vi.fn())
    if (mode === 'refusedWatch') await expect(ready).rejects.toMatchObject({ code: 'access_denied' })
    else await ready
  }
  if (!long) await settled()
  return {
    frames, model, sayUncapped, settled, jobs,
    end: () => receive({ ev: 'groups.changed', groupId, reason: 'ended', error: 'unavailable', watchId: '1' }),
    get writes() { return frames.filter(f => f.op === draftOps[1] || f.op === draftOps[2]) },
    async announceAgain() {
      unavailable = false
      receive(event)
      receive(event)
      await settled()
    }
  }
}

it('handles duplicate draft notices before the initial watch acknowledgement once', async () => {
  const { model, writes } = await setup('watch')
  expect(model).toHaveBeenCalledOnce()
  expect(writes).toEqual([{ op: draftOps[1], input: { jobId, text: 'At noon.', files: [] } }])
})

it('never reads draft context after the announcing watch is refused', async () => {
  const { frames, model, writes } = await setup('refusedWatch')
  expect(frames.some(f => f.op === 'groups.watch')).toBe(true)
  expect(frames.some(f => f.op === draftOps[0])).toBe(false)
  expect(model).not.toHaveBeenCalled()
  expect(writes).toEqual([])
})

it('leaves cannot_check pending until native reannounces the job, then drafts once', async () => {
  const job = await setup('resume')
  const reads = () => job.frames.filter(f => f.op === draftOps[0])
  expect(reads()).toHaveLength(1)
  expect(job.model).not.toHaveBeenCalled()
  expect(job.writes).toEqual([])
  await job.announceAgain()
  expect(job.model).toHaveBeenCalledOnce()
  expect(reads().length).toBeGreaterThanOrEqual(3)
  expect(job.writes).toEqual([{ op: draftOps[1], input: { jobId, text: 'At noon.', files: [] } }])
})

it('resumes once at hello without a window and supplies only the unapproved draft', async () => {
  const { frames, writes, model } = await setup('ok')
  expect(model).toHaveBeenCalledOnce()
  expect(writes).toEqual([{ op: draftOps[1], input: { jobId, text: 'At noon.', files: [] } }])
  expect(frames.some(f => f.op === 'groups.approvals.decide')).toBe(false)
})

it('closes an empty search without calling a model', async () => {
  const { model, writes } = await setup('empty')
  expect(model).not.toHaveBeenCalled()
  expect(writes).toEqual([{ op: draftOps[2], input: { jobId, reason: 'not_found' } }])
})

it.each(['missing', 'unsupported', 'unavailable', 'changed', 'revoked', 'owner', 'expired',
  'runner', 'source', 'rights', 'key', 'device', 'legacy', 'member'] as const)('withholds a draft when %s', async mode => {
  const { model, writes, frames } = await setup(mode)
  expect(frames.some(f => f.op === draftOps[0])).toBe(!['missing', 'unsupported', 'member'].includes(mode))
  expect(model).toHaveBeenCalledTimes(['changed', 'revoked', 'source', 'rights', 'key', 'device'].includes(mode) ? 1 : 0)
  expect(writes).toEqual([])
})

it('offers a draft over 4,000 characters whole after a restart: it waits until the client said what is taken', async () => {
  const job = await setup('untold')
  await new Promise(resolve => setTimeout(resolve, 50))
  expect(job.model).not.toHaveBeenCalled()
  expect(job.writes).toEqual([])
  job.sayUncapped(true)
  await job.settled()
  expect(job.writes).toEqual([{ op: draftOps[1], input: { jobId, text: LONG, files: [] } }])
})

it('closes a draft over 4,000 characters once the client said that a device takes no more', async () => {
  const job = await setup('untoldNo')
  expect(job.writes).toEqual([])
  job.sayUncapped(false)
  await job.settled()
  expect(job.writes).toEqual([{ op: draftOps[2], input: { jobId, reason: 'failed' } }])
})

it('leaves a waiting draft pending when its watch ends before the client said it', async () => {
  const job = await setup('untoldEnds')
  expect(job.jobs()).toBe(1)
  job.end()
  await job.settled()
  expect(job.model).not.toHaveBeenCalled()
  expect(job.writes).toEqual([])
})
