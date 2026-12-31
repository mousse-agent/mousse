import { expect, it } from 'vitest'
import { GroupPersonalBots, personalBotStore, type PersonalCatalogue, type PersonalAdmission } from '../../../../src/mms/groups/abilities/personal'

const pin = 'a'.repeat(64)
const original = {
  groupId: 'team', channelId: 'room', mousseBotId: 'mine', opId: 'operation',
  about: 'Manage meetings', skills: ['schedule'],
  abilities: [{ abilityId: 'free_busy', version: 1, scope: ['work'], tools: [{ id: 'work', digest: pin }],
    to: [{ kind: 'role' as const, roleId: 'design' }, { kind: 'person' as const, memberId: 'pat' }] }]
}

function fixture() {
  const bot = { mousseBotId: 'mine', name: 'Scout', joined: false, instructions: 'SECRET', memory: ['SECRET'] }
  const snapshot: PersonalCatalogue = {
    current: true, rolesVersion: 3, groupId: 'team', owner: 's1', groupOwner: 's2',
    members: [{ memberId: 'sam', stay: 's1' }, { memberId: 'pat', stay: 's2' }],
    bots: [bot], roles: [{ id: 'design', joins: [{ role: 'design', stay: 's2', joinId: 'j' }] }],
    enabled: ['answer', 'free_busy'], calendars: [{ id: 'work', name: 'Work',
      tools: { free_busy: { name: 'Group calendar', digest: pin } } }],
    skills: [{ id: 'schedule', name: 'Time', text: 'Use UTC' }, { id: 'other', name: 'Other', text: 'SECRET' }]
  }
  const admitted: PersonalAdmission[] = []
  const digests: string[] = []
  const service = new GroupPersonalBots({
    async list() { return snapshot },
    async admit(key, build) {
      digests.push(key.digest)
      admitted.push(build(snapshot))
      return { botId: 'fresh' }
    }
  })
  return { service, admitted, snapshot, bot, digests }
}

async function consent(service: GroupPersonalBots) {
  return { ...original, snapshotId: (await service.list(original)).snapshotId }
}

it('never expands consent on a retry when someone joins the selected role', async () => {
  const { service, snapshot, admitted } = fixture()
  const choice = await consent(service)
  snapshot.roles = [{ id: 'design', joins: [...snapshot.roles[0].joins, { role: 'design', stay: 'kim', joinId: 'new' }] }]
  await expect(service.add(choice)).rejects.toMatchObject({ code: 'stale_revision' })
  expect(admitted).toEqual([])
})

it('starts fresh, without a private profile, and binds named grants to this stay and this role addition', async () => {
  const { service, admitted } = fixture()
  const choice = await consent(service)
  const view = await service.list({ groupId: 'team' })
  expect(JSON.stringify(view)).not.toContain('SECRET')
  expect(view.template.abilities.map(a => [a.abilityId, a.to])).toEqual([['answer', []], ['free_busy', []]])
  expect(view.template.privateAnswers).toBeUndefined()
  await expect(service.add(choice)).resolves.toEqual({ botId: 'fresh' })
  expect(JSON.stringify(admitted)).not.toContain('SECRET')
  expect(admitted[0].skills).toEqual([{ id: 'schedule', text: 'Use UTC' }])
  expect(admitted[0].grants).toMatchObject([{
    groupOwner: 's2', to: [{ role: 'design' }, { person: 'pat', stay: 's2' }],
    agreed: [{ role: 'design', stay: 's2', joinId: 'j' }], scope: ['work'], tools: [{ id: 'work', digest: pin }]
  }])
})

