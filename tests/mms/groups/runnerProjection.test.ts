import { expect, it } from 'vitest'
import { calendarResourceId } from '../../../src/mms/groups/runtime/isolatedSignIn'
import { admissionOps, livePersonal } from '../../../src/mms/groups/runtime/livePersonal'
import { personalAnswer } from '../../../src/mms/groups/runtime/personalAnswer'

it('keeps a returned calendar off and rechecks the roster after observing its live installation', async () => {
  const groupId = 'a'.repeat(32), botId = 'b'.repeat(32), memberId = 'c'.repeat(32)
  const asker = 'd'.repeat(32), channelId = 'e'.repeat(32)
  const actor = { memberId, stay: memberId }
  const signal = new AbortController().signal
  const installation = { isolatedProfileId: 'isolated', installationId: 'work', providerCalendarId: 'primary' }
  const resourceId = calendarResourceId('isolated', 'work', 'primary')
  const saved = '1'.repeat(64), discovered = '2'.repeat(64)
  const tools = [{ id: resourceId, digest: saved }]
  const selected = { id: 'plan', text: 'Use short lists.' }
  const retired = { id: 'old', text: 'Disabled instructions.', on: false }
  const base = { abilityVersion: 1, groupOwner: memberId, agreed: [], alone: false }
  const runner = {
    mousseBotId: 'pip', opId: 'admit', channelId,
    admission: { owner: memberId, name: 'Pip', about: 'Plan', skills: [selected, retired], grants: [
      { ...base, ability: 'answer', scope: [], to: [{ person: asker, stay: asker }] },
      { ...base, ability: 'free_busy', scope: [resourceId], to: [], tools, off: [resourceId] }
    ] }
  }
  let rolesVersion = 7
  let changeDuringObservation = false
  const observations: unknown[] = []
  const live = await livePersonal({
    profileId: 'desktop', groupId, lifetime: signal, current: () => true,
    methods: [...admissionOps, 'groups.rights.read', 'groups.owner.tools.observe'],
    calendars: () => ({
      isolatedProfileId: installation.isolatedProfileId, lifetime: signal, installation: () => installation,
      choices: async () => [{ id: resourceId, name: 'Work', tools: { free_busy: { name: 'Read', digest: discovered } } }]
    }),
    async send(method, input) {
      switch (method) {
        case 'groups.owner.session': return {
          groupId, profileId: '3'.repeat(32), ownerId: '4'.repeat(64), epoch: '5'.repeat(64), actor
        }
        case 'groups.personal.list': return {
          groupId, current: true, owner: memberId, groupOwner: memberId, rolesVersion, snapshotId: String(rolesVersion).repeat(64),
          members: [actor, { memberId: asker, stay: asker }], roles: [], joined: ['pip']
        }
        // personal_rights::project exposes switches, runner_read adds the sealed words only on request.
        case 'groups.rights.read': return {
          groupId, botId, version: 3, rolesVersion, personal: true, canEdit: true, set: true,
          about: 'Plan', groupOwner: memberId, agreements: [],
          skills: [{ id: 'plan', on: true }, { id: 'old', on: false }],
          abilities: [
            { abilityId: 'answer', kind: 'answer', version: 1, to: [{ kind: 'person', memberId: asker }] },
            { abilityId: 'free_busy', kind: 'read', version: 1, to: [], scope: [{ id: resourceId, on: false }], tools }
          ],
          ...(input.includeRunner === true ? { runner } : {})
        }
        case 'groups.owner.tools.observe':
          observations.push(input)
          if (changeDuringObservation) rolesVersion++
          return { paused: false }
        default: throw new Error(method)
      }
    }
  }, {
    chat: { list: () => ({ bots: [{ id: 'pip', name: 'Pip', look: { colour: 'teal', accessory: 'glasses' } }] }) },
    choices: async () => ({ skills: [{ ...selected, name: 'Plan' }], calendars: [], enabled: ['answer'] })
  })
  const record = await live.runner(botId, signal)
  expect(record?.binding.admission).toEqual(runner.admission)
  const { rights } = await live.port.read({ groupId, botId }, signal)
  expect(rights.skills).toMatchObject([{ id: 'plan', on: true }, { id: 'old', on: false }])
  expect(rights.abilities.find(a => a.abilityId === 'free_busy')?.scope).toMatchObject([
    { id: resourceId, on: false, tool: { digest: saved } }
  ])
  expect(observations).toEqual([{ groupId, botId, abilityId: 'free_busy', resourceId, digest: discovered, ...installation }])
  const answer = () => personalAnswer(record!.binding, asker, live, signal)
  changeDuringObservation = true
  expect(await answer()).toBeUndefined()
  expect(rolesVersion).toBe(8)
  changeDuringObservation = false
  expect((await answer())?.instructions).toBe('Plan\nUse short lists.')
})
