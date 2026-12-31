// @vitest-environment jsdom
/**
 * How a window asks what it shows of permissions. The Groups client takes eight requests at a time, for all windows, and
 * a window that asks for the same thing from many places leaves no room for the messages.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from './testAct'

const permissions = await import('../../src/renderer/stores/groupPermissions')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root
let asked: ((methods: string[]) => Promise<void>)[]
/** While this is set the client has no room, and refuses at once. */
let refuses: string | undefined
const Place = () => createElement('i', null, permissions.useOffered('atlas')('groups.audience') ? 'yes' : 'no')
const places = (n: number) => act(async () => root.render(Array.from({ length: n }, (_, i) => createElement(Place, { key: i }))))

beforeEach(() => {
  asked = []
  refuses = undefined
  permissions.linkPermissions((() => new Promise((resolve, reject) => {
    asked.push((methods) => act(async () => resolve({ methods })))
    if (refuses) reject(Object.assign(new Error(), { code: refuses }))
  })) as never, ['groups.features', 'groups.audience'])
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  permissions.linkPermissions(undefined)
  host.remove()
})

it('asks once for all places, also for one that comes while the answer is on its way', async () => {
  await places(12)
  expect(asked).toHaveLength(1)
  await places(13)
  expect(asked).toHaveLength(1)
  await asked[0](['groups.audience'])
  expect(host.textContent).toBe('yes'.repeat(13))
})