it('does not admit a first calendar grant without a current owner approval', async () => {
  const { service, admitted, snapshot } = fixture()
  const choice = await consent(service)
  const edit = (tools: { id: string; digest: string }[]) =>
    service.add({ ...choice, abilities: [{ ...choice.abilities[0], tools }] })
  await expect(edit([])).rejects.toMatchObject({ code: 'not_available' })
  await expect(edit([{ id: 'work', digest: 'b'.repeat(64) }])).rejects.toMatchObject({ code: 'stale_revision' })
  snapshot.calendars = [{ id: 'work', name: 'Work' }]
  expect((await service.list(choice)).template.abilities.map(a => a.abilityId)).toEqual(['answer'])
  await expect(service.add(choice)).rejects.toMatchObject({ code: 'stale_revision' })
  expect(admitted).toEqual([])
})

it('projects only the local name and wire look and refuses a bot deleted after listing', async () => {
  const { snapshot } = fixture()
  const head = { ...snapshot, joined: [] }
  const look = { colour: 'teal', accessory: 'glasses', kind: 'mousse', eyes: 'round', eyeColour: 'white', private: 'secret' }
  const bots = [{ id: 'mine', name: 'Scout', look, description: 'private prompt', lastMessage: 'private chat' }]
  const store = personalBotStore({ list: () => ({ bots }) }, {
    async list() { return head },
    async admit(_, build) {
      bots.pop()
      build(head)
      return { botId: 'new' }
    }
  })
  const choice = await consent(new GroupPersonalBots(store))
  expect((await new GroupPersonalBots(store).list({ groupId: 'team' })).bots).toEqual([
    { mousseBotId: 'mine', name: 'Scout', joined: false, about: '', look: 'v1|teal|glasses|mousse|round|white' }
  ])
  await expect(new GroupPersonalBots(store).add(choice)).rejects.toMatchObject({ code: 'not_available' })
})

it('binds the operation to the exact choices independent of object key order', async () => {
  const { service, digests } = fixture()
  const choice = await consent(service)
  await service.add(choice)
  const { skills, ...rest } = choice
  await service.add({ skills, ...rest })
  await service.add({ ...choice, about: 'Changed' })
  expect(digests[0]).toEqual(digests[1])
  expect(digests[2]).not.toEqual(digests[0])
})

it('rejects missing freshness, stale tools, other resources and unsupported choices before admission', async () => {
  const { service, admitted, snapshot, bot } = fixture()
  const choice = await consent(service)
  snapshot.current = false
  await expect(service.add(choice)).rejects.toMatchObject({ code: 'cannot_check' })
  snapshot.current = true
  for (const change of [{ version: 2 }, { scope: ['home'] }, { abilityId: 'shell' }, { alone: true }])
    await expect(service.add({ ...choice, abilities: [{ ...choice.abilities[0], ...change }] })).rejects.toThrow()
  await expect(service.add({ ...choice, privateAnswers: [{ kind: 'everyone' }] })).rejects.toThrow()
  bot.joined = true
  await expect(service.add(choice)).rejects.toThrow()
  expect(admitted).toEqual([])
})

it('names the owner bots in the Group that live on another computer, apart from the local choices', async () => {
  const { snapshot } = fixture()
  const bots = [{ id: 'mine', name: 'Scout', look: undefined as never }]
  const store = personalBotStore({ list: () => ({ bots }) }, {
    async list() { return { ...snapshot, joined: ['mine', 'theirs'] } },
    async admit() { throw new Error('not used') }
  })
  const listed = await new GroupPersonalBots(store).list({ groupId: 'team' })
  expect(listed.bots.map((b) => [b.mousseBotId, b.joined])).toEqual([['mine', true]])
  expect(listed.joinedElsewhere).toEqual(['theirs'])
  const none = personalBotStore({ list: () => ({ bots }) }, {
    async list() { return { ...snapshot, joined: [] } },
    async admit() { throw new Error('not used') }
  })
  expect(await new GroupPersonalBots(none).list({ groupId: 'team' })).not.toHaveProperty('joinedElsewhere')
})

it('never gives a phone the bots of other computers in the Group', () => {
  const { snapshot } = fixture()
  expect(GroupPersonalBots.choices({ ...snapshot, joinedElsewhere: ['theirs'] }, 'team')).not.toHaveProperty('joinedElsewhere')
})
