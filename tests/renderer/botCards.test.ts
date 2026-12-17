// @vitest-environment jsdom
/**
 * Cards on a bot's message (#1123), in the chat the owner uses: facts drawn as the same key-value card a reply's list of
 * bold keys is, a checklist, progress and a gallery of pictures (once, in the card, with the chat's preview), each from
 * the app's own components with the bot's words as text; and a message from a service with no cards shows its text.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import type { BotChatCard, BotChatMessage, BotDetail } from '../../src/shared/bots/personal/chat'
import { plainCards } from '../../src/shared/bots/personal/cards'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { resetBotFileImages } = await import('../../src/renderer/components/bots/BotImages')
const { resetCancels, UNDO_MS } = await import('../../src/renderer/components/bots/reminderRows')

const FOLDER = '/home/me/.mousse/bots/files/shop/images/2026-11-14'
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

  it('draws a checklist with where each item stands, and progress as a bar with its count', async () => {
    await open([
      carded(1, '', [
        { type: 'checklist', title: 'Steps', items: [{ text: 'Find prices', state: 'done' }, { text: 'Read reviews', state: 'doing' }, { text: 'Order', state: 'todo' }, { text: 'Coupon', state: 'skipped' }] },
        { type: 'progress', label: 'Shops checked', done: 3, total: 5, note: 'Two left.' }
      ])
    ])
    const checklist = bubbleOf('c1').querySelector('[aria-label="Steps"]')!
    expect([...checklist.querySelectorAll('li')].map((item) => item.textContent)).toEqual(['Done: Find prices', 'In progress: Read reviews', 'To do: Order', 'Skipped: Coupon'])
    const bar = bubbleOf('c1').querySelector('[role="progressbar"]')!
    expect([bar.getAttribute('aria-valuenow'), bar.getAttribute('aria-valuemax')]).toEqual(['3', '5'])
    expect(bubbleOf('c1').textContent).toContain('3 of 5')
    expect(bubbleOf('c1').textContent).toContain('Two left.')
  })

  it('shows a gallery\'s pictures once, in the card, opening the chat\'s preview; the same files are not shown again above the words', async () => {
    const files = [{ path: `${FOLDER}/a.png`, name: 'a.png', caption: 'Flat A' }, { path: `${FOLDER}/b.png`, name: 'b.png' }]
    await open([carded(1, 'Two flats.', [{ type: 'gallery', title: 'Flats', files }], { attachments: files.map((file) => ({ name: file.name, path: file.path })) })])
    const gallery = bubbleOf('c1').querySelector('[aria-label="Flats"]')!
    expect([...gallery.querySelectorAll('button[aria-label^="Open picture"]')].map((picture) => picture.getAttribute('aria-label'))).toEqual(['Open picture: Flat A', 'Open picture: b.png'])
    expect(bubbleOf('c1').querySelectorAll('img')).toHaveLength(2)
    await act(async () => { gallery.querySelector<HTMLButtonElement>('button[aria-label="Open picture: Flat A"]')!.click() })
    await settle()
    expect(document.querySelector('.image-preview-overlay')?.getAttribute('aria-label')).toContain('Flat A')
  })

  it('a message from a service with no cards shows all its text', async () => {
    const plain = 'Here it is.\n\nRoborock Q7\nSuction: 8,000 Pa'
    await open([message(1, { id: 'old', text: plain })])
    expect(bubbleOf('old').querySelector('dl')).toBeNull()
    expect(bubbleOf('old').textContent).toContain('Suction: 8,000 Pa')
  })
})

describe('reminder rows under a reply', () => {
  const T0 = new Date('2026-12-18T00:30:00').getTime()
  const DERMA = 'Derma stamp time 🪡 Clean scalp, stamp, then no minoxidil tonight.'
  /** As the bot names one from its words: the first 59 characters and an ellipsis. */
  const CUT = `${DERMA.slice(0, 59).trimEnd()}…`
  const AUTOMATION: BotChatCard = { type: 'automation', jobId: 'job-1', name: CUT, label: `Says “${DERMA}” · every Thursday · 21:00` }
  const run = (over: Partial<BotDetail['runs'][number]> = {}) => ({ id: 's1', label: AUTOMATION.type === 'automation' ? AUTOMATION.label : '', kind: 'schedule' as const, jobId: 'job-1', name: CUT, say: DERMA, when: { kind: 'cron' as const, expr: '0 21 * * 4' }, nextAt: new Date(T0 + 3 * 86_400_000).toISOString(), ...over })
  const rows = () => [...bubbleOf('c1').querySelectorAll<HTMLElement>('[data-testid="bot-reminder-row"]')]
  const row = (index = 0) => rows()[index]!
  const button = (name: string, within: Element = row()) => [...within.querySelectorAll('button')].find((entry) => entry.getAttribute('aria-label')?.startsWith(name) || entry.textContent === name)
  const restOf = (item: Element) => item.querySelector('.bot-reminder-time-rest')!.textContent
  /** Fake time from T0; the chat settles by running what is due now. */
  const fakeTime = () => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); vi.setSystemTime(T0) }
  const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
  const openFaked = async (messages: BotChatMessage[]) => {
    fake.bots = [shop]
    fake.chats.shop = messages
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(ChatWorkspace)))
    await act(async () => useChatsStore.getState().openBot(shop.id))
    for (let turn = 0; turn < 5; turn += 1) await pass(0)
  }
  afterEach(() => { act(() => resetCancels()); vi.useRealTimers() })

  it('shows the name once, in full, with no "Says" line or "Automation" label; Pause pauses it, and the row reads paused and offers Resume', async () => {
    const pause = vi.fn(async (jobId: string) => { fake.details.shop = { summary: shop, permissions: [], runs: [run({ paused: true, nextAt: undefined })] }; return jobId })
    const resume = vi.fn(async () => undefined)
    installPreload(fake, { fs: { readAsset }, scheduled: { pause, resume } })
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    await open([carded(1, 'Set up.', [AUTOMATION])])
    expect(row().querySelector('.bot-reminder-text')!.textContent).toBe(DERMA)
    expect(bubbleOf('c1').textContent).not.toContain('Says')
    expect(bubbleOf('c1').textContent).not.toContain('Automation')
    expect(restOf(row())).toMatch(/^Thu /)
    await act(async () => { button('Pause')!.click() })
    await settle()
    expect(pause).toHaveBeenCalledWith('job-1')
    expect(row().dataset.state).toBe('paused')
    expect(restOf(row())).toBe('paused')
    await act(async () => { button('Resume')!.click() })
    await settle()
    expect(resume).toHaveBeenCalledWith('job-1')
  })

  it('Cancel says "Cancelled … Undo"; Undo keeps it, and without Undo it is removed after a moment', async () => {
    fakeTime()
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    await openFaked([carded(1, 'Set up.', [AUTOMATION])])
    await act(async () => { button('Cancel')!.click() })
    const line = row().querySelector('[role="status"]')!
    expect(line.textContent).toContain(`Cancelled ${DERMA}`)
    await act(async () => { button('Undo', line)!.click() })
    expect(row().querySelector('[role="status"]')).toBeNull()
    await pass(UNDO_MS + 100)
    expect(fake.calls.some(([name]) => name === 'removeSchedule')).toBe(false)
    expect(row().dataset.state).toBe('on')

    await act(async () => { button('Cancel')!.click() })
    await pass(UNDO_MS - 100)
    expect(fake.calls.some(([name]) => name === 'removeSchedule')).toBe(false)
    await pass(200)
    expect(fake.calls).toContainEqual(['removeSchedule', 'shop', 's1'])
    expect(row().dataset.state).toBe('gone')
    expect(row().querySelector('[role="status"]')).toBeNull()
    expect(button('Pause')).toBeUndefined()
  })

  it('counts down within the hour, "in 1:35" then "in 42s", and shows the time it goes off on hover', async () => {
    fakeTime()
    const dueAt = new Date(T0 + 95_000).toISOString()
    const later = new Date(T0 + 2 * 3_600_000).toISOString()
    fake.details.shop = { summary: shop, permissions: [], runs: [], reminders: [{ id: 'rem_1', dueAt, text: 'Stretch 🧘' }, { id: 'rem_2', dueAt: later, text: 'Water the plants' }] }
    await openFaked([carded(1, 'Set.', [{ type: 'reminder', reminderId: 'rem_1', text: 'Stretch 🧘', dueAt }, { type: 'reminder', reminderId: 'rem_2', text: 'Water the plants', dueAt: later }])])
    expect(restOf(row(0))).toBe('in 1:35')
    expect(row(0).dataset.soon).toBeDefined()
    expect(row(0).querySelector('.bot-reminder-time-hover')!.textContent).toMatch(/^Today /)
    // Two hours away: its time, no countdown.
    expect(restOf(row(1))).toMatch(/^Today /)
    expect(row(1).dataset.soon).toBeUndefined()
    await pass(53_000)
    expect(restOf(row(0))).toBe('in 42s')
    // Within the hour, the other one counts down too.
    await pass(3_600_000 - 53_000 + 1_000)
    expect(restOf(row(1))).toMatch(/^in \d+:\d\d$/)
  })

  it('a one-off reminder has Cancel and no Pause; once said, it fades with nothing to press', async () => {
    fakeTime()
    const dueAt = new Date(T0 + 30 * 60_000).toISOString()
    fake.details.shop = { summary: shop, permissions: [], runs: [], reminders: [{ id: 'rem_1', dueAt, text: 'Stretch' }] }
    await openFaked([carded(1, 'Set.', [{ type: 'reminder', reminderId: 'rem_1', text: 'Stretch', dueAt }])])
    expect(button('Pause')).toBeUndefined()
    expect(button('Cancel')).toBeDefined()
    fake.details.shop = { summary: shop, permissions: [], runs: [], reminders: [] }
    vi.setSystemTime(T0 + 31 * 60_000)
    await act(async () => { await useBotsStore.getState().loadDetail('shop') })
    expect(row().dataset.state).toBe('done')
    expect(button('Cancel')).toBeUndefined()
  })

  it('a reply that lists them shows every one as a row of one list, live', async () => {
    fake.details.shop = { summary: shop, permissions: [], runs: [run(), run({ id: 's2', jobId: 'job-2', name: 'Minoxidil time 💧', say: 'Minoxidil time 💧', when: { kind: 'cron', expr: '0 9 * * *' }, paused: true, nextAt: undefined })], reminders: [] }
    await open([carded(1, 'You have three.', [
      AUTOMATION,
      { type: 'automation', jobId: 'job-2', name: 'Minoxidil time 💧', label: 'Says “Minoxidil time 💧” · every day · 09:00' },
      { type: 'reminder', reminderId: 'rem_gone', text: 'Call mum', dueAt: new Date(Date.now() + 3_600_000).toISOString() }
    ])])
    const lists = bubbleOf('c1').querySelectorAll('ul[aria-label="Reminders"]')
    expect(lists).toHaveLength(1)
    expect(rows().map((item) => [item.querySelector('.bot-reminder-title')!.textContent, item.dataset.state])).toEqual([[DERMA, 'on'], ['Minoxidil time 💧', 'paused'], ['Call mum', 'gone']])
    expect(restOf(row(1))).toBe('paused')
    expect(row(1).querySelector('.bot-reminder-time-hover')!.textContent).toMatch(/^Daily /)
    expect(restOf(row(2))).toBe('cancelled')
    // The words stop where the plain copy starts: no row is said twice.
    expect(bubbleOf('c1').textContent).not.toContain('Automation:')
  })

  it('one removed since shows removed, with nothing to press', async () => {
    fake.details.shop = { summary: shop, permissions: [], runs: [] }
    await open([carded(1, 'Set up.', [AUTOMATION])])
    expect(row().dataset.state).toBe('gone')
    expect(restOf(row())).toBe('removed')
    expect(button('Pause')).toBeUndefined()
    expect(button('Cancel')).toBeUndefined()
  })
})

