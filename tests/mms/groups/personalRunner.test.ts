import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join as pathJoin } from 'node:path'
import { expect, it } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { GroupResponders, type GroupRespondersDeps } from '../../../src/mms/groups/bots/GroupResponders'
import { ResponderStore } from '../../../src/mms/groups/bots/responderStore'
import { admissionOps, livePersonal, phoneOps, type PersonalBinding } from '../../../src/mms/groups/runtime/livePersonal'
import { personalAnswer, validRunner } from '../../../src/mms/groups/runtime/personalAnswer'
import { approvalDraftGrant } from '../../../src/mms/groups/runtime/approvalDraftGrant'
import { PhoneReviews } from '../../../src/mms/groups/runtime/phoneReviews'
import { osVault } from './sealedFolder'

const groupId = 'a'.repeat(32), memberId = 'b'.repeat(32), botId = 'c'.repeat(32)
const channelId = 'd'.repeat(32), role = 'e'.repeat(32), asker = 'f'.repeat(32)
const join = { role, stay: asker, joinId: '1'.repeat(64) }
const skill = { id: 'plan', text: 'Sealed Group skill' }
const grant = { ability: 'answer', abilityVersion: 1, scope: [], to: [{ role }], agreed: [join], groupOwner: memberId, alone: false }
const runner = {
  channelId, mousseBotId: 'local', opId: 'add-1',
  admission: { name: 'Pip', owner: memberId, about: 'Edited', skills: [skill], grants: [grant] }
}

it('accepts the sealed answer alongside private and scoped choices, without granting them to the answer', () => {
  const id = '7'.repeat(64)
  const grants = [grant, { ...grant, ability: 'private_answers' },
    { ...grant, ability: 'free_busy', scope: [id], tools: [{ id, digest: '8'.repeat(64) }], off: [id] },
    { ...grant, ability: 'create_event', to: [], agreed: [], tools: [] }]
  expect(validRunner({ ...runner, admission: { ...runner.admission, grants } })).toBe(true)
  expect(validRunner({ ...runner, admission: { ...runner.admission,
    grants: [{ ...grants[2], off: ['9'.repeat(64)] }] } })).toBe(false)
})

it('accepts runner names past the old 64-scalar cap and still refuses malformed names', () => {
  for (const name of ['a'.repeat(65), '😀'.repeat(65)]) {
    expect(validRunner({ ...runner, admission: { ...runner.admission, name } })).toBe(true)
  }
  for (const name of [' '.repeat(65), 'a'.repeat(65) + '\n', 'a'.repeat(65) + '\u0000', 'a'.repeat(65) + '\ud800']) {
    expect(validRunner({ ...runner, admission: { ...runner.admission, name } })).toBe(false)
  }
})

it.each([
  ['profile', { ...runner, profile: {} }],
  ['invalid channel', { ...runner, channelId: 'elsewhere' }],
  ['missing operation', { ...runner, opId: '' }],
  ['private instructions', { ...runner, admission: { ...runner.admission, instructions: 'private' } }],
  ['extra skill data', { ...runner, admission: { ...runner.admission, skills: [{ ...skill, path: 'other' }] } }],
  ['duplicate skill', { ...runner, admission: { ...runner.admission, skills: [skill, skill] } }],
  ['invalid toggle', { ...runner, admission: { ...runner.admission, skills: [{ ...skill, on: 0 }] } }],
  ['ambiguous grant', { ...runner, admission: { ...runner.admission, grants: [grant, grant] } }]
])('refuses runner data with %s', (_, value) => {
  expect(validRunner(value)).toBe(false)
})

it.each([
  { abilityVersion: 2 }, { alone: true }, { tools: [] }, { off: [] }, { to: [{ role, person: asker }] },
  { to: [{ person: asker }] }, { agreed: [{ ...join, role: memberId }] }, { agreed: [{ ...join, joinId: 'old' }] },
  { agreed: [join, { ...join, joinId: '9'.repeat(64) }] }
])('refuses malformed answer consent %j', patch => {
  const admission = { ...runner.admission, grants: [{ ...grant, ...patch }] }
  expect(validRunner({ ...runner, admission })).toBe(false)
})

