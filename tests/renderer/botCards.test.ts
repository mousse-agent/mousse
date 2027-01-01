// @vitest-environment jsdom
/**
 * Cards on a bot's message (#1123), in the chat the owner uses: facts drawn as the same key-value card a reply's list of
 * bold keys is, a checklist, progress and a gallery of pictures (once, in the card, with the chat's preview), each from
 * the app's own components with the bot's words as text; the reminders it set, changed, removed or listed, as one
 * line that opens a row for each, with Pause, Cancel and Undo, and the reply's steps under them; a layout of the bot's own HTML in its own frame (what is let
 * into it: bot-html-card-electron.test.ts); a message from a service with no cards shows its text; and Mousse's line about
 * settings the bot changed: one, several, many, its Undo, one that fails, and where there is none.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import type { BotChatCard, BotChatMessage, BotDetail } from '../../src/shared/bots/personal/chat'
import { plainCards } from '../../src/shared/bots/personal/cards'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia

vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
vi.mock('../../src/renderer/dictation/microphone', () => ({}))

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { resetBotFileImages } = await import('../../src/renderer/components/bots/BotImages')
const { resetCancels, UNDO_MS } = await import('../../src/renderer/components/bots/reminderRows')
const { beginProfileSwitch } = await import('../../src/renderer/lib/providerSnapshots')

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

describe('reminder rows under a reply', () => {
  const T0 = new Date('2026-12-18T00:30:00').getTime()
  const DERMA = 'Derma stamp time 🪡 Clean scalp, stamp, then no minoxidil tonight.'
  /** As the bot names one from its words: the first 59 characters and an ellipsis. */
  const CUT = `${DERMA.slice(0, 59).trimEnd()}…`
  const AUTOMATION: BotChatCard = { type: 'automation', jobId: 'job-1', name: CUT, label: `Says “${DERMA}” · every Thursday · 21:00`, say: DERMA, time: 'every Thursday · 21:00' }
  const run = (over: Partial<BotDetail['runs'][number]> = {}) => ({ id: 's1', label: AUTOMATION.type === 'automation' ? AUTOMATION.label : '', kind: 'schedule' as const, jobId: 'job-1', name: CUT, say: DERMA, when: { kind: 'cron' as const, expr: '0 21 * * 4' }, nextAt: new Date(Date.now() + 3 * 86_400_000).toISOString(), ...over })
  const rows = () => [...bubbleOf('c1').querySelectorAll<HTMLElement>('[data-testid="bot-reminder-row"]')]
  const row = (index = 0) => rows()[index]!
  const button = (name: string, within: Element = row()) => [...within.querySelectorAll('button')].find((entry) => entry.getAttribute('aria-label')?.startsWith(name) || entry.textContent === name)
  const line = () => bubbleOf('c1').querySelector<HTMLButtonElement>('.bot-reminders-toggle')!
  /** Opens the reminders of the reply, as a press on its line does. */
  const openRows = async () => { await act(async () => { line().click() }); await act(async () => { await Promise.resolve() }) }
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
    await openRows()
    for (let turn = 0; turn < 5; turn += 1) await pass(0)
  }
  const openWithRows = async (messages: BotChatMessage[]) => { await open(messages); await openRows(); await settle() }
  afterEach(() => { act(() => resetCancels()); vi.useRealTimers() })

  const called = (name: string) => fake.calls.filter(([each]) => each === name).map(([, ...args]) => args)

  it('shows its name, and a press on that all it says, with no "Says" line or "Automation" label; Pause pauses it, and the row reads paused and offers Resume', async () => {
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    await openWithRows([carded(1, 'Set up.', [AUTOMATION])])
    const name = row().querySelector<HTMLButtonElement>('button.bot-reminder-name')!
    expect(name.textContent).toMatch(/^Derma stamp time 🪡 .*…$/)
    expect(row().textContent).not.toContain('tonight')
    await act(async () => { name.click() })
    expect([name.getAttribute('aria-expanded'), row().querySelector('.bot-reminder-detail')!.textContent]).toEqual(['true', DERMA])
    expect(bubbleOf('c1').textContent).not.toContain('Says')
    expect(bubbleOf('c1').textContent).not.toContain('Automation')
    expect(restOf(row())).toMatch(/^Thu /)
    await act(async () => { button('Pause')!.click() })
    await settle()
    expect(called('setSchedulePaused')).toEqual([['shop', 's1', true]])
    expect(row().dataset.state).toBe('paused')
    expect(restOf(row())).toBe('paused')
    await act(async () => { button('Resume')!.click() })
    await settle()
    expect(called('setSchedulePaused').at(-1)).toEqual(['shop', 's1', false])
    expect(row().dataset.state).toBe('on')
  })

  it('Cancel pauses an automation at once and says "Cancelled … Undo"; Undo resumes it, and without Undo it is removed after a moment', async () => {
    fakeTime()
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    await openFaked([carded(1, 'Set up.', [AUTOMATION])])
    await act(async () => { button('Cancel')!.click() })
    const undo = row().querySelector('[role="status"]')!
    expect(undo.textContent).toMatch(/^Cancelled Derma stamp time/)
    expect(called('setSchedulePaused')).toEqual([['shop', 's1', true]])
    await act(async () => { button('Undo', undo)!.click() })
    await pass(0)
    expect(called('setSchedulePaused').slice(1)).toEqual([['shop', 's1', false]])
    expect(row().querySelector('[role="status"]')).toBeNull()
    await pass(UNDO_MS + 100)
    expect(called('removeSchedule')).toEqual([])
    expect(row().dataset.state).toBe('on')

    await act(async () => { button('Cancel')!.click() })
    await pass(UNDO_MS - 100)
    expect(called('removeSchedule')).toEqual([])
    await pass(200)
    expect(called('removeSchedule')).toEqual([['shop', 's1']])
    expect(row().dataset.state).toBe('gone')
    expect(row().querySelector('[role="status"]')).toBeNull()
    expect(button('Pause')).toBeUndefined()
  })

  it('says in the row why Pause or Resume did not work, until the next try', async () => {
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    await openWithRows([carded(1, 'Set up.', [AUTOMATION])])
    vi.mocked(fake.client.setSchedulePaused).mockRejectedValueOnce(new Error('Studio Mac is offline.'))
    await act(async () => { button('Pause')!.click() })
    await settle()
    expect(row().querySelector('[role="alert"]')!.textContent).toBe('Studio Mac is offline.')
    expect(row().dataset.state).toBe('on')
    await act(async () => { button('Pause')!.click() })
    await settle()
    expect(row().querySelector('[role="alert"]')).toBeNull()
    expect(row().dataset.state).toBe('paused')
  })

  it('a Cancel that did not work never says "Cancelled", says why, and removes nothing', async () => {
    fakeTime()
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    await openFaked([carded(1, 'Set up.', [AUTOMATION])])
    vi.mocked(fake.client.setSchedulePaused).mockRejectedValueOnce(new Error('Studio Mac is offline.'))
    await act(async () => { button('Cancel')!.click() })
    await pass(0)
    expect(row().querySelector('[role="status"]')).toBeNull()
    expect(row().querySelector('[role="alert"]')!.textContent).toBe('Studio Mac is offline.')
    await pass(UNDO_MS + 100)
    expect(called('removeSchedule')).toEqual([])
    expect(row().dataset.state).toBe('on')
  })

  it('Undo on an automation that was paused already leaves it paused', async () => {
    fakeTime()
    fake.details.shop = { summary: shop, permissions: [], runs: [run({ paused: true, nextAt: undefined })] }
    await openFaked([carded(1, 'Set up.', [AUTOMATION])])
    await act(async () => { button('Cancel')!.click() })
    await act(async () => { button('Undo')!.click() })
    await pass(0)
    expect(called('setSchedulePaused')).toEqual([])
    expect(row().dataset.state).toBe('paused')
  })

  it('Cancel cancels a reminder at once, so it is not said meanwhile; Undo brings it back', async () => {
    fakeTime()
    const dueAt = new Date(T0 + 30 * 60_000).toISOString()
    fake.details.shop = { summary: shop, permissions: [], runs: [], reminders: [{ id: 'rem_1', dueAt, text: 'Stretch' }] }
    await openFaked([carded(1, 'Set.', [{ type: 'reminder', reminderId: 'rem_1', text: 'Stretch', dueAt }])])
    await act(async () => { button('Cancel')!.click() })
    expect(called('cancelReminder')).toEqual([['shop', 'rem_1']])
    await act(async () => { button('Undo')!.click() })
    await pass(0)
    expect(called('restoreReminder')).toEqual([['shop', 'rem_1']])
    expect(row().dataset.state).toBe('on')
    await act(async () => { button('Cancel')!.click() })
    await pass(UNDO_MS + 100)
    expect(row().dataset.state).toBe('gone')
    expect(called('restoreReminder')).toHaveLength(1)
  })

  it('a profile switch while "Cancelled … Undo" shows sends nothing to the other profile', async () => {
    fakeTime()
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    await openFaked([carded(1, 'Set up.', [AUTOMATION])])
    await act(async () => { button('Cancel')!.click() })
    await act(async () => { beginProfileSwitch()(true) })
    await pass(UNDO_MS + 100)
    expect(called('removeSchedule')).toEqual([])
    expect(called('setSchedulePaused')).toEqual([['shop', 's1', true]])
  })

  it('waits for the bot\'s runs before an automation can be cancelled, and gives the owner\'s own no buttons', async () => {
    const loaded = Promise.withResolvers<BotDetail>()
    vi.mocked(fake.client.get).mockReturnValue(loaded.promise)
    await openWithRows([carded(1, 'Set up.', [AUTOMATION, { type: 'reminder', reminderId: 'rem_1', text: 'Tea', dueAt: new Date(Date.now() + 7_200_000).toISOString() }])])
    expect(button('Cancel')!.disabled).toBe(true)
    // A reminder's card names it, so it needs no waiting.
    expect(button('Cancel', row(1))!.disabled).toBe(false)
    const detail: BotDetail = { summary: shop, permissions: [], runs: [run({ createdBy: 'owner' })], reminders: [{ id: 'rem_1', dueAt: new Date(Date.now() + 7_200_000).toISOString(), text: 'Tea', snoozed: true }] }
    await act(async () => { loaded.resolve(detail) })
    await settle()
    // Made in Automations, or snoozed by the owner: shown, with nothing to press.
    expect(rows().map((item) => [item.dataset.state, item.querySelectorAll('.bot-reminder-action').length])).toEqual([['on', 0], ['on', 0]])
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

  it('is one line in place of the reply\'s time worked, which then opens its steps under the rows; nothing is read until it opens', async () => {
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    await open([carded(1, 'Set up.', [{ type: 'facts', rows: [{ label: 'Next', value: 'Thursday' }] }, { ...AUTOMATION, did: 'set' } as BotChatCard], { workedMs: 13_000, chips: [{ icon: 'read', text: 'read', highlight: 'garden.md' }] })])
    expect([line().textContent, line().getAttribute('aria-expanded')]).toEqual(['1 reminder set', 'false'])
    expect(bubbleOf('c1').querySelector('dl')).not.toBeNull()
    expect([rows().length, bubbleOf('c1').querySelector('.bot-worked'), called('get').length]).toEqual([0, null, 0])
    await openRows()
    await settle()
    expect([rows().length, line().getAttribute('aria-expanded')]).toEqual([1, 'true'])
    const worked = bubbleOf('c1').querySelector<HTMLButtonElement>('.bot-worked')!
    expect(worked.textContent).toBe('Worked for 13s')
    await act(async () => { worked.click() })
    expect(bubbleOf('c1').querySelector('.bot-rail')!.textContent).toContain('garden.md')
    await act(async () => { line().click() })
    expect(rows()).toHaveLength(0)
  })

  it('says what it did to each when that differs; one it removed still opens its instructions, and has no Cancel', async () => {
    fake.details.shop = { summary: shop, permissions: [], runs: [run()] }
    const old: BotChatCard = { type: 'automation', jobId: 'job-old', name: CUT, label: 'every Monday · 08:00', say: DERMA, when: { kind: 'cron', expr: '0 8 * * 1' }, did: 'removed' }
    await openWithRows([carded(1, 'Done.', [old, { type: 'reminder', reminderId: 'rem_gone', text: 'Call mum', dueAt: new Date(Date.now() + 7_200_000).toISOString(), did: 'removed' },
      { type: 'automation', jobId: 'job-plants', name: 'Plant check', label: 'every day · 08:00', does: 'Plant check\nRead garden.md, then name the driest one.', when: { kind: 'cron', expr: '0 8 * * *' }, did: 'removed' }, { ...AUTOMATION, did: 'set' } as BotChatCard])])
    expect(line().textContent).toBe('3 reminder changes')
    expect(rows().map((item) => [item.querySelector('.bot-reminder-change')!.textContent!.replace(/ \d.*,/, ' …,'), item.dataset.state, Boolean(button('Cancel', item))])).toEqual([['Was Mon …, now', 'on', true], ['Removed', 'gone', false], ['Removed', 'gone', false]])
    await act(async () => { rows()[2]!.querySelector<HTMLButtonElement>('button.bot-reminder-name')!.click() })
    expect(rows()[2]!.querySelector('.bot-reminder-detail')!.textContent).toBe('Read garden.md, then name the driest one.')
  })

  it('a reply that lists them shows every one as a row of one list, live', async () => {
    fake.details.shop = { summary: shop, permissions: [], runs: [run(), run({ id: 's2', jobId: 'job-2', name: 'Minoxidil time 💧', say: 'Minoxidil time 💧', when: { kind: 'cron', expr: '0 9 * * *' }, paused: true, nextAt: undefined })], reminders: [] }
    await openWithRows([carded(1, 'You have three.', [
      AUTOMATION,
      { type: 'automation', jobId: 'job-2', name: 'Minoxidil time 💧', label: 'Says “Minoxidil time 💧” · every day · 09:00' },
      { type: 'reminder', reminderId: 'rem_gone', text: 'Call mum', dueAt: new Date(Date.now() + 3_600_000).toISOString() }
    ])])
    const lists = bubbleOf('c1').querySelectorAll('ul[aria-label="Reminders"]')
    expect(lists).toHaveLength(1)
    expect(line().textContent).toBe('3 reminders')
    expect(rows().map((item) => [item.querySelector('.bot-reminder-name')!.textContent!.slice(0, 16), item.dataset.state])).toEqual([[DERMA.slice(0, 16), 'on'], ['Minoxidil time 💧'.slice(0, 16), 'paused'], ['Call mum', 'gone']])
    expect(restOf(row(1))).toBe('paused')
    expect(row(1).querySelector('.bot-reminder-time-hover')!.textContent).toMatch(/^Daily /)
    expect(restOf(row(2))).toBe('cancelled')
    // The words stop where the plain copy starts: no row is said twice.
    expect(bubbleOf('c1').textContent).not.toContain('Automation:')
  })

  it('one removed since shows removed, with nothing to press', async () => {
    fake.details.shop = { summary: shop, permissions: [], runs: [] }
    await openWithRows([carded(1, 'Set up.', [AUTOMATION])])
    expect(row().dataset.state).toBe('gone')
    expect(restOf(row())).toBe('removed')
    expect(button('Pause')).toBeUndefined()
    expect(button('Cancel')).toBeUndefined()
  })
})
