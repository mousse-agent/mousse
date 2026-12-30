import { expect, it, vi } from 'vitest'
import { newId, type NodeId } from '../../../src/shared/net'
import { responderAnswerState } from '../../../src/mms/groups/bots/responderModel'
import { GroupPersonalBots, personalBotStore, type PersonalOwnerStream } from '../../../src/mms/groups/abilities/personal'
import { computerPersonalRequest } from '../../../src/mms/groups/runtime/computerPersonal'
import { phoneAuthority } from '../../../src/mms/groups/runtime/phoneAuthority'
import { phoneChoices } from '../../../src/mms/groups/runtime/phoneList'
import type { NotAdmitted, OneShotBinding, OneShotPlan } from '../../../src/mms/harness/oneShot/admission'
import type { OneShotOp } from '../../../src/mms/harness/oneShot/route'
import type { TitleListing } from '../../../src/shared/settings'

const groupId = '1'.repeat(32)
const spaceId = '5'.repeat(32)
const memberId = '2'.repeat(32)
const chief = '3'.repeat(32)
const nativeSnapshotId = '4'.repeat(64)

function harnessStub() {
  const listing: TitleListing = {
    entries: [
      {
        instanceId: 'cloud',
        driver: 'openai',
        label: 'Cloud',
        models: [
          { id: 'held-model', label: 'Held', state: 'held' },
          { id: 'best-effort', label: 'Best Effort', state: 'best_effort' }
        ]
      },
      {
        instanceId: 'local',
        driver: 'ollama',
        label: 'Local',
        models: [
          { id: 'qwen-local', label: 'Qwen Local', state: 'unavailable', reason: 'A local model names only the threads that run on it.' }
        ]
      }
    ]
  }
  return {
    titleListing: () => listing,
    admitOneShot: (_op: OneShotOp, binding: OneShotBinding): OneShotPlan | NotAdmitted => {
      if (binding.kind === 'model' && binding.instanceId === 'local') {
        return { instanceId: 'local', notAdmitted: 'local_only', reason: 'A local model names only the threads that run on it.' }
      }
      if (binding.kind === 'model' && binding.instanceId === 'cloud' && binding.model === 'best-effort') {
        return { instanceId: 'cloud', notAdmitted: 'refused', reason: 'Cloud cannot promise a single request with no tools.' }
      }
      return {
        op: 'group_reply',
        instanceId: 'cloud',
        model: 'held-model',
        route: { id: 'pi:direct', facts: { launch: 'in_process', tools: 'none_offered', attempts: 'one', isolation: 'verified', audience: 'any' } },
        label: 'held',
        identity: { instanceId: 'cloud', runtime: 'r', executable: 'e', credential: 'c' }
      }
    }
  }
}

function ownerStream(): PersonalOwnerStream {
  return {
    async list(requestedGroupId) {
      return {
        current: true,
        nativeSnapshotId,
        rolesVersion: 1,
        groupId: requestedGroupId,
        owner: memberId,
        groupOwner: chief,
        members: [{ memberId, stay: memberId }, { memberId: chief, stay: chief }],
        roles: [],
        joined: [],
        skills: [],
        calendars: [],
        enabled: ['answer']
      }
    },
    async admit() {
      throw new Error('unexpected admit')
    }
  }
}

const chatBots = {
  list: () => ({
    bots: [
      { id: 'cloud-bot', name: 'Cloud Bot', look: undefined },
      { id: 'local-bot', name: 'Local Bot', look: undefined },
      { id: 'best-effort-bot', name: 'Best Effort Bot', look: undefined }
    ]
  })
}

it('uses the responder held rule and admitOneShot to classify local-only and unavailable models', () => {
  const harness = harnessStub()
  expect(responderAnswerState(harness, undefined)).toBeUndefined()
  expect(responderAnswerState(harness, { instanceId: 'cloud', model: 'held-model' })).toBeUndefined()
  expect(responderAnswerState(harness, { instanceId: 'local', model: 'qwen-local' })).toEqual({
    answers: false,
    answersReason: 'local_only'
  })
  expect(responderAnswerState(harness, { instanceId: 'cloud', model: 'best-effort' })).toEqual({
    answers: false,
    answersReason: 'unavailable'
  })
})