async function fixture(own = false, privateNotes = false) {
  const signal = new AbortController().signal
  const identity = { profileId: '2'.repeat(32), ownerId: '3'.repeat(64), epoch: '4'.repeat(64),
    groupId, actor: { memberId, stay: memberId } }
  const node = newId('node') as NodeId
  const device = { device: 'phone', computer: 'desktop', pairing: 'pair', period: '5'.repeat(32) }
  const resumed: PersonalBinding[] = []
  const state = { expired: false, joinId: join.joinId, version: 2, reads: 0, change: () => {}, retiredOn: false }
  const live = await livePersonal({
    profileId: 'p', groupId, lifetime: signal, current: () => true,
    methods: [...admissionOps, ...phoneOps, 'groups.rights.read'],
    async send(op, input) {
      switch (op) {
        case 'groups.owner.session': return structuredClone(identity)
        case 'groups.personal.phone.status': return state.expired ? { state: 'absent' } : { state: 'added', botId }
        case 'groups.personal.phone.expire': return { state: 'added', botId }
        case 'groups.personal.list': return {
          groupId, owner: memberId, groupOwner: memberId, current: true, snapshotId: '6'.repeat(64),
          members: [memberId, asker].map(stay => ({ memberId: stay, stay })),
          rolesVersion: 7, roles: [{ id: role, joins: [{ ...join, joinId: state.joinId }] }], joined: ['local']
        }
        case 'groups.rights.read': {
          if (input.includeRunner === true) {
            state.reads++
            state.change()
          }
          const edited = state.version > 2
          const sealed = own ? { ...runner, admission: { ...runner.admission,
            skills: [skill, { id: 'retired', text: 'Never include this', on: false }],
            grants: [{ ...grant, agreed: [], to: edited ? [{ person: asker, stay: asker }] : [] }]
          } } : privateNotes ? { ...runner, admission: { ...runner.admission,
            grants: [grant, { ...grant, ability: 'private_answers' }] } } : runner
          const to = own ? (edited ? [{ kind: 'person', memberId: asker }] : []) : [{ kind: 'role', roleId: role }]
          return {
            groupId, botId, version: state.version, rolesVersion: 7, personal: true, set: true,
            canEdit: true, groupOwner: memberId, about: 'Edited', agreements: [],
            skills: [{ id: 'plan', on: true }, ...(own ? [{ id: 'retired', on: state.retiredOn }] : [])],
            abilities: [{ abilityId: 'answer', kind: 'answer', version: 1, to }],
            ...(privateNotes && { privateAnswers: to }),
            // Even an overbroad native reply must be narrowed at the public boundary.
            ...(!own || input.includeRunner === true ? { runner: structuredClone(sealed) } : {})
          }
        }
        default: throw Error(op)
      }
    }
  }, {
    admitted: async binding => { resumed.push(binding) },
    chat: { list: () => ({ bots: [{ id: 'local', name: 'Pip', look: { colour: 'teal', accessory: 'glasses' } }] }) },
    choices: async () => ({ skills: [{ ...skill, name: 'Plan' }], calendars: [],
      enabled: privateNotes ? ['answer', 'private_answers'] : ['answer'] })
  })
  const status = () => live.phone(new PhoneReviews(), {
    caller: { node, user: 'owner', starter: node, fullControl: true }, agent: false, phone: 'Phone',
    lifetime: signal, evidence: () => device
  }, 'groups.phone.personal.status', { groupId, memberId, opId: runner.opId },
  async () => ({ groupId, version: 7, roles: [], canEdit: false }))
  return { live, status, resumed, state, device, identity, signal }
}

