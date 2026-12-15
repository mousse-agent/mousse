import { afterEach, expect, it } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { useGroupsStore, validName } from '../../src/renderer/stores/groupsStore'

const state = useGroupsStore.getState
afterEach(() => state().activate(null))

it('keeps the last channel choice when an earlier read completes late, even with repeated names', async () => {
  const api = atlas()
  state().activate('p')
  await state().connect('p', api)
  const read = api['groups.info']
  let release!: () => void
  api['groups.info'] = async (input) => {
    const result = await read(input)
    await new Promise<void>((resolve) => {
      release = resolve
    })
    return result
  }
  const old = state().open('atlas', 'design')
  await Promise.resolve()
  api['groups.info'] = read
  await state().open('second', 'general')
  release()
  await old
  expect(state().view?.group.groupId).toBe('second')
  expect(state().view?.channel.memberIds).toEqual(['mina'])
})

it('forgets a revoked selection, then closes a removed Group', async () => {
  const api = atlas()
  state().activate('p')
  await state().connect('p', api)
  await state().open('atlas', 'design')
  api.group.channels = api.group.channels.filter((c) => c.isGeneral)
  api.group.revision = '42'
  await state().refresh()
  expect(state().view?.channel.isGeneral).toBe(true)
  expect(state().view?.channel.botIds).toEqual(['build', 'notes'])
  api['groups.list'] = async () => ({ groups: [] })
  await state().refresh()
  expect(state().view).toBeNull()
  expect(state().groups).toEqual([])
})

it('drops an old session even after switching back to the same profile', async () => {
  const api = atlas()
  state().activate('p')
  const old = state().connect('p', api)
  state().activate('other')
  state().activate('p')
  await old
  expect(state().groups).toEqual([])
  expect(state().connected).toBe(false)
})

it.each(['', '   ', 'gEneRal', 'x\nY', '\ud800', '😀'.repeat(121)])(
  'rejects an unavailable channel name %s',
  (name) => {
    expect(validName(name, true)).toBe(false)
  }
)
it('counts normalized scalar values', () => {
  expect(validName('e\u0301'.repeat(120), true)).toBe(true)
})