it('marks non-answering bots in desktop groups.personal.list without changing snapshotId', async () => {
  const harness = harnessStub()
  const routes: Record<string, { instanceId: string; model: string }> = {
    'cloud-bot': { instanceId: 'cloud', model: 'held-model' },
    'local-bot': { instanceId: 'local', model: 'qwen-local' },
    'best-effort-bot': { instanceId: 'cloud', model: 'best-effort' }
  }
  const withWarnings = await new GroupPersonalBots(
    personalBotStore(chatBots, ownerStream(), id => responderAnswerState(harness, routes[id]))
  ).list({ groupId })
  const withoutWarnings = await new GroupPersonalBots(
    personalBotStore(chatBots, ownerStream())
  ).list({ groupId })

  expect(withWarnings.snapshotId).toBe(withoutWarnings.snapshotId)
  const cloud = withWarnings.bots.find(b => b.mousseBotId === 'cloud-bot')!
  const local = withWarnings.bots.find(b => b.mousseBotId === 'local-bot')!
  const bestEffort = withWarnings.bots.find(b => b.mousseBotId === 'best-effort-bot')!
  expect(cloud).not.toHaveProperty('answers')
  expect(cloud).not.toHaveProperty('answersReason')
  expect(local).toMatchObject({ answers: false, answersReason: 'local_only' })
  expect(bestEffort).toMatchObject({ answers: false, answersReason: 'unavailable' })
})

it('carries answers flags on groups.computer.personal.list', async () => {
  const harness = harnessStub()
  const routes: Record<string, { instanceId: string; model: string }> = {
    'cloud-bot': { instanceId: 'cloud', model: 'held-model' },
    'local-bot': { instanceId: 'local', model: 'qwen-local' }
  }
  const node = newId('node') as NodeId
  const snapshot = await personalBotStore(
    chatBots,
    ownerStream(),
    id => responderAnswerState(harness, routes[id])
  ).list(groupId)
  const result = await computerPersonalRequest({
    caller: { node, starter: node, user: 'user', fullControl: false },
    agent: false,
    lifetime: new AbortController().signal,
    evidence: () => ({
      node, user: 'user', kind: 'computer', device: 'comp-a', pairing: 'pair-1', computer: 'comp-b',
      profileId: 'p', login: 'l', spaceId, groupId, memberId, stay: memberId, signer: 's'
    }),
    botAllowed: () => true,
    call: vi.fn(),
    catalogue: async () => snapshot,
    confirm: vi.fn()
  }, 'groups.computer.personal.list', { spaceId }) as { bots: Array<{ mousseBotId: string; answers?: false; answersReason?: string }> }

  expect(result.bots.find(b => b.mousseBotId === 'cloud-bot')).not.toHaveProperty('answers')
  expect(result.bots.find(b => b.mousseBotId === 'local-bot')).toMatchObject({
    answers: false,
    answersReason: 'local_only'
  })
})

it('omits answers and answersReason from the phone list', async () => {
  const harness = harnessStub()
  const node = newId('node') as NodeId
  const snapshot = await personalBotStore(
    chatBots,
    ownerStream(),
    id => responderAnswerState(harness, id === 'local-bot' ? { instanceId: 'local', model: 'qwen-local' } : { instanceId: 'cloud', model: 'held-model' })
  ).list(groupId)
  const auth = phoneAuthority(
    { node, starter: node, user: 'user', fullControl: true },
    () => ({
      node, user: 'user', kind: 'phone', device: 'd', pairing: 'pair', period: '6'.repeat(32), computer: 'c',
      profileId: 'p', login: 'l', groupId, memberId, stay: memberId, signer: 's'
    }),
    false
  )
  const choices = phoneChoices(auth, snapshot, { groupId, version: 1, canEdit: false, roles: [] })
  for (const bot of choices.bots) {
    expect(bot).not.toHaveProperty('answers')
    expect(bot).not.toHaveProperty('answersReason')
  }
})
