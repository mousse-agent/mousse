import { expect, it, vi } from 'vitest'
import { GroupAlerts, notificationBody } from '../src/main/notifications/groupAlerts'
import type { GroupMessage } from '../src/shared/groupMessages'
import { wireEvent, wireMessage } from './fixtures/groups/messages'

/**
 * What decides whether a Group message is alerted: whether it is new, who wrote it, whom it names, whether it is a reply and
 * its replies are followed, mute, how far it was read (here or on another device), what is on screen, the person's setting, access
 * that ends, the order of events, and reads that fail.
 */
const G = 'a'.repeat(32), C = 'b'.repeat(32), D = 'c'.repeat(32)

const REPLIES = { count: 1, lastSequence: '1', lastAt: 1, writers: [] }

function setup() {
  const server = {
    capabilities: ['groups.messages.get'],
    muted: false,
    unread: 1,
    unreadReplies: 0,
    maxRead: undefined as string | undefined,
    listed: true,
    messages: [] as GroupMessage[]
  }
  const person = { wants: true, viewing: '' }
  const gate = { method: '', wait: Promise.resolve() as Promise<unknown> }
  const request = vi.fn(async (_window: string, method: string, params: object): Promise<unknown> => {
    if (method === gate.method) await gate.wait
    if (method === 'groups.capabilities') return { capabilities: server.capabilities }
    if (method === 'groups.channels.info') return { name: 'general', muted: server.muted, unread: server.unread, unreadReplies: server.unreadReplies }
    if (method === 'groups.messages.get') return { messages: server.messages.filter((m) => (params as { messageIds: string[] }).messageIds.includes(m.messageId)) }
    if (method === 'groups.info')
      return { name: 'Design', myMemberId: 'me', channels: server.listed ? [C, D].map((channelId) => ({ channelId, unread: server.unread, unreadReplies: server.unreadReplies, maxRead: server.maxRead })) : [], members: [{ memberId: 'me', name: 'Me' }, { memberId: 'ana', name: 'Ana' }], bots: [{ botId: 'bot', name: 'Helper' }] }
    throw new Error('unexpected ' + method)
  })
  const shown: { window: string; title: string; body: string; channelId: string; parentId?: string }[] = []
  const alerts = new GroupAlerts<string>({
    request,
    wanted: () => person.wants,
    viewing: (_profile, _group, channelId) => person.viewing === channelId,
    show: (window, _profile, { groupId: _, ...alert }) => void shown.push({ window, ...alert })
  })
  const say = (sequence: number, more: Partial<GroupMessage> = {}) =>
    void server.messages.push(wireMessage({ messageId: 'm' + sequence, sequence: String(sequence), memberId: 'ana', text: 'hello ' + sequence, ...more }))
  /** A change of this message is told. `known`: the channel's newest number before it, so without one the message is new. */
  const hear = (sequence: number, window = 'w1', channelId = C, known = sequence - 1) => {
    const message = server.messages.find((m) => m.sequence === String(sequence)) ?? wireMessage({ messageId: 'm' + sequence, sequence: String(sequence), memberId: 'ana' })
    alerts.heard(window, 'p', { ...wireEvent({ groupId: G, channelId }, message), known: String(known) })
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve))
  /** Holds the answers to `method` until the returned function is called. */
  const hold = (method: string) => {
    const { promise, resolve } = Promise.withResolvers<void>()
    Object.assign(gate, { method, wait: promise })
    return async () => {
      resolve()
      await settle()
    }
  }
  return { server, person, request, shown, alerts, say, hear, settle, hold }
}

it('alerts a new message with its writer, Group and channel, and never by a call that marks it read', async () => {
  const t = setup()
  t.say(1, { text: 'old' })
  t.say(2, { text: 'line one\n\n line two' })
  t.hear(2)
  await t.settle()
  expect(t.shown).toEqual([{ window: 'w1', title: 'Design · general', body: 'Ana: line one line two', channelId: C }])
  expect(t.request.mock.calls.map(([, method]) => method)).not.toContain('groups.open')
})

