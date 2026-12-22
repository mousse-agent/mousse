import { afterEach, describe, expect, it } from 'vitest'
import { createBotJournal } from '../../../src/mms/bots/memory/capture'
import { foldChatSummary } from '../../../src/mms/bots/memory/chatSummary'
import { createBotContextProvider } from '../../../src/mms/bots/memory/contextPack'
import { saveBotItem } from '../../../src/mms/bots/memory/items'
import { hideSecrets } from '../../../src/mms/bots/memory/guard'
import { disposeFixtures, memoryFixture } from './memoryFixture'

/**
 * A password the owner gives is kept apart from the entry's text (docs/bot-memory.md): nothing sent with every turn
 * says it, `memory_read` with the entry's ref does, and Forget takes it out of the chat too.
 */

afterEach(disposeFixtures)

const VALUE = 'sunshine rain'
const TOLD = `The Wi-Fi password is ${VALUE}. Please remember it.`
const HIDDEN = 'The Wi-Fi password is [hidden: memory_read m1 shows it]. Please remember it.'
const ok = <T extends object>(value: T): Exclude<T, { error: unknown }> => {
  if ('error' in value) throw new Error(JSON.stringify(value))
  return value as Exclude<T, { error: unknown }>
}

function setup() {
  const fx = memoryFixture()
  const journal = createBotJournal({ store: fx.store, readThread: () => ({ messages: [] }), listThreads: () => [] })
  const told = fx.message({ botId: 'ada', id: 'o1', author: 'owner', text: TOLD, activationId: 'a1' })
  const save = (text: string, more: { secret?: string; replaces?: string; merges?: string[]; lane?: 'chat' | 'run' | 'owner_ui' } = {}) =>
    fx.store.save('ada', { lane: 'chat', kind: 'owner', text, activationId: 'a1', ...more })
  const secret = (ref: string) => ok(fx.store.read('ada', { ref, secrets: true })).rows.at(-1)!.secret
  return { fx, packs: createBotContextProvider({ store: fx.store, journal }), told, save, secret }
}