describe('background commands in bot chat', () => {
  const command = { type: 'watcher', watcherId: 'rem_w1', title: 'Nightly build', command: 'gh run watch 123' } as const

  it('keeps running command cards out of the transcript and shows the result in the reply fold', async () => {
    shop.watchers = [{ id: command.watcherId, title: command.title, command: command.command, startedAt: new Date().toISOString(), until: new Date().toISOString() }]
    try {
      const prompt = message(1, { id: 'prompt', author: 'owner', text: 'Check the build.', at: '2026-12-02T10:00:00Z' })
      await open([prompt, carded(2, '', [{ ...command, started: true }])])
      expect(transcript().querySelector('[data-message-id="c2"]')).toBeNull()
      expect(host.querySelector('[aria-label="Background work"]')?.textContent).toContain('1 command running')

      fake.bots = [{ ...shop, watchers: undefined }]
      const answer = carded(3, 'The build passed.', [{ ...command, result: { status: 'Done', tail: 'All checks passed' } }], {
        at: '2026-12-02T10:01:00Z', replyTo: { id: prompt.id, author: 'owner', text: prompt.text }
      })
      fake.chats.shop.push(answer)
      await act(async () => { await useBotsStore.getState().refresh(); await useBotsStore.getState().loadChat(shop.id) })
      expect(host.querySelector('[aria-label="Background work"]')).toBeNull()
      expect(transcript().querySelector('[data-message-id="c2"]')).toBeNull()
      const reply = bubbleOf('c3')
      expect(reply.textContent).toContain('The build passed.')
      expect(reply.textContent).not.toContain(command.command)
      const steps = [...reply.querySelectorAll('button')].find((item) => item.textContent?.startsWith('Worked for'))!
      await act(async () => { steps.click() })
      const details = reply.querySelector('details')!
      expect(details.querySelector('summary')?.textContent).toContain(command.title)
      expect(details.querySelector('summary')?.textContent).toContain('Done')
      expect(details.open).toBe(false)
      await act(async () => { details.querySelector('summary')!.click() })
      expect(details.open).toBe(true)
      expect(details.querySelector('code')?.textContent).toBe(command.command)
      expect(details.querySelector('[aria-label="Last output"]')?.textContent).toBe('All checks passed')
    } finally {
      delete shop.watchers
    }
  })

  it('keeps an older finished command accessible in Steps', async () => {
    await open([carded(1, "I'll tell you when it's done.", [command])])
    const steps = [...bubbleOf('c1').querySelectorAll('button')].find((item) => item.textContent === 'Steps')!
    await act(async () => { steps.click() })
    const details = bubbleOf('c1').querySelector('details')!
    expect(details.querySelector('summary')?.textContent).toContain('Ended')
    expect(details.querySelector('code')?.textContent).toBe(command.command)
  })
})
