import { describe, expect, it } from 'vitest'
import { browserSessionOf, browserThreadRefusal, nativeTabName, pickedElementText, webAddress } from '../src/shared/nativeBrowser'
import { dispatchMethod, type HandlerContext } from '../src/mms/protocol/handlers'

describe('the address bar', () => {
  it.each([
    ['https://example.com/a?b', 'https://example.com/a?b'],
    ['example.com', 'https://example.com'],
    ['localhost:5173/x', 'http://localhost:5173/x'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['  http://example.com  ', 'http://example.com'],
    ['file:///etc/hosts', null],
    ['javascript:alert(1)', null],
    ['data:text/html,x', null],
    ['about:blank', null],
    ['chrome://settings', null],
    ['two words', null],
    ['intranet', null],
    ['', null]
  ])('reads %j as %j', (input, expected) => {
    expect(webAddress(input)).toBe(expected)
  })
})

describe("a tab's short name", () => {
  it.each([
    ['(3) Fix the login page by ana · Pull Request #12 · acme/shop · GitHub', 'https://github.com/acme/shop/pull/12', 'Fix the login page by ana'],
    ['GitHub - acme/shop: A shop', 'https://github.com/acme/shop', 'acme/shop: A shop'],
    ['Rust (programming language) - Wikipedia', 'https://en.wikipedia.org/wiki/Rust', 'Rust (programming language)'],
    ['Inbox | Example Mail', 'https://mail.example.com/', 'Inbox'],
    ['Well-known words', 'https://example.com/', 'Well-known words'],
    ['Example', 'https://example.com/', 'Example'],
    ['(12)', 'https://example.com/', '(12)'],
    ['', 'https://www.example.com/a', 'example.com'],
    ['', '', 'New tab']
  ])('%j at %s is %j', (title, url, expected) => {
    expect(nativeTabName({ title, url })).toBe(expected)
  })
})

it('names a picked element in one line, whatever the page put in it', () => {
  const text = pickedElementText({ tag: 'button', selector: '#buy', text: 'Buy\n\n  now ' + 'x'.repeat(400) }, 'https://shop.example/a')
  expect(text).toMatch(/^The `button` element “Buy now x+…” on https:\/\/shop\.example\/a \(selector `#buy`\)/)
  expect(text).not.toContain('\n')
  expect(text.length).toBeLessThan(400)
})

describe('which threads have a browser here', () => {
  it.each([
    [{ id: 't' }, null],
    [{ id: 'nod_x:t' }, /another computer/],
    [{ id: 't', node: 'nod_x' }, /another computer/],
    [{ id: 't', runsOn: { node: 'nod_x' } }, /another computer/],
    [{ id: 't', botOwned: true as const }, /not on this computer/],
    [{ id: 't', botOwned: true as const, ownerBot: { botId: 'b' } }, null],
    [{ id: 't', startedByBot: { botId: 'b' } } as never, null],
    [{ id: 't', archivedAt: '2026-01-01' }, /archived/]
  ])('%j', (thread, expected) => {
    const refusal = browserThreadRefusal(thread)
    if (expected === null) expect(refusal).toBeNull()
    else expect(refusal).toMatch(expected)
  })
})

describe('whose session a thread browses in', () => {
  it.each([
    [{ id: 't' }, { kind: 'thread' }],
    [{ id: 't', startedByBot: { botId: 'bot-a' } } as never, { kind: 'thread' }],
    [{ id: 't', botOwned: true as const, ownerBot: { botId: 'bot-a' } }, { kind: 'bot', botId: 'bot-a' }]
  ])('%j', (thread, session) => {
    expect(browserSessionOf(thread)).toEqual(session)
  })
})

describe('the bot a thread belongs to, as the service tells a window', () => {
  const thread = { id: 'bot-home', name: 'Home', botOwned: true, createdAt: '', updatedAt: '' }
  const mms = {
    threads: { lifecycleStore: { get: () => undefined }, getThread: (id: string) => (id === thread.id ? thread : undefined) },
    personalBots: { liveBotOfThread: (id: string) => (id === thread.id ? 'bot-a' : undefined) }
  } as unknown as HandlerContext['mms']
  const ask = (connection: Partial<NonNullable<HandlerContext['connection']>>) =>
    dispatchMethod({ mms, globalSequence: () => 0, connection: { capabilities: new Set(), ...connection } as HandlerContext['connection'] }, 'threads.get', { threadId: thread.id })

  it.each([
    ['a window on this computer', { clientType: 'gui' as const }, { botId: 'bot-a' }],
    ['a window of another computer', { clientType: 'gui' as const, bridgeCaller: {} as never }, undefined],
    ['the CLI', { clientType: 'cli' as const }, undefined]
  ])('%s', async (_who, connection, ownerBot) => {
    const answer = await ask(connection) as { thread: { id: string }; ownerBot?: unknown }
    expect(answer.thread.id).toBe(thread.id)
    expect(answer.ownerBot).toEqual(ownerBot)
  })
})
