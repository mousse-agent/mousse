import { expect, it, vi } from 'vitest'
import { GroupAlerts, notificationBody } from '../src/main/notifications/groupAlerts'

/**
 * What decides whether a Group message is alerted: who wrote it, mute, how far it was read (here or on another device),
 * what is on screen, the person's setting, access that ends, the order of events, and reads that fail.
 */
const G = 'a'.repeat(32), C = 'b'.repeat(32), D = 'c'.repeat(32)
type Message = { messageId: string; sequence: string; memberId: string; text: string; botId?: string }

function setup() {
  const server = {
    capabilities: ['groups.history', 'groups.messages.meta'],
    muted: false,
    unread: 1,
    maxRead: undefined as string | undefined,
    listed: true,
    messages: [] as Message[]
  }
  const person = { wants: true, viewing: '' }
  const gate = { method: '', wait: Promise.resolve() as Promise<unknown> }
  const request = vi.fn(async (_window: string, method: string, params: object): Promise<unknown> => {
    if (method === gate.method) await gate.wait
    if (method === 'groups.capabilities') return { capabilities: server.capabilities }
    if (method === 'groups.channels.info') return { name: 'general', muted: server.muted, unread: server.unread }
    if (method === 'groups.history') {
      const before = BigInt((params as { before: string }).before)
      return { maxRead: server.maxRead, messages: server.messages.filter((m) => BigInt(m.sequence) < before) }
    }
    if (method === 'groups.info')
      return { name: 'Design', myMemberId: 'me', channels: server.listed ? [C, D].map((channelId) => ({ channelId, unread: server.unread, maxRead: server.maxRead })) : [], members: [{ memberId: 'me', name: 'Me' }, { memberId: 'ana', name: 'Ana' }], bots: [{ botId: 'bot', name: 'Helper' }] }
    throw new Error('unexpected ' + method)
  })
  const shown: { window: string; title: string; body: string; channelId: string }[] = []
  const alerts = new GroupAlerts<string>({
    request,
    wanted: () => person.wants,
    viewing: (_profile, _group, channelId) => person.viewing === channelId,
    show: (window, _profile, { title, body, channelId }) => void shown.push({ window, title, body, channelId })
  })
  const say = (sequence: number, more: Partial<Message> = {}) =>
    void server.messages.push({ messageId: 'm' + sequence, sequence: String(sequence), memberId: 'ana', text: 'hello ' + sequence, ...more })
  const hear = (sequence: number, window = 'w1', channelId = C) =>
    alerts.heard(window, 'p', { groupId: G, channelId, reason: 'message', head: String(sequence) })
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
  ['a client that cannot tell a bot from its owner', (t) => { t.say(1); t.server.capabilities = ['groups.history'] }, 0]
])('%s', async (_name, prepare, count) => {
  const t = setup()
  prepare(t)
  t.hear(1)
  await t.settle()
  expect(t.shown).toHaveLength(count)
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
  const release = t.hold('groups.history')
  for (const n of [1, 2, 3, 4]) {
    t.say(n)
    t.hear(n)
  }
  await release()
  expect(t.shown.map((s) => s.body)).toEqual(['Ana: hello 1', 'Ana: hello 4'])
})

it.each<[string, (t: ReturnType<typeof setup>) => void]>([
  ['was read on another device', (t) => t.alerts.heard('w1', 'p', { groupId: G, channelId: C, reason: 'read', maxRead: '1' })],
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
  for (const method of ['groups.channels.info', 'groups.history']) {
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

it('says nothing of the messages a channel had when its watch began, and alerts the next one', async () => {
  const t = setup()
  t.say(1)
  t.alerts.heard('w1', 'p', { groupId: G, channelId: C, reason: 'message', head: '1', begins: true })
  await t.settle()
  expect(t.request).not.toHaveBeenCalled()
  t.say(2)
  t.hear(2)
  await t.settle()
  expect(t.shown.map((s) => s.body)).toEqual(['Ana: hello 2'])
})

it('still alerts a message when another channel, Group or profile is muted, and later ones of a channel unmuted again', async () => {
  const t = setup()
  t.say(1)
  const release = t.hold('groups.history')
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

it('alerts the message that waited, not the later one a new watch of its channel began at', async () => {
  const t = setup()
  t.say(1)
  const release = t.hold('groups.history')
  t.hear(1, 'w1', D)
  t.hear(1)
  t.say(2)
  t.alerts.heard('w1', 'p', { groupId: G, channelId: C, reason: 'message', head: '2', begins: true })
  await release()
  expect(t.shown.map((s) => [s.channelId, s.body])).toEqual([[D, 'Ana: hello 1'], [C, 'Ana: hello 1']])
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

it('alerts again after a server went back to an earlier state', async () => {
  const t = setup()
  t.say(5)
  t.hear(5)
  await t.settle()
  t.alerts.heard('w1', 'p', { groupId: G, reason: 'ended', error: 'reset_required' })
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