it('binds a private draft to a stable runner, explicit asker and current owner session', async () => {
  const { live, signal, state, identity } = await fixture(false, true)
  const context = { groupId, botId, localBotId: 'local', requestId: 'request', askerId: asker,
    question: 'Where?', sourceVersion: 'first' }
  const read = () => approvalDraftGrant(live, context, signal)
  const first = await read()
  expect(first).toMatchObject({ profileId: 'p', ownerId: identity.ownerId, ability: 'private_answers' })
  expect(JSON.stringify(first)).not.toContain(skill.text)
  expect(await approvalDraftGrant(live, { ...context, localBotId: 'other' }, signal)).toBeUndefined()
  expect(await approvalDraftGrant(live, { ...context, askerId: memberId }, signal)).toBeUndefined()
  state.reads = 0
  state.change = () => { if (state.reads === 2) state.version++ }
  expect(await read()).toBeUndefined()
  const newer = await read()
  expect(newer).toBeDefined()
  expect(newer?.sourceVersion).not.toBe(first?.sourceVersion)
  state.joinId = '8'.repeat(64)
  expect(await read()).toBeUndefined()
  state.joinId = join.joinId
  expect(await read()).toEqual(newer)
  identity.epoch = '9'.repeat(64)
  await expect(read()).rejects.toMatchObject({ code: 'cannot_check' })
})

it.each([false, true])('recovers a committed phone add without sharing the owner projection (expiry race %s)', async expired => {
  const { status, resumed, state, live, signal } = await fixture()
  state.expired = expired
  expect(await status()).toEqual({ state: 'added', botId })
  expect(resumed).toHaveLength(1)
  const publicRead = await live.port.read({ groupId, botId }, signal)
  expect(publicRead.rights).not.toHaveProperty('runner')
  expect(JSON.stringify(publicRead)).not.toContain(skill.text)
  const answer = () => personalAnswer(resumed[0], asker, live, signal)
  expect((await answer())?.instructions).toBe('Edited\nSealed Group skill')
  state.joinId = '9'.repeat(64)
  expect(await answer()).toBeUndefined()
  state.joinId = join.joinId
  state.reads = 0
  state.change = () => { if (state.reads === 2) state.version++ }
  expect(await answer()).toBeUndefined()
})

it.each(['pairing', 'login'])('does not restore the bot after a delayed read from a previous %s', async kind => {
  const { status, resumed, state, device, identity } = await fixture()
  state.change = () => {
    if (kind === 'pairing') device.pairing = 'other'
    else identity.epoch = '9'.repeat(64)
  }
  const outcome = await status().catch(() => undefined)
  expect(outcome).not.toEqual({ state: 'added', botId })
  expect(resumed).toEqual([])
})

it('keeps an empty holder list owner-only and rejects mismatched skill switches', async () => {
  const { status, resumed, live, signal, state } = await fixture(true)
  await status()
  const answer = (id: string) => personalAnswer(resumed[0], id, live, signal)
  expect(await answer(asker)).toBeUndefined()
  expect((await answer(memberId))?.instructions).toBe('Edited\nSealed Group skill')
  state.retiredOn = true
  expect(await answer(memberId)).toBeUndefined()
})