it('asks again for a change told while an answer was on its way, and shows the newer one', async () => {
  await places(3)
  await act(async () => permissions.permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  expect(asked).toHaveLength(2)
  await asked[1]([])
  await asked[0](['groups.audience'])
  expect(host.textContent).toBe('nonono')
})

it.each([
  ['access to the Group is lost', () => permissions.forgetPermissions('atlas')],
  ['the connection or the account changes', () => permissions.resetPermissions()],
  ['word was missed', () => permissions.permissionsMissed('atlas', true)]
])('still asks for a place that comes after %s', async (_, happens) => {
  await places(1)
  await places(0)
  await act(async () => happens())
  await places(2)
  expect(asked).toHaveLength(2)
  await asked[1](['groups.audience'])
  await asked[0]([])
  expect(host.textContent).toBe('yesyes')
})

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
it.each(['busy', 'cannot_check', 'timeout'])('asks rarely while it is refused with %s, and has the answer once there is room', async (code) => {
  vi.useFakeTimers()
  try {
    refuses = code
    await places(12)
    await pass(1999)
    expect(asked).toHaveLength(1)
    await pass(10 * 60_000)
    // Ten minutes without room: a dozen requests from this window, not hundreds.
    expect(asked.length).toBeGreaterThan(5)
    expect(asked.length).toBeLessThan(16)
    expect(host.textContent).toBe('no'.repeat(12))
    refuses = undefined
    await pass(60_000)
    await asked.at(-1)!(['groups.audience'])
    expect(host.textContent).toBe('yes'.repeat(12))
    const settled = asked.length
    await pass(10 * 60_000)
    expect(asked).toHaveLength(settled)
  } finally {
    vi.useRealTimers()
  }
})

it('takes a refusal of access as the answer, and asks nothing for places nobody sees or for the account before', async () => {
  vi.useFakeTimers()
  try {
    refuses = 'access_denied'
    await places(1)
    await pass(10 * 60_000)
    expect(asked).toHaveLength(1)
    refuses = 'busy'
    await act(async () => permissions.permissionsMissed('atlas', true))
    await places(0)
    await pass(10 * 60_000)
    expect(asked).toHaveLength(2)
    await places(1)
    expect(asked).toHaveLength(3)
    refuses = undefined
    await act(async () => permissions.resetPermissions())
    await asked[3]([])
    await pass(10 * 60_000)
    expect(asked).toHaveLength(4)
  } finally {
    vi.useRealTimers()
  }
})

it('lets what the window needs first go first: its Groups, their details and messages', async () => {
  const messages = Promise.withResolvers<void>()
  const details = Promise.withResolvers<void>()
  void permissions.goesFirst(messages.promise)
  void permissions.goesFirst(details.promise).catch(() => {})
  await places(3)
  expect(asked).toHaveLength(0)
  await act(async () => messages.resolve())
  expect(asked).toHaveLength(0)
  // One that failed is over too.
  await act(async () => details.reject(new Error()))
  expect(asked).toHaveLength(1)
})

it('is not held up by a request of the profile, account or connection before that never ended', async () => {
  const never = Promise.withResolvers<void>()
  void permissions.goesFirst(never.promise)
  await places(1)
  expect(asked).toHaveLength(0)
  await act(async () => permissions.resetPermissions())
  expect(asked).toHaveLength(1)
  // When it ends after all, it makes no room that was not taken.
  const messages = Promise.withResolvers<void>()
  void permissions.goesFirst(messages.promise)
  await act(async () => never.resolve())
  await act(async () => permissions.permissionsMissed('atlas', true))
  expect(asked).toHaveLength(1)
  await act(async () => messages.resolve())
  expect(asked).toHaveLength(2)
})

it('asks nothing that waited once it is old, or nobody looks any more', async () => {
  const messages = Promise.withResolvers<void>()
  void permissions.goesFirst(messages.promise)
  await places(1)
  await act(async () => permissions.permissionsMissed('atlas', true))
  await act(async () => permissions.resetPermissions())
  await act(async () => messages.resolve())
  expect(asked).toHaveLength(1)
  await asked[0](['groups.audience'])
  expect(host.textContent).toBe('yes')
})

it('asks nothing while no place may, keeps what it has, and asks once when one may again', async () => {
  const Gated = ({ when }: { when: boolean }) => {
    const { value } = permissions.useGroupRead('groups.features', { groupId: 'atlas' }, when)
    return createElement('i', null, value ? value.methods.join() || 'none' : 'nothing')
  }
  const show = (...places: boolean[]) => act(async () => root.render(places.map((when, key) => createElement(Gated, { key, when }))))
  const change = () => act(async () => permissions.permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  await show(false)
  await change()
  expect(asked).toHaveLength(0)
  await show(true)
  expect(asked).toHaveLength(1)
  await asked[0](['groups.audience'])
  await show(false)
  await change()
  await change()
  expect(asked).toHaveLength(1)
  expect(host.textContent).toBe('groups.audience')
  // One place that may is enough for both.
  await show(false, true)
  expect(asked).toHaveLength(2)
  await asked[1]([])
  expect(host.textContent).toBe('nonenone')

  // It waits for its turn, and by then nobody may ask any more.
  const messages = Promise.withResolvers<void>()
  void permissions.goesFirst(messages.promise)
  await change()
  await show(false, false)
  await act(async () => messages.resolve())
  expect(asked).toHaveLength(2)
  await show(true, true)
  expect(asked).toHaveLength(3)
})

it('never shares an answer between channels or Groups', async () => {
  const Line = ({ groupId, channelId }: { groupId: string; channelId: string }) => {
    const { value } = permissions.useGroupRead('groups.audience', { groupId, channelId })
    return createElement('i', null, value ? `${groupId}/${channelId}:${value.version} ` : '- ')
  }
  const questions: { groupId: string; channelId: string }[] = []
  permissions.linkPermissions((async (_: string, input: { groupId: string; channelId: string }) => ({ version: questions.push(input) })) as never, ['groups.audience'])
  const lines = [['atlas', 'design'], ['atlas', 'design'], ['atlas', 'general'], ['other', 'general']]
  await act(async () => root.render(lines.map(([groupId, channelId], i) => createElement(Line, { key: i, groupId, channelId }))))
  expect(questions).toHaveLength(3)
  expect(host.textContent).toBe('atlas/design:1 atlas/design:1 atlas/general:2 other/general:3 ')
})

it('asks one question at a time, so many of them never fill the client', async () => {
  let active = 0, most = 0
  const kinds = ['groups.features', 'groups.audience', 'groups.roles.list', 'groups.private.list', 'groups.requests.list'] as const
  permissions.linkPermissions((async () => {
    most = Math.max(most, ++active)
    await new Promise((resolve) => setTimeout(resolve, 5))
    active--
    return { methods: [] }
  }) as never, kinds)
  const One = ({ method }: { method: (typeof kinds)[number] }) => {
    const { value } = permissions.useGroupRead(method, { groupId: 'atlas', channelId: 'design' } as never)
    return createElement('i', null, value ? 'yes' : 'no')
  }
  await act(async () => root.render(kinds.map((method) => createElement(One, { key: method, method }))))
  await act(() => vi.waitFor(() => expect(host.textContent).toBe('yes'.repeat(5))))
  expect(most).toBe(1)
})

it('asks who can read a channel without waiting for another answer, and only that', async () => {
  const sent: string[] = []
  const kinds = ['groups.requests.list', 'groups.private.list', 'groups.audience'] as const
  permissions.linkPermissions(((method: string) => (sent.push(method), new Promise(() => {}))) as never, kinds)
  const One = ({ method }: { method: (typeof kinds)[number] }) => (permissions.useGroupRead(method, { groupId: 'atlas', channelId: 'design' } as never), null)
  for (const n of [1, 2, 3]) await act(async () => root.render(kinds.slice(0, n).map((method) => createElement(One, { key: method, method }))))
  expect(sent).toEqual(['groups.requests.list', 'groups.audience'])
})

it('shows a revised card in place of the one it was made from, and leaves the others', async () => {
  const card = (approvalId: string, text = approvalId) => ({ approvalId, text }) as never
  permissions.linkPermissions((async () => ({ cards: [card('a'), card('b')], agreements: [] })) as never, ['groups.approvals.list'])
  const Cards = () => createElement('i', null, permissions.useApprovals().cards.map((c) => c.text).join())
  await act(async () => root.render(createElement(Cards)))
  expect(host.textContent).toBe('a,b')
  await act(async () => permissions.showCard(card('a2'), 'a'))
  expect(host.textContent).toBe('b,a2')
  // One that kept its ID is only brought up to date.
  await act(async () => permissions.showCard(card('b', 'b, newer')))
  expect(host.textContent).toBe('a2,b, newer')
})

it('asks for the approvals at once where no channel is open, and else after its messages', async () => {
  let asked = 0
  permissions.linkPermissions((async () => (asked++, { cards: [], agreements: [] })) as never, ['groups.approvals.list'])
  const Cards = () => (permissions.useApprovals(), null)
  const group = { groupId: 'atlas', revision: '1' }
  let read: object | undefined
  const told = new Set<() => void>()
  const store = { getState: () => ({ read }), subscribe: (listener: () => void) => (told.add(listener), () => told.delete(listener)) }
  const shown = (target?: object) => act(async () => useGroupsStore.setState({ chat: { store } as never, target: (target ?? null) as never, view: null }))
  await shown({ groupId: 'atlas', channelId: 'design' })
  await act(async () => root.render(createElement(Cards)))
  // Those of the channel before it do not count.
  for (const [channelId, times] of [['general', 0], ['design', 1]] as const) {
    read = { group, channel: { channelId } }
    await act(async () => told.forEach((listener) => listener()))
    expect(asked).toBe(times)
  }
  await act(async () => root.render(null))
  read = undefined
  permissions.resetPermissions()
  await shown()
  await act(async () => root.render(createElement(Cards)))
  expect(asked).toBe(2)
  useGroupsStore.setState({ chat: null })
})

it('keeps the ID of a change that may have gone through when the person does not confirm the next try', async () => {
  const sent: { opId: string }[] = []
  let code: string | undefined
  permissions.linkPermissions((async (_: string, input: { opId: string }) => {
    if (code !== 'not_confirmed') sent.push(input)
    if (code) throw Object.assign(new Error(), { code })
    return {}
  }) as never, ['groups.roles.remove'])
  const remove = (roleId = 'design') => permissions.changePermissions('groups.roles.remove', 'role', { groupId: 'atlas', expectedVersion: 1, roleId })
  code = 'timeout'
  expect(await remove()).toEqual({ unknown: true })
  code = 'not_confirmed'
  expect(await remove()).toEqual({ refused: 'not_confirmed' })
  expect(await remove('finance')).toEqual({ refused: 'not_confirmed' })
  code = undefined
  expect(await remove()).toEqual({ done: {} })
  expect(sent).toHaveLength(2)
  expect(sent[1]!.opId).toBe(sent[0]!.opId)
})

it('keeps the ID of a change that was never answered over another connection, and for nobody else', async () => {
  const sent: { opId: string }[] = []
  let code: string | undefined = 'timeout'
  const link = (async (_: string, input: { opId: string }) => {
    sent.push(input)
    if (code) throw Object.assign(new Error(), { code })
    return {}
  }) as never
  permissions.linkPermissions(link, ['groups.roles.remove'])
  const remove = () => permissions.changePermissions('groups.roles.remove', 'role', { groupId: 'atlas', expectedVersion: 1, roleId: 'design' })
  await remove()
  permissions.resetPermissions()
  permissions.linkPermissions(link, ['groups.roles.remove'])
  await remove()
  expect(sent[1]!.opId).toBe(sent[0]!.opId)
  permissions.forgetAccount()
  code = undefined
  await remove()
  expect(sent[2]!.opId).not.toBe(sent[0]!.opId)
  // It was answered: the same press later is a change of its own.
  await remove()
  expect(sent[3]!.opId).not.toBe(sent[2]!.opId)
})

it('never shows the answer to a change that came after access ended, or for the account before', async () => {
  const waiting: ((value: unknown) => void)[] = []
  permissions.linkPermissions((() => new Promise((resolve) => waiting.push(resolve))) as never, ['groups.rights.agree'])
  const agree = () => permissions.changePermissions('groups.rights.agree', 'one', { groupId: 'atlas', botId: 'scout', expectedVersion: 1, agreementId: 'one', yes: true })
  const shown = async (between: () => void) => {
    const answer = agree()
    between()
    waiting.pop()!({ botId: 'scout' })
    const said = await answer
    return 'done' in said && permissions.showPermission('groups.rights.read', { groupId: 'atlas', botId: 'scout' }, said.done as never)
  }
  expect(await shown(() => permissions.permissionsChanged({ groupId: 'other', what: 'rights' }))).toBe(true)
  for (const end of [
    () => permissions.permissionsChanged({ groupId: 'atlas', what: 'rights' }),
    () => permissions.permissionsMissed('atlas', true),
    () => permissions.forgetPermissions('atlas'),
    () => permissions.resetPermissions()
  ]) expect(await shown(end)).toBe(false)
})

it('drops a late cached entry when unmounted and refreshes fresh reads on reopen', async () => {
  const input = { groupId: 'atlas', botId: 'scout' }
  const reads: number[] = []
  let holdRead: Promise<void> | undefined
  let releaseRead: (() => void) | undefined
  const waiting: ((value: unknown) => void)[] = []
  permissions.linkPermissions((async (method: string) => {
    if (method === 'groups.rights.save') return new Promise((resolve) => waiting.push(resolve))
    if (holdRead) await holdRead
    const version = reads.length + 4
    reads.push(version)
    return { version, canEdit: true }
  }) as never, ['groups.rights.read', 'groups.rights.save'])
  const Sheet = () => {
    const { value } = permissions.useGroupRead('groups.rights.read', input, true, true)
    return createElement('i', null, value ? String(value.version) : '-')
  }
  await act(async () => root.render(createElement(Sheet)))
  await act(() => vi.waitFor(() => expect(host.textContent).toBe('4')))
  // Hold the refresh triggered by permissionsChanged so version 4 stays cached when the sheet unmounts.
  holdRead = new Promise<void>((resolve) => { releaseRead = resolve })
  const save = permissions.changePermissions('groups.rights.save', 'scout', { ...input, expectedVersion: 4, about: '', skills: [], abilities: [] })
  await act(async () => permissions.permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  expect([...permissions.useGroupPermissions.getState().entries.values()].filter((e) => e.method === 'groups.rights.read')).toHaveLength(1)
  await act(async () => root.unmount())
  root = createRoot(host)
  waiting.pop()!({ version: 5, canEdit: true })
  const answer = await save
  expect('done' in answer && permissions.showPermission('groups.rights.read', input, answer.done as never)).toBe(false)
  expect([...permissions.useGroupPermissions.getState().entries.values()].filter((e) => e.method === 'groups.rights.read')).toEqual([])
  // Reopening with fresh=true fetches again, and reopening an already-cached entry keeps showing it while refreshing.
  holdRead = undefined
  await act(async () => releaseRead!())
  const afterDrop = reads.length
  await act(async () => root.render(createElement(Sheet)))
  await act(() => vi.waitFor(() => expect(reads.length).toBeGreaterThan(afterDrop)))
  const reopened = host.textContent!
  expect(Number(reopened)).toBeGreaterThan(4)
  await act(async () => root.unmount())
  root = createRoot(host)
  await act(async () => root.render(createElement(Sheet)))
  await act(() => vi.waitFor(() => expect(Number(host.textContent)).toBeGreaterThan(Number(reopened))))
})