it('tells of a message that names this person also when others came after it', async () => {
  const t = setup()
  const release = t.hold('groups.capabilities')
  t.say(1)
  t.hear(1)
  // While that one is read, four more come.
  t.say(2, { text: '@Me are you there?', people: ['me'] })
  t.say(3, { text: '@Bo are you there?', people: ['bo'] })
  t.say(4, { text: '@channel lunch', everyone: 'channel' })
  t.say(5, { text: 'Bye' })
  for (const sequence of [2, 3, 4, 5]) t.hear(sequence)
  await release()
  await t.settle()
  expect(t.shown.map(({ body }) => body).sort()).toEqual(['Ana: @Me are you there?', 'Ana: @channel lunch', 'Ana: Bye', 'Ana: hello 1'])
})

it('says what a message says without its marks, and keeps the marks of names and numbers', async () => {
  const t = setup()
  t.say(1, { text: '**Copy Corner**: [30 copies](https://shop.example)\n1. my_draft_v2.pdf' })
  t.hear(1)
  await t.settle()
  expect(t.shown[0]!.body).toBe('Ana: Copy Corner: 30 copies 1. my_draft_v2.pdf')
})

it.each<[string, (t: ReturnType<typeof setup>) => void, number]>([
  ['the person’s own message, sent from another device', (t) => t.say(1, { memberId: 'me' }), 0],
  ['a message of the person’s own bot', (t) => t.say(1, { memberId: 'me', botId: 'bot' }), 1],
  ['a muted channel', (t) => { t.say(1); t.server.muted = true }, 0],
  ['a channel already read', (t) => { t.say(1); t.server.unread = 0 }, 0],
  ['a message read elsewhere, with a newer one still unread', (t) => { t.say(1); t.say(2); t.server.maxRead = '1' }, 0],
  ['an older message read elsewhere', (t) => { t.say(1); t.server.maxRead = '0' }, 1],
  ['the channel on screen', (t) => { t.say(1); t.person.viewing = C }, 0],
  ['another channel on screen', (t) => { t.say(1); t.person.viewing = D }, 1],
  ['alerts switched off', (t) => { t.say(1); t.person.wants = false }, 0],
  ['a message that is gone, though older ones are left', (t) => t.say(0), 0],
  ['a message that was removed', (t) => t.say(1, { text: '', removed: { by: 'ana', at: 1 } }), 0],
  ['a reply where the replies are followed', (t) => { t.say(0, { replies: { ...REPLIES, following: true, unread: 1 } }); t.say(1, { parentId: 'm0' }); t.server.unread = 0; t.server.unreadReplies = 1 }, 1],
  ['a reply where they are not', (t) => { t.say(0, { replies: REPLIES }); t.say(1, { parentId: 'm0' }); t.server.unreadReplies = 1 }, 0],
  ['a reply that stands in the channel too', (t) => { t.say(0, { replies: REPLIES }); t.say(1, { parentId: 'm0', alsoInChannel: true }) }, 1]
])('%s', async (_name, prepare, count) => {
  const t = setup()
  prepare(t)
  t.hear(1)
  await t.settle()
  expect(t.shown).toHaveLength(count)
})

it('leads to the replies it is among, and to the channel where it stands in that too', async () => {
  const t = setup()
  t.say(0, { replies: { ...REPLIES, following: true, unread: 1 } })
  t.say(1, { parentId: 'm0' })
  t.say(2, { parentId: 'm0', alsoInChannel: true })
  t.server.unreadReplies = 1
  t.hear(1)
  await t.settle()
  t.hear(2)
  await t.settle()
  expect(t.shown.map((alert) => alert.parentId)).toEqual(['m0', undefined])
})

it('reads no text of a muted channel', async () => {
  const t = setup()
  t.say(1)
  t.server.muted = true
  t.hear(1)
  await t.settle()
  expect(t.request.mock.calls.map(([, method]) => method)).toEqual(['groups.capabilities', 'groups.channels.info'])
})