it.each(['new login', 'first owner reply', 'edit after lost reply', 'unknown before model', 'denied before send'])(
  'binds the personal feed and pending reply to current consent: %s', async scenario => {
  const own = scenario !== 'new login'
  const lost = scenario === 'edit after lost reply'
  const unknown = scenario === 'unknown before model'
  const denied = scenario === 'denied before send'
  const { status, resumed, live, state } = await fixture(own)
  await status()
  const binding = resumed[0]
  expect(binding).toBeDefined()
  const root = mkdtempSync(pathJoin(tmpdir(), 'runner-login-'))
  const codec = osVault()
  const store = new ResponderStore(root, 'p', () => codec)
  const model = { instanceId: 'provider', model: 'small' }
  const sent: Record<string, unknown>[] = []
  const lookups: unknown[] = []
  const prompts: string[] = []
  let attempted!: () => void
  const attempt = new Promise<void>(resolve => { attempted = resolve })
  const asked: string[] = []
  const after: unknown[] = []
  let finish!: () => void
  const drained = new Promise<void>(resolve => { finish = resolve })
  const groups = {
    async call(method: string) {
      if (method === 'groups.list') return { groups: [] }
      if (method === 'groups.info') return { groupId, revision: '7', myMemberId: memberId,
        bots: [{ botId, ownerMemberId: memberId }], members: [{ memberId }, { memberId: asker }] }
      if (method === 'groups.channels.info') return { groupId, channelId, revision: '7',
        botIds: [botId], memberIds: [memberId, asker], adminsOnly: false }
      if (method === 'groups.history') return { groupId, channelId, head: '6', messages: [] }
      throw Error(method)
    },
    async watch() { return {} },
    unwatch() {},
    async managed(method: string, input: Record<string, unknown>) {
      if (method === 'groups.bots.reply') {
        sent.push(input)
        attempted()
        if (lost) throw { code: 'unavailable' }
        return { messageId: '9'.repeat(32), sequence: '7' }
      }
      if (method === 'groups.bots.reply.status') {
        lookups.push(input.opId)
        return { state: 'not_committed', messageId: '9'.repeat(32) }
      }
      if (method !== 'groups.bots.mentions') throw Error(method)
      after.push(input.after)
      const page = { groupId, botId, start: own ? '4' : '0', head: '6', place: '6', mentions: [] }
      if (input.after === undefined) return { ...page, head: '4', place: '4' }
      if (input.after === '6') {
        finish()
        return page
      }
      const decision = unknown && input.after === '5' ? {} : { allowed: !(denied && asked.length) }
      const written = { channelId, version: '0', created: 1, committed: 1 }
      return { ...page, mentions: [
        { ...written, cursor: '5', place: '5', sequence: '5', messageId: '5'.repeat(32), memberId: asker, text: 'unknown' },
        { ...written, cursor: '6', place: '6', sequence: '6', messageId: '6'.repeat(32), memberId: own ? memberId : asker, text: 'fresh', ...decision }
      ].filter(row => Number(row.cursor) > Number(input.after)) }
    }
  } as unknown as GroupRespondersDeps['groups']
  const responders = new GroupResponders({
    groups, root, profileId: 'p', owner: () => 'account', codec: () => codec,
    models: { list: () => [{ ...model, label: 'Model' }], reply: async (settings, text) => {
      asked.push(text)
      prompts.push(settings.instructions)
      return 'answer'
    } },
    route: () => model,
    rights: () => ({ mode: 'checked', still: () => true, call: async () => { throw Error('ordinary rights') } }),
    recoverPersonal: async (_, id, signal) => (await live.runner(id, signal))?.binding,
    personal: (current, id, signal) => personalAnswer(current, id, live, signal)
  })
  try {
    if (!own) store.save({ groupId, channelId, botId, memberId, account: 'account', profile: 'p', v: 1, ...model,
      name: 'Pip', instructions: '', allowed: [memberId], opId: 'original', expectedRevision: '0',
      enabled: true, enrolled: true, saves: [{ opId: 'original', request: '7'.repeat(64) }],
      personal: { ...binding, epoch: '0'.repeat(64) }, cursor: '1',
      pending: { cursor: '2', messageId: '2'.repeat(32), memberId: asker, asks: 1,
        proof: { grant: 'old', textDigest: '3'.repeat(64) }, reply: 'previous answer' } })
    responders.start()
    if (own) await responders.admitted(binding)
    if (lost) {
      await attempt
      responders.stop()
      state.version++
      responders.start()
    }
    await drained
    expect(after[0]).toBeUndefined()
    expect(asked).toEqual(unknown ? [] : ['fresh'])
    expect(prompts).toEqual(unknown ? [] : ['Edited\nSealed Group skill'])
    expect(sent).toEqual(unknown || denied ? [] : [
      { groupId, botId, channelId, opId: expect.any(String), replyTo: '6'.repeat(32), version: '0', text: 'answer' }
    ])
    expect(lookups).toEqual(lost ? [sent[0].opId] : [])
  } finally {
    responders.stop()
    rmSync(root, { recursive: true, force: true })
  }
})
