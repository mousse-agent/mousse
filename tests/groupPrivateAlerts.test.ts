import { expect, it, vi } from 'vitest'
import { GroupPrivateAlerts } from '../src/main/notifications/groupPrivateAlerts'

/**
 * What is said on a locked screen of private messages and approval cards. Inputs: who wrote, cards seen before, a card
 * that changed or found nothing, what is on screen, settings, a muted channel, an older service, and access that ends
 * or a read that fails halfway.
 */
const G = 'a'.repeat(32), C = 'b'.repeat(32), P = 'd'.repeat(32)
type Card = { approvalId: string; digest: string; state: string; botName?: string; expires: number; groupId: string; channelId: string; conversationId?: string }

function setup() {
  const server = {
    capabilities: ['groups.approvals.list', 'groups.private.list'],
    cards: [] as Card[],
    muted: false,
    work: [] as { digest: string; text: string }[],
    conversation: { conversationId: P, head: '1', unread: 1, last: { memberId: 'ana', text: 'secret words' } as { memberId: string; botId?: string; text: string } | undefined, audience: { readers: [{ memberId: 'me', name: 'Me', why: 'you' }, { memberId: 'ana', name: 'Ana', why: 'started' }] } }
  }
  const person = { approval: true, private: true, handoff: true, looking: '' }
  let held: Promise<unknown> | undefined
  const request = vi.fn(async (_window: string, method: string): Promise<unknown> => {
    if (method === 'groups.capabilities') return { capabilities: server.capabilities }
    if (method === 'groups.channels.info') return { muted: server.muted }
    const now = structuredClone(server)
    await held
    if (method === 'groups.approvals.list') return { cards: now.cards, agreements: [] }
    if (method === 'groups.handoffs.read') return { account: 'a', routes: [], requests: now.work.map((one) => ({ id: P, from: { botId: P, channelId: C }, to: { botId: P, channelId: P }, askedAt: 1, ...one })) }
    if (method === 'groups.private.list') return { conversations: [now.conversation] }
    throw new Error('unexpected ' + method)
  })
  const shown: Record<string, unknown>[] = []
  const alerts = new GroupPrivateAlerts<string>({
    request,
    wanted: (_window, _profile, kind) => person[kind],
    viewing: (_profile, at) => person.looking === 'app' ? !at : !!at && person.looking === at.channelId,
    show: (_window, _profile, alert) => void shown.push({ ...alert })
  })
  const settle = () => new Promise((resolve) => setTimeout(resolve))
  return {
    server, person, request, shown, alerts, settle,
    card: (approvalId: string, more: Partial<Card> = {}) =>
      void server.cards.push({ approvalId, digest: 'd', state: 'open', botName: 'Scout', expires: Date.now() + 60_000, groupId: G, channelId: C, ...more }),
    async hear(what: 'approvals' | 'private', window = 'w1') {
      alerts.heard(window, 'p', { groupId: G, reason: 'permissions', what, ...(what === 'private' ? { channelId: C, conversationId: P } : {}) })
      await settle()
    },
    /** Holds the lists until the returned function is called. */
    hold() {
      const { promise, resolve } = Promise.withResolvers<void>()
      held = promise
      return async () => {
        resolve()
        await settle()
      }
    }
  }
}

it('says that a bot needs an OK once for each card, and nothing of what is on it', async () => {
  const t = setup()
  t.card('1', { conversationId: P, question: 'secret words' } as never)
  await t.hear('approvals', 'w1')
  await t.hear('approvals', 'w2')
  expect(t.shown).toEqual([{ groupId: G, channelId: C, conversationId: P, title: 'Mousse', body: 'Scout needs your OK' }])
  t.card('2')
  t.card('3')
  await t.hear('approvals')
  expect(t.shown.at(-1)!.body).toBe('2 answers need your OK')
  // Something changed on it, so it is asked again.
  Object.assign(t.server.cards[0]!, { state: 'void', digest: 'e' })
  await t.hear('approvals')
  expect(t.shown.slice(2).map((s) => s.body)).toEqual(['Scout needs your OK'])
})

it.each<[string, Partial<Card>]>([
  ['found nothing', { state: 'nothing' }],
  ['was decided', { state: 'sent' }],
  ['may be repeated today', { state: 'today' }],
  ['is over', { expires: 1 }]
])('is silent about a card that %s', async (_name, card) => {
  const t = setup()
  t.card('1', card)
  await t.hear('approvals')
  expect(t.shown).toEqual([])
})

