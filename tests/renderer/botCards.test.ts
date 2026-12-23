// @vitest-environment jsdom
/**
 * Cards on a bot's message (#1123), in the chat the owner uses: facts drawn as the same key-value card a reply's list of
 * bold keys is, a checklist, progress and a gallery of pictures (once, in the card, with the chat's preview), each from
 * the app's own components with the bot's words as text; a layout of the bot's own HTML in its own frame (what is let
 * into it: bot-html-card-electron.test.ts); a message from a service with no cards shows its text; and Mousse's line about
 * settings the bot changed: one, several, many, its Undo, one that fails, and where there is none.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import type { BotChatCard, BotChatMessage } from '../../src/shared/bots/personal/chat'
import { plainCards } from '../../src/shared/bots/personal/cards'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { resetBotFileImages } = await import('../../src/renderer/components/bots/BotImages')
const { useAppStore } = await import('../../src/renderer/stores/appStore')
const { useInboxStore } = await import('../../src/renderer/components/automations/inbox/inboxStore')

const shop = summary('shop', { name: 'Shopper' })

let root: Root
let host: HTMLElement
let fake: FakeBots
let readAsset: ReturnType<typeof vi.fn>
let blobs = 0
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const transcript = () => host.querySelector<HTMLElement>('.chat-transcript')!
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const bubbleOf = (id: string) => transcript().querySelector<HTMLElement>(`[data-message-id="${id}"] .bot-bubble`)!
/** A key-value card's rows, as label and value text. */
const rowsOf = (card: Element) => [...card.querySelectorAll('dt')].map((label) => [label.textContent, label.nextElementSibling?.textContent])

/** A message with cards as the service sends it: its words, then the cards as text from `plainFrom`. */
function carded(seq: number, words: string, cards: BotChatCard[], over: Partial<BotChatMessage> = {}): BotChatMessage {
  const plain = plainCards(cards)
  return message(seq, { id: `c${seq}`, text: words ? `${words}\n\n${plain}` : plain, plainFrom: words.length, cards, ...over })
}

async function open(rows: BotChatMessage[]) {
  fake.bots = [shop]
  fake.chats.shop = rows
  await act(async () => useChatsStore.getState().activate('p1'))
  await act(async () => root.render(createElement(ChatWorkspace)))
  await act(async () => useChatsStore.getState().openBot(shop.id))
  await settle()
}

beforeEach(() => {
  fake = fakeBots()
  blobs = 0
  readAsset = vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]), mimeType: 'image/png', size: 3 }))
  installPreload(fake, { fs: { readAsset } })
  URL.createObjectURL = vi.fn(() => `blob:image-${++blobs}`)
  URL.revokeObjectURL = vi.fn()
  resetBotFileImages()
  setBotsClient(fake.client)
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setBotsClient(null)
  useChatsStore.setState(chatsInitial)
  useBotsStore.setState(botsInitial)
})

