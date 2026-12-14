/**
 * Thread links in the chat of a bot of another computer. The bot links the threads it starts by their plain ids
 * (`mousse://thread/<id>`), which name threads of its computer; read here they are qualified with that computer, so a
 * click opens the thread there instead of looking for it on this computer. This holds for its messages as the chat is
 * read and as they stream (`bots.message`), and for its reply as it is written (`bots.reply`). The owner's own messages
 * keep their links: a link the person here wrote names a thread of this computer; so does a message a thread of another
 * computer sent the bot. A link that names its computer keeps it. The two-computer path is `tests/netEngine/checks/botRouter.test.ts`; how the link opens is
 * `tests/renderer/threadLinks.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest'
import { qualifyBotResult } from '../../../../src/mms/bridge/routed/botIds'
import { AttachedBots } from '../../../../src/mms/bridge/routed/attachedBots'
import { RemoteBotChats } from '../../../../src/mms/bridge/routed/RemoteBotChats'
import type { NodeId } from '../../../../src/shared/net'
import { qualifyId } from '../../../../src/shared/threadRef'
import { botMessageRowId, botMessageRowText } from '../../../../src/shared/bots/personal/botMessages'

const PC = 'nod_00000000000000000000000001'
const SELF = 'nod_00000000000000000000000009'
const THIRD = 'nod_00000000000000000000000004'
const link = (id: string) => `mousse://thread/${id}`
const message = (author: 'bot' | 'owner', text: string) => ({ seq: 1, id: 'bm_1', at: '2026-12-14T09:00:00.000Z', author, kind: 'text', text, chips: [] })

describe('a thread link in a message of a bot of another computer', () => {
  // Who wrote it, the link as stored on the bot's computer, and as this computer reads it.
  it.each([
    ['the bot, a thread it started', 'bot', link('t-plan'), link(`${PC}:t-plan`)],
    ['the bot, as a Markdown link', 'bot', `[the plan](${link('t-plan')})`, `[the plan](${link(`${PC}:t-plan`)})`],
    ['the bot, a thread of this computer named by it', 'bot', link(`${SELF}:t-here`), link(`${SELF}:t-here`)],
    ['the bot, a thread of a third computer', 'bot', link(`${THIRD}:t-far`), link(`${THIRD}:t-far`)],
    ['the bot, an address that names no thread', 'bot', link('abc:def'), link('abc:def')],
    ['the owner, a thread of this computer', 'owner', link('t-mine'), link('t-mine')]
  ] as const)('written by %s', (_case, author, stored, read) => {
    const page = qualifyBotResult(PC, { messages: [message(author, `See ${stored}.`)] }, { self: SELF }) as { messages: Array<{ text: string }> }
    expect(page.messages[0]!.text).toBe(`See ${read}.`)
    // A message on its own (a stream record, a send's result) the same.
    expect((qualifyBotResult(PC, message(author, `See ${stored}.`), { self: SELF }) as { text: string }).text).toBe(`See ${read}.`)
  })

  // A message a thread or another bot sent the bot shows in the bot's chat as the bot's: its links name threads of the
  // sender's computer. Another bot's (`botMessageRowText`) may run anywhere: its links stay as written.
  it.each([
    ['a thread of the bot’s computer', { fromThread: { threadId: 't-work' } }, `See ${link(`${PC}:t-plan`)}.`],
    ['a thread of another computer', { fromThread: { threadId: `${SELF}:t-mine` } }, `See ${link('t-plan')}.`],
    ['another bot', { id: botMessageRowId('b_other', '0b6c2f0e-3d1a-4c55-9a7e-5f1d2b3c4d5e'), text: botMessageRowText('Scout', `See ${link('t-plan')}.`) }, botMessageRowText('Scout', `See ${link('t-plan')}.`)]
  ])('a message %s sent the bot', (_case, over, read) => {
    const out = qualifyBotResult(PC, { ...message('bot', `See ${link('t-plan')}.`), ...over }, { self: SELF }) as { text: string }
    expect(out.text).toBe(read)
  })

  it('keeps where the plain text of its cards starts at the end of its words', () => {
    const said = `Started [Fix](${link('t-fix')}).`
    const out = qualifyBotResult(PC, { ...message('bot', `${said}\n\nFlat A · Flat B ${link('t-card')}`), plainFrom: said.length }) as { text: string; plainFrom: number }
    expect(out.text.slice(0, out.plainFrom)).toBe(`Started [Fix](${link(`${PC}:t-fix`)}).`)
    expect(out.text.slice(out.plainFrom)).toBe(`\n\nFlat A · Flat B ${link(`${PC}:t-card`)}`)
  })

  it('leaves the links in a bot’s other text alone', () => {
    const out = qualifyBotResult(PC, { bot: { id: 'keeper', description: `Keeps ${link('t-plan')}` } }) as { bot: { description: string } }
    expect(out.bot.description).toBe(`Keeps ${link('t-plan')}`)
  })
})

describe('a thread link in the chat of a bot of another computer, as it streams to the windows', () => {
  const node = PC as NodeId
  const BOT = 'b_pip'

  async function shown() {
    let update: ((value: { kind: 'event'; type: string; data: unknown }) => void) | undefined
    let delta: ((type: string, data: unknown) => void) | undefined
    const hub = {
      attach: vi.fn(async (_ref: unknown, onUpdate: typeof update, _error: unknown, _options: unknown, onDelta: typeof delta) => {
        update = onUpdate
        delta = onDelta
        return { descriptor: {}, close: () => undefined }
      }),
      dropCopy: vi.fn(async () => true)
    }
    const chats = new RemoteBotChats({
      hub: hub as never,
      client: { callBot: vi.fn() } as never,
      store: { replaceChat: () => [], putMessage: () => [], messages: () => [] } as never,
      openable: () => true,
      lost: () => undefined,
      online: () => true,
      resetStreamCopies: () => undefined,
      safely: (_what, work) => work()
    })
    const emitted: Array<[string, Record<string, unknown>]> = []
    const attached = new AttachedBots({ chats, openable: () => true, onChange: () => () => undefined, emit: (type, data) => emitted.push([type, data]) })
    await attached.focus('window-1', node, BOT)
    return { emitted, record: (data: unknown) => update!({ kind: 'event', type: 'bots.message', data }), note: (type: string, data: unknown) => delta!(type, data) }
  }

  it('names the bot’s links by its computer, in a new message and in its reply as it is written', async () => {
    const v = await shown()
    v.record({ botId: BOT, message: message('bot', `Started ${link('t-plan')}.`) })
    v.note('bots.reply', { botId: BOT, messageId: 'm1', role: 'assistant', text: `Started ${link('t-plan')}`, added: false })
    const told = v.emitted.filter(([type]) => type === 'bots.message' || type === 'bots.reply')
    expect(told.map(([type, data]) => [type, data.botId, type === 'bots.reply' ? data.text : (data.message as { text: string }).text])).toEqual([
      ['bots.message', qualifyId(node, BOT), `Started ${link(`${PC}:t-plan`)}.`],
      ['bots.reply', qualifyId(node, BOT), `Started ${link(`${PC}:t-plan`)}`]
    ])
  })
})