it('alerts a message once for two windows, and an older or repeated event not at all', async () => {
  const t = setup()
  t.say(1)
  t.say(2)
  t.hear(2, 'w1')
  t.hear(2, 'w2')
  await t.settle()
  t.hear(2, 'w2')
  t.hear(1, 'w1')
  await t.settle()
  expect(t.shown.map((s) => s.window)).toEqual(['w1'])
})

it('makes one alert, for the newest, of what comes in a channel while another message is read', async () => {
  const t = setup()
  const release = t.hold('groups.messages.get')
  for (const n of [1, 2, 3, 4]) {
    t.say(n)
    t.hear(n)
  }
  await release()
  expect(t.shown.map((s) => s.body)).toEqual(['Ana: hello 1', 'Ana: hello 4'])
})

it('alerts a message in the channel also when a reply nobody here follows comes right after it', async () => {
  for (const together of [true, false]) {
    const t = setup()
    t.say(1, { replies: REPLIES })
    t.say(2)
    t.say(3)
    t.say(4, { parentId: 'm1' })
    const release = t.hold('groups.messages.get')
    t.hear(2)
    await t.settle()
    if (together) t.alerts.heard('w1', 'p', { ...wireEvent({ groupId: G, channelId: C }, t.server.messages[2]!, t.server.messages[3]!), known: '2' })
    else for (const n of [3, 4]) t.hear(n)
    await release()
    expect(t.shown.map((s) => s.body)).toEqual(['Ana: hello 2', 'Ana: hello 3'])
  }
})

it.each<[string, (t: ReturnType<typeof setup>) => void]>([
  ['was read on another device', (t) => t.alerts.heard('w1', 'p', { groupId: G, channelId: C, reason: 'read', place: 'p', maxRead: '1' })],
  ['was opened here', (t) => { t.person.viewing = C }],
  ['is of a channel that was muted here', (t) => t.alerts.hush('p', G, C)],
  ['is of a Group whose access ended, as the service says', (t) => t.alerts.hush('p', G)],
  ['is of an account that left', (t) => t.alerts.hush('p')],
  ['was switched off, or its window went to another profile', (t) => { t.person.wants = false }],
  ['was read, as only the Group says yet', (t) => { t.server.unread = 0 }],
  ['is of a channel the Group no longer lists for this person', (t) => { t.server.listed = false }],
  ['is of a Group that refused this device', (t) => t.alerts.heard('w1', 'p', { groupId: G, reason: 'ended', error: 'access_denied' })],
  ['is of a channel this person was taken out of', (t) => t.alerts.heard('w1', 'p', { groupId: G, reason: 'revision', revision: '2', channelsRemoved: [C] })]
])('shows nothing of a message that %s while it was being read', async (_name, happen) => {
  for (const method of ['groups.channels.info', 'groups.messages.get']) {
    const t = setup()
    t.say(1)
    const release = t.hold(method)
    t.hear(1)
    await t.settle()
    happen(t)
    await release()
    expect(t.shown, method).toEqual([])
  }
})

it('says nothing of a message that only changed, and alerts the next one', async () => {
  const t = setup()
  t.say(1, { edited: 1 })
  t.hear(1, 'w1', C, 1)
  await t.settle()
  expect(t.request).not.toHaveBeenCalled()
  t.say(2)
  t.hear(2)
  await t.settle()
  expect(t.shown.map((s) => s.body)).toEqual(['Ana: hello 2'])
})