it('says once that work between channels needs an OK, and never which bots or what', async () => {
  const t = setup()
  const hear = async (window = 'w1') => (t.alerts.handoffs(window, 'p', G), t.settle())
  await hear()
  expect(t.shown).toEqual([])
  t.server.work.push({ digest: '1', text: 'secret words' })
  await hear()
  await hear('w2')
  expect(t.shown).toEqual([{ groupId: G, channelId: C, title: 'Mousse', body: 'One of your bots needs your OK' }])
  t.server.work = [{ digest: '2', text: 'secret words' }, { digest: '3', text: 'secret words' }]
  await hear()
  expect(t.shown.at(-1)!.body).toBe('2 things your bots want to do need your OK')
  t.person.handoff = false
  t.server.work.push({ digest: '4', text: 'secret words' })
  await hear()
  expect(t.shown).toHaveLength(2)
  // Access that ends while it is read tells nothing.
  t.person.handoff = true
  const release = t.hold()
  t.alerts.handoffs('w1', 'p', G)
  await t.settle()
  t.alerts.hush()
  await release()
  expect(t.shown).toHaveLength(2)
  expect(JSON.stringify(t.shown)).not.toContain('secret')
})

it('says that somebody wrote privately, never who or what, and opens it', async () => {
  const t = setup()
  await t.hear('private')
  expect(t.shown).toEqual([{ groupId: G, channelId: C, conversationId: P, title: 'Mousse', body: 'New private message' }])
  await t.hear('private')
  expect(t.shown).toHaveLength(1)
  t.server.conversation.head = '2'
  await t.hear('private')
  expect(t.shown).toHaveLength(2)
})

it.each<[string, (t: ReturnType<typeof setup>) => void, number]>([
  ['the person’s own message, from another device', (t) => { t.server.conversation.last = { memberId: 'me', text: '' } }, 0],
  ['an answer of their own bot', (t) => { t.server.conversation.last = { memberId: 'me', botId: 'scout', text: '' } }, 1],
  ['one read on another device', (t) => { t.server.conversation.unread = 0 }, 0],
  ['a conversation that is not theirs to open any more', (t) => { t.server.conversation.conversationId = 'e'.repeat(32) }, 0],
  ['a muted channel', (t) => { t.server.muted = true }, 0],
  ['the channel on screen', (t) => { t.person.looking = C }, 0],
  ['another page of the app', (t) => { t.person.looking = 'app' }, 1],
  ['alerts for Group messages switched off', (t) => { t.person.private = false }, 0],
  ['a service without private conversations', (t) => { t.server.capabilities = [] }, 0]
])('private message: %s', async (_name, prepare, count) => {
  const t = setup()
  prepare(t)
  await t.hear('private')
  expect(t.shown).toHaveLength(count)
})

it.each<[string, (t: ReturnType<typeof setup>) => void]>([
  ['the person looks at the app', (t) => { t.person.looking = 'app' }],
  ['alerts for questions are off', (t) => { t.person.approval = false }],
  ['the service has no cards', (t) => { t.server.capabilities = [] }]
])('approval card: nothing while %s', async (_name, prepare) => {
  const t = setup()
  t.card('1')
  prepare(t)
  await t.hear('approvals')
  expect(t.shown).toEqual([])
})

it('asks nothing for a private change that names no conversation, such as a draft', async () => {
  const t = setup()
  t.alerts.heard('w1', 'p', { groupId: G, reason: 'permissions', what: 'private' })
  t.alerts.heard('w1', 'p', { groupId: G, reason: 'permissions', what: 'private', channelId: C })
  await t.settle()
  expect(t.request).not.toHaveBeenCalled()
})

it.each<[string, (t: ReturnType<typeof setup>) => void]>([
  ['access to the Group ended', (t) => t.alerts.heard('w1', 'p', { groupId: G, reason: 'ended', error: 'access_denied' })],
  ['the account left', (t) => t.alerts.hush()],
  ['the window went to another profile', (t) => { t.person.approval = t.person.private = false }]
])('shows nothing that was read before %s', async (_name, happen) => {
  for (const what of ['approvals', 'private'] as const) {
    const t = setup()
    t.card('1')
    const release = t.hold()
    await t.hear(what)
    happen(t)
    await release()
    expect(t.shown, what).toEqual([])
    // If this was not what ended, the next word of it is told.
    t.person.approval = t.person.private = true
    await t.hear(what)
    if (_name !== 'the window went to another profile') expect(t.shown, what).toHaveLength(1)
  }
})

it('tells a card after a read that failed, at the next word of it, and logs only the code', async () => {
  const t = setup()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  t.card('1')
  t.request.mockRejectedValueOnce(Object.assign(new Error('secret words'), { code: 'unavailable' }))
  await t.hear('approvals')
  expect(t.shown).toEqual([])
  expect(JSON.stringify(warn.mock.calls)).not.toContain('secret')
  warn.mockRestore()
  await t.hear('approvals')
  expect(t.shown).toHaveLength(1)
})

it('shows nothing that was being read when this person’s access changed', async () => {
  const t = setup()
  const release = t.hold()
  await t.hear('private')
  t.alerts.heard('w1', 'p', { groupId: G, reason: 'permissions', what: 'rights' })
  await release()
  expect(t.shown).toEqual([])
})