describe('a password kept with a memory entry', () => {
  it('is in no pack, list, search hit, history row or digest; memory_read of the entry gives it', async () => {
    const { fx, packs, told, save, secret } = setup()
    ok(save('Wi-Fi password', { secret: VALUE }))
    fx.message({ botId: 'ada', id: 'b1', author: 'bot', text: `It is ${VALUE}`, activationId: 'a2' })
    const { store } = fx
    const seen = [
      await packs.chatPreamble({ botId: 'ada', activationId: 'a3' }),
      await packs.runPreamble({ botId: 'ada', activationId: 'a4', input: 'Join the Wi-Fi.' }),
      JSON.stringify(store.list('ada', true)),
      ...['', 'password', 'sunshine'].map((query) => JSON.stringify(store.search('ada', { query }))),
      ...store.journal('ada').map((row) => JSON.stringify(ok(store.read('ada', { ref: `j${row.seq}`, secrets: true })))),
      JSON.stringify(store.read('ada', { activationId: 'a1' })),
      JSON.stringify(store.read('ada', { ref: 'm1' })),
      JSON.stringify(store.digestRows('ada', { fromSeq: 0, throughSeq: store.lastSeq('ada') })),
      foldChatSummary(store.windowRows('ada', 0), undefined, 'UTC', store.now()).text
    ]
    for (const text of seen) expect(text).not.toContain('sunshine')
    expect(seen[0]).toContain('] Wi-Fi password [hidden: memory_read m1 shows it]')
    expect(seen[1]).toContain('] Wi-Fi password [hidden: memory_read m1 shows it]')
    expect(seen[0]).toContain(HIDDEN)
    expect(ok(store.read('ada', { ref: `j${told}`, before: 0, after: 0 })).rows[0]!.text).toBe(HIDDEN)
    expect(secret('m1')).toBe(VALUE)
  })

  it('hides it in a summary written before it was saved', async () => {
    const { fx, packs, save } = setup()
    fx.store.write(() => fx.store.setState('ada', 'chat_summary', foldChatSummary(fx.store.windowRows('ada', 0), undefined, 'UTC', fx.store.now())))
    fx.store.write(() => fx.store.setState('ada', 'window_start_seq', fx.store.lastSeq('ada') + 1))
    expect(await packs.chatPreamble({ botId: 'ada', activationId: 'a2' })).toContain(VALUE)
    ok(save('Wi-Fi password', { secret: VALUE }))
    for (const pack of [await packs.chatPreamble({ botId: 'ada', activationId: 'a3' }), await packs.runPreamble({ botId: 'ada', activationId: 'a4', input: 'x' })])
      expect(pack).not.toContain('sunshine')
  })

  it.each([
    ['Router. password: blue moon', undefined, 'Router. password', 'blue moon'],
    ['Deploy key sk-abcdefghijklmnopqrstuvwx for staging', undefined, 'Deploy key for staging', 'sk-abcdefghijklmnopqrstuvwx'],
    [`The Wi-Fi password is "${VALUE}", upstairs too`, VALUE, 'The Wi-Fi password is , upstairs too', VALUE],
    ['Server key', '-----BEGIN KEY-----\nab\n  cd\n-----END KEY-----', 'Server key', '-----BEGIN KEY-----\nab\n  cd\n-----END KEY-----']
  ])('takes it out of the text: %s', (text, given, kept, value) => {
    const { fx, save, secret } = setup()
    ok(save(text, given ? { secret: given } : {}))
    expect(fx.store.list('ada').entries[0]).toMatchObject({ text: kept, secret: true })
    expect(secret('m1')).toBe(value)
  })

  it('stays with an entry that is reworded or combined, changes with a new one, and is never the mark that hides it', () => {
    const { fx, save, secret } = setup()
    ok(save('Wi-Fi password', { secret: VALUE }))
    ok(save('Wi-Fi password, upstairs too [hidden: memory_read m1 shows it]', { replaces: 'm1' }))
    expect(fx.store.list('ada').entries.map((entry) => entry.text)).toEqual(['Wi-Fi password, upstairs too'])
    expect(secret('m1')).toBe(VALUE)
    ok(save('Wi-Fi password at home', { replaces: 'm1v2', secret: '[hidden: memory_read m1 shows it]' }))
    expect(secret('m1')).toBe(VALUE)
    ok(save('Wi-Fi password at home', { replaces: 'm1v3', secret: 'moonlight' }))
    expect(secret('m1')).toBe('moonlight')
    ok(save('Router is in the hall'))
    ok(save('Router in the hall, Wi-Fi password', { merges: ['m1v4', 'm2'] }))
    expect(secret('m3')).toBe('moonlight')
    ok(save('Alarm code', { secret: '4471' }))
    expect(save('Home codes', { merges: ['m3', 'm4'] })).toEqual({ error: 'refused', reason: 'm3 and m4 keep different passwords, and an entry keeps one. Leave them apart.' })
    expect(save(' ', { secret: 'x' })).toEqual({ error: 'refused', reason: 'Say in text what it is for.' })
  })

  it('the same words with another password are another entry', () => {
    const { fx, save, secret } = setup()
    ok(save('Wi-Fi password', { secret: VALUE }))
    expect(ok(save('Wi-Fi password', { secret: VALUE })).id).toBe('m1')
    expect(ok(save('Wi-Fi password', { secret: 'moonlight' })).id).toBe('m2')
    expect(fx.store.tidyDuplicates('ada')).toBe(0)
    expect([secret('m1'), secret('m2')]).toEqual([VALUE, 'moonlight'])
  })

  it('an open item and another entry that say it name the entry instead', () => {
    const { fx, save } = setup()
    ok(save('Wi-Fi password', { secret: VALUE }))
    const saved = saveBotItem(fx.store, 'ada', { text: `Join the TV with ${VALUE}`, lane: 'chat', activationId: 'a1' })
    expect(saved).toMatchObject({ item: { text: 'Join the TV with [hidden: memory_read m1 shows it]' } })
    ok(save(`Guests also use ${VALUE}`))
    expect(fx.store.list('ada').entries.at(-1)!.text).toBe('Guests also use [hidden: memory_read m1 shows it]')
  })

  it('Forget removes it from memory and cuts it out of the chat, leaving the rest of each message', async () => {
    const { fx, packs, told, save } = setup()
    ok(save('Home network', { secret: VALUE }))
    fx.message({ botId: 'ada', id: 'b1', author: 'bot', text: `It is ${VALUE}`, activationId: 'a2' })
    const result = ok(fx.store.forget('ada', { id: 'm1', by: 'chat' }))
    expect(result.redacted).toContain(`j${told}`)
    const text = (id: string) => (fx.db.statement('SELECT text FROM bot_messages WHERE id = ?').get(id) as { text: string }).text
    expect(text('o1')).toBe('The Wi-Fi password is [removed at your request]. Please remember it.')
    expect(text('b1')).toBe('It is [removed at your request]')
    expect(JSON.stringify([fx.store.journal('ada'), fx.store.allVersions('ada')])).not.toContain('sunshine')
    expect(await packs.chatPreamble({ botId: 'ada', activationId: 'a3' })).not.toContain('sunshine')
  })

  it('a notice turn that read it ends the notices\' conversation, and no other', () => {
    const { fx } = setup()
    const set = () => fx.store.write(() => { for (const key of ['chat_epoch', 'chat_epoch:notices']) fx.store.setState('ada', key, { id: 'e', ran: [key === 'chat_epoch' ? 'a1' : 'n1'] }) })
    const held = () => ['chat_epoch', 'chat_epoch:notices'].map((key) => fx.store.getState('ada', key) !== undefined)
    set()
    fx.store.endNoticesConversation('ada', 'a1')
    expect(held()).toEqual([true, true])
    fx.store.endNoticesConversation('ada', 'n1')
    expect(held()).toEqual([true, false])
  })
})

it('a value is hidden as a whole word, however it is spelled, and not when too short to look for', () => {
  const hide = (text: string, value: string) => hideSecrets(text, [{ value, mark: '#' }])
  expect(hide('PIN 4471, order 44712, 4471.', '4471')).toBe('PIN #, order 44712, #.')
  expect(hide('a$b(c)[d]\\e/f-g then', 'a$b(c)[d]\\e/f-g')).toBe('# then')
  expect(hide('пароль: солнце, солнцеворот', 'солнце')).toBe('пароль: #, солнцеворот')
  expect(hide('!!go!! x!!go!!', '!!go!!')).toBe('# x#')
  expect(hide('the cat sat', 'cat')).toBe('the cat sat')
})