it('tells the writer of a chosen answer once for each choice, and nobody else', async () => {
  const t = setup()
  const chosen = (version: string, more: object = {}, reply: Partial<GroupMessage> = {}) => ({
    memberId: 'ana',
    answer: { version, state: 'chosen' as const, by: 'ana', at: Date.now(), message: wireMessage({ messageId: 'mine', sequence: '2', memberId: 'me', parentId: 'm1', text: 'the **crane**', ...reply }), ...more }
  })
  const now = async (more: Partial<GroupMessage>, windows = ['w1']) => {
    t.server.messages = []
    t.say(1, more)
    for (const window of windows) t.hear(1, window, C, 9)
    await t.settle()
    return t.shown.splice(0).map(({ body, parentId }) => [body, parentId])
  }
  expect(await now(chosen('v1'), ['w1', 'w2'])).toEqual([['Ana chose your answer: the crane', 'm1']])
  // The question comes again when somebody reacts to it.
  expect(await now(chosen('v1'))).toEqual([])
  expect(await now(chosen('v2', { state: 'changed' }))).toEqual([])
  expect(await now(chosen('v3'))).toEqual([['Ana chose your answer: the crane', 'm1']])
  // Somebody else's answer, my bot's, one I chose myself, and one from before Mousse started.
  expect(await now(chosen('v4', {}, { memberId: 'ana' }))).toEqual([])
  expect(await now(chosen('v5', {}, { botId: 'bot' }))).toEqual([])
  expect(await now(chosen('v6', { by: 'me' }))).toEqual([])
  expect(await now(chosen('v7', { at: Date.now() - 60_000 }))).toEqual([])
  t.server.muted = true
  expect(await now(chosen('v8'))).toEqual([])
})

it('still alerts a message when another channel, Group or profile is muted, and later ones of a channel unmuted again', async () => {
  const t = setup()
  t.say(1)
  const release = t.hold('groups.messages.get')
  t.hear(1)
  t.alerts.hush('p', G, D)
  t.alerts.hush('p', 'd'.repeat(32))
  t.alerts.hush('other')
  await release()
  expect(t.shown).toHaveLength(1)
  t.alerts.hush('p', G, C)
  t.say(2)
  t.hear(2)
  await t.settle()
  expect(t.shown).toHaveLength(2)
})

it('goes on after a read that failed, and does not repeat it', async () => {
  const t = setup()
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  t.say(1, { text: 'secret words' })
  t.request.mockRejectedValueOnce(Object.assign(new Error('secret words'), { code: 'unavailable' }))
  t.hear(1)
  await t.settle()
  expect(t.request).toHaveBeenCalledTimes(1)
  expect(t.shown).toEqual([])
  expect(JSON.stringify(warn.mock.calls)).not.toContain('secret')
  warn.mockRestore()
  t.say(2)
  t.hear(2)
  await t.settle()
  expect(t.shown.map((s) => s.body)).toEqual(['Ana: hello 2'])
})

it.each<[string, (t: ReturnType<typeof setup>) => void]>([
  ['the end of its watch', (t) => t.alerts.heard('w1', 'p', { groupId: G, reason: 'ended', error: 'reset_required' })],
  ['the next watch', (t) => t.alerts.heard('w1', 'p', { groupId: G, reason: 'coverage', channels: [{ channelId: C, place: 'p', head: '2' }] })]
])('alerts again after a server went back to an earlier state, as %s says', async (_name, happen) => {
  const t = setup()
  t.say(5)
  t.hear(5)
  await t.settle()
  happen(t)
  t.server.messages = []
  t.say(3)
  t.hear(3)
  await t.settle()
  expect(t.shown.map((s) => s.body)).toEqual(['Ana: hello 5', 'Ana: hello 3'])
})

it('keeps another person’s text from acting as markup or turning the line around', async () => {
  const t = setup()
  t.say(1, { text: '\u202e<a href="https://example.com">x</a> & y\u0000' })
  t.hear(1)
  await t.settle()
  const { body } = t.shown[0]!
  expect(body).toBe('Ana: <a href="https://example.com">x</a> & y')
  expect(notificationBody(body, 'linux')).toBe('Ana: &lt;a href="https://example.com"&gt;x&lt;/a&gt; &amp; y')
  expect(notificationBody(body, 'win32')).toBe(body)
})