describe('cards in the bot chat', () => {
  it('draws facts as a key-value card, with only links, bold and code drawn', async () => {
    await open([
      carded(2, 'Here it is.', [{ type: 'facts', title: 'Roborock Q7', rows: [{ label: 'Suction', value: '**8,000 Pa**' }, { label: 'Note', value: '<img src=x onerror="alert(1)"> `x` [shop](https://example.com)' }] }])
    ])
    const fromCard = bubbleOf('c2').querySelector('dl')!
    expect(fromCard.getAttribute('aria-label')).toBe('Roborock Q7')
    expect(rowsOf(fromCard)).toEqual([['Suction', '8,000 Pa'], ['Note', '<img src=x onerror="alert(1)"> x shop']])
    expect(fromCard.querySelector('strong')?.textContent).toBe('8,000 Pa')
    expect(fromCard.querySelector('code')?.textContent).toBe('x')
    expect(fromCard.querySelector('a')?.getAttribute('href')).toBe('https://example.com')
    // The bot's markup is text, never an element.
    expect(fromCard.querySelector('img')).toBeNull()
    // The words stop where the plain copy starts: the card is not said twice.
    expect(bubbleOf('c2').textContent).toContain('Here it is.')
    expect(bubbleOf('c2').textContent).not.toContain('Suction: ')
  })

  it("draws a bot's own layout under the words, on a page apart that is given none of the bot's source", async () => {
    await open([carded(2, 'Here it is.', [{ type: 'html', title: 'Rome', html: '<h2>Saturday</h2>' }])])
    const card = bubbleOf('c2').querySelector('.bot-html')!
    expect(card.getAttribute('aria-label')).toBe('Rome')
    const page = card.querySelector('iframe')!
    expect(page.getAttribute('sandbox')).toBe('allow-scripts')
    expect(page.srcdoc).not.toContain('Saturday')
    // The words stop where the plain copy starts: the card is not said twice.
    expect(bubbleOf('c2').textContent).toMatch(/^Here it is\.Rome(?!Rome)/)
    expect(bubbleOf('c2').textContent).not.toContain('Saturday')
  })

  it('a message from a service with no cards shows all its text', async () => {
    const plain = 'Here it is.\n\nRoborock Q7\nSuction: 8,000 Pa'
    await open([message(1, { id: 'old', text: plain })])
    expect(bubbleOf('old').querySelector('dl')).toBeNull()
    expect(bubbleOf('old').textContent).toContain('Suction: 8,000 Pa')
  })

  describe('settings the bot changed (Mousse\'s line)', () => {
    const change = (name: string, from = 'on', to = 'off') => ({ name, from, to })
    const settings = (seq: number, card: Partial<Extract<BotChatCard, { type: 'settings' }>>) => carded(seq, '', [{ type: 'settings', changes: [change('Render math')], undo: true, ...card }], { kind: 'notice', systemLine: true })
    const line = (id: string) => transcript().querySelector<HTMLElement>(`.bot-settings-line[data-message-id="${id}"]`)!
    const button = (id: string, name: string) => [...line(id).querySelectorAll('button')].find((each) => each.textContent === name)
    const press = async (id: string, name: string) => { await act(async () => button(id, name)!.click()); await settle() }

    it('is a quiet line, no bubble, with what it was and is now, and Undo', async () => {
      await open([settings(2, {})])
      expect(line('c2').textContent).toBe('Render math: on → off · Undo')
      expect([line('c2').getAttribute('role'), line('c2').getAttribute('aria-label')]).toEqual(['note', 'Settings changed'])
      expect(transcript().querySelector('.bot-bubble')).toBeNull()
    })

    it('goes back with one press, and says so in place of Undo', async () => {
      await open([settings(2, {})])
      await press('c2', 'Undo')
      expect(fake.client.undoSettings).toHaveBeenCalledExactlyOnceWith('shop', 'c2')
      expect(line('c2').textContent).toBe('Render math: on → off · Undone')
      expect(line('c2').querySelector('[role="status"]')?.textContent).toBe('Undone')
    })

    it('says what Undo left alone', async () => {
      const two = [change('Render math'), change('Reply previews')]
      await open([settings(2, { changes: two, undo: undefined, undone: true, left: ['Reply previews'] }), settings(3, { undo: undefined, undone: true, left: ['Render math'] })])
      expect(line('c2').querySelector('[role="status"]')?.textContent).toBe('Undone, except what changed since: Reply previews')
      expect(line('c3').textContent).toBe('Render math: on → off · Not undone: changed since')
    })

    it('keeps Undo when it could not go back, and the chat says why', async () => {
      await open([settings(2, {})])
      vi.mocked(fake.client.undoSettings).mockRejectedValueOnce(new Error('Stop the meeting recording first.'))
      await press('c2', 'Undo')
      expect(host.textContent).toContain('Stop the meeting recording first.')
      expect(button('c2', 'Undo')?.disabled).toBe(false)
    })

    it('has a row for each of several, the rest of many behind one press, and one Undo for all', async () => {
      const names = (count: number) => Array.from({ length: count }, (_, index) => change(`Setting ${index + 1}`))
      await open([settings(2, { changes: names(4) }), settings(3, { changes: names(12) })])
      const rows = (id: string) => [...line(id).querySelectorAll('p')].map((row) => row.textContent)
      expect(rows('c2')).toEqual(['Setting 1: on → off', 'Setting 2: on → off', 'Setting 3: on → off', 'Setting 4: on → off', 'Undo'])
      expect(rows('c3')).toEqual(['Setting 1: on → off', 'Setting 2: on → off', 'Setting 3: on → off', '9 more · Undo'])
      await press('c3', '9 more')
      expect(rows('c3')).toHaveLength(13)
      expect(rows('c3').at(-1)).toBe('Undo')
    })

    it('has no Undo where nothing can be put back: a bot moved from another computer, or one whose computer is away', async () => {
      await open([settings(2, { undo: undefined }), settings(3, { undo: undefined, changes: [change('A'), change('B')] })])
      expect(line('c2').textContent).toBe('Render math: on → off')
      expect(line('c3').querySelectorAll('p')).toHaveLength(2)
      await act(async () => useBotsStore.setState({ bots: [{ ...shop, lives: { node: 'n1', computer: 'Laptop', offline: true } as never }] }))
      fake.chats.shop = [settings(4, {})]
      await act(async () => useBotsStore.getState().loadChat('shop'))
      await settle()
      expect(line('c4').textContent).toBe('Render math: on → off')
    })
  })
})
