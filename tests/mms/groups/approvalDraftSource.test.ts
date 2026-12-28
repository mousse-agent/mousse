import { afterEach, expect, it, vi } from 'vitest'
import {
  approvalDraftSource,
  type ApprovalDraftGrant
} from '../../../src/mms/groups/runtime/approvalDraftSource'
import { disposeFixtures, memoryFixture, T0 } from '../../bots/memory/memoryFixture'
import { profileDrafts } from '../../../src/mms/groups/runtime/approvalDraftWorker'

afterEach(() => {
  vi.restoreAllMocks()
  disposeFixtures()
})

const fact = 'Orchid deliveries arrive at the east gate.'
function setup() {
  const { store } = memoryFixture()
  const now = vi.spyOn(Date, 'now').mockReturnValue(T0)
  const login = new AbortController()
  const work = new AbortController()
  const grant: ApprovalDraftGrant = {
    profileId: 'profile',
    groupId: 'group',
    ownerId: 'owner',
    botId: 'personal',
    localBotId: 'ada',
    askerId: 'asker',
    requestId: 'request',
    sourceVersion: 'source',
    question: 'Where do Orchid deliveries arrive?',
    ability: 'private_answers',
    lifetime: login.signal
  }
  const verify = vi.fn(async (_signal: AbortSignal): Promise<ApprovalDraftGrant | undefined> => grant)
  const read = approvalDraftSource('profile', store, verify)
  function save(text: string, options: Partial<Parameters<typeof store.save>[1]> = {}, bot = 'ada') {
    const saved = store.save(bot, { lane: 'owner_ui', kind: 'owner', text, ...options })
    if ('error' in saved) throw new Error('Fixture memory rejected')
    return saved.ref
  }
  return { store, grant, verify, login, work, save, now, read: () => read(work.signal) }
}

it('binds the model to the verified local bot and drops a result after the owner logs out', async () => {
  const { store, verify, save, login, work, grant } = setup()
  save(fact)
  const route = vi.fn(() => ({ instanceId: 'provider', model: 'chosen' }))
  const supply = vi.fn()
  const open = profileDrafts('profile', store, route, async (input, signal) => {
    expect(input.question).toBe(grant.question)
    expect(input.notes).toEqual([fact])
    login.abort()
    expect(signal.aborted).toBe(true)
    return { text: 'late', files: [] }
  })
  await open()('job', { signal: work.signal, verify, supply })
  expect(route).toHaveBeenCalledWith('ada')
  expect(login.signal.aborted).toBe(true)
  expect(supply).not.toHaveBeenCalled()
})

it('does not touch memory without a verified profile and private answer grant', async () => {
  const { store, verify, grant, read } = setup()
  const active = vi.spyOn(store, 'active')
  verify.mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({ ...grant, profileId: 'other' })
    .mockResolvedValueOnce({ ...grant, sourceVersion: '' })
    .mockResolvedValueOnce({ ...grant, ability: 'answer' } as unknown as ApprovalDraftGrant)
  for (let i = 0; i < 4; i++) await expect(read()).rejects.toMatchObject({ code: 'cannot_check' })
  expect(active).not.toHaveBeenCalled()
})

it('excludes chat, runs, notes, secrets, other bots and unrelated entries even with matching words', async () => {
  const { store, save, read } = setup()
  save('Orchid chat.', { lane: 'chat' })
  save('Orchid run.', { lane: 'run', kind: 'note' })
  save('Orchid note.', { kind: 'note' })
  save('Orchid label.', { secret: 'synthetic-only' })
  save('Orchid other.', {}, 'bea')
  save('Lunch at noon.')
  save('Orchid future.', { validFrom: new Date(T0 + 1000).toISOString() })
  const active = vi.spyOn(store, 'active')
  const search = vi.spyOn(store, 'search')
  expect((await read()).notes).toEqual([])
  expect(active.mock.calls).toEqual([['ada']])
  expect(search).not.toHaveBeenCalled()
  save(fact)
  const selected = await read()
  expect(selected.notes).toEqual([fact])
  expect(selected.still()).toBe(true)
  await selected.recheck()
})

it('bounds the selection and ranks exact matching words first', async () => {
  const { save, read } = setup()
  for (const color of ['red', 'blue', 'green', 'yellow']) save('Orchid ' + color)
  save(fact)
  const { notes } = await read()
  expect(notes).toHaveLength(3)
  expect(notes[0]).toBe(fact)
  expect(Object.isFrozen(notes)).toBe(true)
})

it.each(['localBotId', 'botId', 'groupId', 'ownerId', 'askerId', 'requestId', 'sourceVersion', 'question'] as const)(
  'discards the selection when %s changes during verification',
  async key => {
    const { save, read, verify, grant } = setup()
    save(fact)
    verify.mockResolvedValueOnce(grant).mockResolvedValueOnce({ ...grant, [key]: 'changed' })
    await expect(read()).rejects.toMatchObject({ code: 'cannot_check' })
    expect((await read()).notes).toEqual([fact])
  }
)

it.each(['edit', 'wipe', 'expiry', 'secret', 'logout', 'cancel', 'revocation'])(
  'invalidates selected notes after %s and requires new authorization',
  async change => {
    const { store, now, read, save, work, login, verify } = setup()
    const replaces = save(fact, { expiresAt: new Date(T0 + 1000).toISOString() })
    const selected = await read()
    expect(selected.notes).toEqual([fact])
    if (change === 'edit') save('Orchid deliveries arrive elsewhere.', { replaces })
    if (change === 'wipe') {
      store.wipe('ada', false)
      expect(save('Orchid replacement.')).toBe(replaces)
    }
    if (change === 'expiry') now.mockReturnValue(T0 + 1000)
    if (change === 'secret') save('Delivery label.', { secret: 'Orchid' })
    if (change === 'logout') login.abort()
    if (change === 'cancel') work.abort()
    if (change === 'revocation') verify.mockResolvedValueOnce(undefined)
    else expect(selected.still()).toBe(false)
    await expect(selected.recheck()).rejects.toMatchObject({ code: 'cannot_check' })
    expect(selected.still()).toBe(false)
  }
)

it('cancels an outstanding authority read even if its late reply still grants access', async () => {
  const { work, read, store, grant, verify } = setup()
  const active = vi.spyOn(store, 'active')
  let finish!: (value: ApprovalDraftGrant) => void
  verify.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const pending = read()
  work.abort()
  await expect(pending).rejects.toMatchObject({ code: 'cannot_check' })
  finish(grant)
  expect(active).not.toHaveBeenCalled()
})
