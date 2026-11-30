// @vitest-environment jsdom
/**
 * New bot (bot-ui §4.2) as one form: a look (already picked, one the owner's other bots don't wear; the face opens the
 * picker with Shuffle), an optional name, one sentence of what it does and Runs on's rows, which Create bot waits for,
 * then opens the chat. Lives on and Devices are under More. An older service has no Runs on rows. Create bot always
 * answers (busy, then the bot or a plain error), and nothing that closes, remounts or hides the dialog loses what the
 * owner put in.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
vi.mock('../../src/renderer/components/chats/ChatBrowserAccess', () => ({ ChatBrowserAccess: () => null }))
vi.mock('../../src/renderer/components/ComposerQuestionModal', () => ({ ComposerQuestionModal: () => null }))
// The composer's microphone pulls in audio worklets jsdom does not have; these tests never record.
vi.mock('../../src/renderer/dictation/microphone', () => ({}))
vi.mock('../../src/renderer/components/editors/MarkdownPreview', async () => {
  const { createElement: h } = await import('react')
  return { MarkdownPreview: ({ value, className }: { value: string; className?: string }) => h('div', { className }, value) }
})

const { ChatWorkspace } = await import('../../src/renderer/components/chats/ChatWorkspace')
// App mounts New bot apart from the chat pane; Automations mounts the dialog itself.
const { NewBotDialog, NewBotDialogHost } = await import('../../src/renderer/components/bots/NewBotDialog')
const { useChatsStore } = await import('../../src/renderer/stores/chatsStore')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')

let root: Root
let host: HTMLElement
let fake: FakeBots
const chatsInitial = useChatsStore.getInitialState()
const botsInitial = useBotsStore.getInitialState()

const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]')
// The look picker's two radio groups (WP5's `BotLookPicker`).
const GROUPS = { 'bot-look-colour': '.bot-look-picker__colours', 'bot-look-accessory': '.bot-look-picker__accessories' } as const
const picked = (group: keyof typeof GROUPS) => dialog()?.querySelector(`${GROUPS[group]} [aria-checked="true"]`)?.getAttribute('aria-label')
const buttonNamed = (label: string) => [...(dialog()?.querySelectorAll('button') ?? [])].find((element) => element.textContent === label) as HTMLButtonElement | undefined
const createButton = () => buttonNamed('Create bot')
const faceButton = () => dialog()!.querySelector<HTMLButtonElement>('[aria-label="Change look"]')!
const moreButton = () => buttonNamed('More')
const click = async (element: HTMLElement | undefined) => { await act(async () => element!.click()) }
async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!
  await act(async () => { setter.call(element, value); element.dispatchEvent(new Event('input', { bubbles: true })) })
}
const keyDown = async (element: HTMLElement, init: KeyboardEventInit) => { await act(async () => { element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })) }) }
/** Enter in a single-line field submits the form (jsdom does not do that implicit submission itself). */
const pressEnterIn = async (element: HTMLInputElement) => { await act(async () => { element.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) }) }
/** The Chats pane (when `pane`) and App's New bot. */
async function render(pane = true) {
  await act(async () => root.render(createElement('div', null, pane && createElement(ChatWorkspace), createElement(NewBotDialogHost))))
}
async function open(existing = fake.bots) {
  fake.bots = existing
  await act(async () => useChatsStore.getState().activate('p1'))
  await render()
  await act(async () => useBotsStore.setState({ newBotOpen: true }))
}
/** A promise settled by hand: a create (or list) still on its way. */
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (cause: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const nameBox = () => dialog()!.querySelector<HTMLInputElement>('#bot-new-name')!
const textBox = () => dialog()!.querySelector<HTMLTextAreaElement>('#bot-new-text')!
const modelPicker = () => dialog()!.querySelector<HTMLElement>('[aria-label="New bot\'s model"]')!
const pickOption = async (label: string) => click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) => option.textContent === label))
const creates = () => fake.calls.filter(([name]) => name === 'create') as Array<[string, Record<string, unknown>]>
const lookShown = () => dialog()!.querySelector('.bot-look-picker') !== null
async function showLook() { if (!lookShown()) await click(faceButton()) }
async function showMore() { if (moreButton()?.getAttribute('aria-expanded') !== 'true') await click(moreButton()) }
/** Purple with a crown, Garden, and a sentence: everything the owner can put in above the rows. */
async function fillIn() {
  await showLook()
  await click(dialog()!.querySelector<HTMLElement>('[aria-label="Purple"]')!)
  await click(dialog()!.querySelector<HTMLElement>('[aria-label="Crown"]')!)
  await type(nameBox(), 'Garden')
  await type(textBox(), 'Remind me to water the plants.')
}
/** What the form shows, the look read from its picker. */
async function filledIn() {
  await showLook()
  return { name: nameBox()?.value, text: textBox()?.value, colour: picked('bot-look-colour'), accessory: picked('bot-look-accessory') }
}
const FILLED = { name: 'Garden', text: 'Remind me to water the plants.', colour: 'Purple', accessory: 'Crown' }
const backdrop = () => host.querySelector<HTMLElement>('.chat-dialog-backdrop')!
const mouseDown = async (element: HTMLElement) => { await act(async () => { element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })) }) }

beforeEach(() => {
  fake = fakeBots()
  installPreload(fake)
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

describe('New bot', () => {
  it('is one form: a look, a name, what it does and where it runs, and nothing about permissions', async () => {
    await open([])
    const box = dialog()!
    expect(box.querySelector('h2')?.textContent).toBe('New bot')
    expect(box.querySelector('.wizard-step')).toBeNull()
    // The look is already picked: its face sits beside the name and opens the picker.
    expect(box.querySelector('.bot-new-face .bot-face')).not.toBeNull()
    expect(lookShown()).toBe(false)
    expect(nameBox().placeholder).toBe('Optional. Leave it empty and the bot names itself.')
    expect(textBox().placeholder).toBe('For example: every morning, tell me which emails need a reply.')
    expect([...box.querySelectorAll('input, textarea, select')]).toHaveLength(2)
    // Runs on: this computer, by usage, as About → Runs on says it. No model is named until one is picked.
    expect(box.querySelector('[data-testid="bot-new-runs-on"]')?.textContent).toBe('ComputerDeskModelBy usage')
    expect(buttonNamed('Next')).toBeUndefined()
    expect(buttonNamed('Back')).toBeUndefined()
    // Nothing to fold away with one computer and no other device.
    expect(moreButton()).toBeUndefined()
    expect(box.textContent).not.toMatch(/sonnet|permission|schedule|device/i)
    // Create bot waits for the sentence alone.
    expect(createButton()?.disabled).toBe(true)
    expect(createButton()?.title).toBe('Say what it should do')
    await type(textBox(), 'Remind me to water the plants.')
    expect(createButton()?.disabled).toBe(false)
  })

  it('lands focus on the sentence', async () => {
    await open([])
    expect(document.activeElement).toBe(textBox())
  })

  it('with a service from before rows: one Model picker, by usage when left alone, or a model picked by hand (#673)', async () => {
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    await click(modelPicker())
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual(['By usage', 'Claude · sonnet'])
    await pickOption('Claude · sonnet')
    expect(dialog()!.querySelector('[data-testid="bot-new-runs-on"]')?.textContent).toContain('Claude · sonnet')
    // Picking By usage again clears it.
    await click(modelPicker())
    await pickOption('By usage')
    expect(useBotsStore.getState().newBotDraft.model).toBeNull()
    await click(modelPicker())
    await pickOption('Claude · sonnet')
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).toMatchObject({ description: 'Remind me to water the plants.', model: 'sonnet' })
    expect(dialog()).toBeNull()
  })

  it('sends no model when Runs on is left alone', async () => {
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).not.toHaveProperty('model')
  })

  it('shows an added ACP agent that cannot enforce bot permissions, even when there are no selectable models', async () => {
    vi.mocked(fake.client.modelChoices).mockResolvedValue({
      models: [], providers: [], computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }],
      unavailableProviders: [{ instanceId: 'acp:custom', label: 'Custom agent', reason: 'This agent can run tools without asking Mousse.' }]
    })
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    await click(dialog()!.querySelector<HTMLElement>(`[aria-label^="New bot's Talk model"]`)!)
    const search = document.querySelector<HTMLInputElement>('[role="combobox"][aria-label="Search models"]')!
    const agent = () => document.querySelector<HTMLElement>('[role="listbox"] [role="option"][aria-disabled="true"]')
    expect(agent()?.textContent ?? '').toContain('Custom agent')
    expect(agent()?.textContent ?? '').toContain('without asking Mousse')
    await type(search, 'other')
    expect(agent()).toBeNull()
    await type(search, 'custom')
    await click(agent()!)
    await keyDown(search, { key: 'Enter' })
    expect(createButton()?.disabled).toBe(true)
    expect(creates()).toHaveLength(0)
  })

  /** Runs on's choices from a home that takes `access`, with these other devices of the owner's. */
  const choicesWith = (devices?: Array<{ node: string; name: string; kind: 'phone' | 'computer' }>) =>
    vi.mocked(fake.client.modelChoices).mockImplementation(async () => ({ models: [{ model: 'sonnet', label: 'Claude · sonnet' }], computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }], reachOnCreate: true, ...(devices ? { devices } : {}) }))
  const deviceSwitch = (label: string) => dialog()!.querySelector<HTMLButtonElement>(`[role="switch"][aria-label^="${label} reaches"]`)

  it('with another device (a phone counts), Devices under More: each device off at first, this computer always on', async () => {
    choicesWith([{ node: 'nod_pocket', name: 'Pocket', kind: 'phone' }, { node: 'nod_tablet', name: 'Tablet', kind: 'computer' }])
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    // Folded until More opens; Create bot does not wait for it.
    expect(dialog()!.querySelector('[data-testid="bot-new-devices"]')).toBeNull()
    expect(createButton()?.disabled).toBe(false)
    await showMore()
    expect(deviceSwitch('This computer')?.getAttribute('aria-checked')).toBe('true')
    expect(deviceSwitch('This computer')?.disabled).toBe(true)
    expect(deviceSwitch('Pocket')?.getAttribute('aria-checked')).toBe('false')
    expect(deviceSwitch('Tablet')?.getAttribute('aria-checked')).toBe('false')
    await click(deviceSwitch('Pocket')!)
    expect(deviceSwitch('Pocket')?.getAttribute('aria-checked')).toBe('true')
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).toMatchObject({ access: { mode: 'chosen', nodes: ['nod_pocket'] } })
    // The next bot starts with every other device off again: this computer alone.
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    await type(textBox(), 'Keep my diary.')
    await showMore()
    expect(deviceSwitch('Pocket')?.getAttribute('aria-checked')).toBe('false')
    await click(createButton())
    await act(async () => {})
    expect(creates()[1]![1]).toMatchObject({ access: { mode: 'this_computer' } })
  })

  it('with this computer the only device, no More: the bot is this computer\'s alone', async () => {
    choicesWith()
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    expect(moreButton()).toBeUndefined()
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).toMatchObject({ access: { mode: 'this_computer' } })
  })

  it('has no Devices with a home that can\'t take the choice at creation, and sends none', async () => {
    // The default service here answers model choices without `reachOnCreate`: one from before this choice.
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    expect(moreButton()).toBeUndefined()
    expect(dialog()!.textContent).not.toMatch(/device|everywhere/i)
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).not.toHaveProperty('access')
  })

  it('says so when the picked model is gone by Create bot, and shows it as not available now', async () => {
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    await click(modelPicker())
    await pickOption('Claude · sonnet')
    vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('The model you picked is not available now. Pick another one, or By usage.'), { code: 'model_unavailable' }))
    vi.mocked(fake.client.modelChoices).mockImplementationOnce(async () => ({ models: [], computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }] }))
    await click(createButton())
    await act(async () => {})
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('The model you picked is not available now. Pick another one, or By usage.')
    expect(dialog()?.querySelector('[data-testid="bot-new-runs-on"]')?.textContent).toContain('sonnet (not available now)')
    expect(useChatsStore.getState().activeBotId).toBeNull()
  })

  it('shows the service’s own words when it refuses the sentence, and keeps the sentence', async () => {
    await open([])
    await type(textBox(), 'Watch for cheap flights.')
    vi.mocked(fake.client.create).mockRejectedValueOnce({ code: 'invalid_params', message: 'Say what the bot should do in 1 to 500 characters.' })
    await click(createButton())
    await act(async () => {})
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('Say what the bot should do in 1 to 500 characters.')
    expect(textBox().value).toBe('Watch for cheap flights.')
  })

  it('has no Runs on rows with an older service, and creates by usage as before', async () => {
    vi.mocked(fake.client.modelChoices).mockRejectedValue(Object.assign(new Error('Unknown method'), { code: 'method_not_found' }))
    await open([])
    expect(dialog()!.querySelector('[data-testid="bot-new-runs-on"]')).toBeNull()
    expect(createButton()?.disabled).toBe(true)
    await type(textBox(), 'Remind me to water the plants.')
    // Cmd/Ctrl+Enter in the sentence is Create bot.
    await keyDown(textBox(), { key: 'Enter', metaKey: true })
    await act(async () => {})
    expect(creates()).toHaveLength(1)
    expect(creates()[0]![1]).not.toHaveProperty('model')
  })

  it('lists the person’s other computers greyed, as About does', async () => {
    vi.mocked(fake.client.modelChoices).mockImplementation(async () => ({ models: [], computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }, { id: 'nod_laptop', name: 'Laptop', unavailable: 'A bot runs on the computer that holds it.' }] }))
    await open([])
    await click(dialog()!.querySelector<HTMLElement>('[aria-label="New bot\'s computer"]')!)
    const laptop = [...document.querySelectorAll('[role="option"]')].find((option) => option.textContent?.includes('Laptop'))
    expect(laptop?.getAttribute('aria-disabled')).toBe('true')
    expect(laptop?.textContent).toContain('A bot runs on the computer that holds it.')
  })

  it('starts with a look the other bots don’t wear', async () => {
    await open([summary('a', { look: { colour: 'coral', accessory: 'none' } }), summary('b', { look: { colour: 'teal', accessory: 'headphones' } })])
    await showLook()
    expect(picked('bot-look-accessory')).not.toMatch(/^(None|Headphones)$/)
    expect(picked('bot-look-colour')).toBeTruthy()
  })

  it('changes the look from the face, by colour, accessory and Shuffle', async () => {
    await open([])
    await click(faceButton())
    expect(faceButton().getAttribute('aria-expanded')).toBe('true')
    const box = dialog()!
    expect(box.querySelector('.bot-look-picker__preview .bot-face')?.getAttribute('width')).toBe('150')
    await click(box.querySelector<HTMLElement>('[aria-label="Purple"]')!)
    await click(box.querySelector<HTMLElement>('[aria-label="Crown"]')!)
    expect([picked('bot-look-colour'), picked('bot-look-accessory')]).toEqual(['Purple', 'Crown'])
    expect(box.querySelector('.bot-look-picker__preview .bot-face')?.getAttribute('data-colour')).toBe('purple')
    // The face beside the name wears it too.
    expect(box.querySelector('.bot-new-face .bot-face')?.getAttribute('data-colour')).toBe('purple')
    await click([...box.querySelectorAll<HTMLElement>('button')].find((element) => element.textContent?.trim() === 'Shuffle'))
    expect([picked('bot-look-colour'), picked('bot-look-accessory')]).not.toEqual(['Purple', 'Crown'])
  })

  it('creates only with a sentence, then opens the chat with its first message', async () => {
    await open([])
    await type(textBox(), '   ')
    expect(createButton()?.disabled).toBe(true)
    // Enter in the name with no sentence yet goes to the sentence.
    await act(async () => nameBox().focus())
    await pressEnterIn(nameBox())
    expect(creates()).toHaveLength(0)
    expect(document.activeElement).toBe(textBox())
    await type(textBox(), 'Every morning, tell me which emails need a reply.')
    expect(createButton()?.disabled).toBe(false)
    await click(createButton())
    await act(async () => {})
    const [, input] = creates()[0]!
    expect(input).toMatchObject({ description: 'Every morning, tell me which emails need a reply.' })
    expect(input).not.toHaveProperty('name')
    expect(typeof input.clientRequestId).toBe('string')
    expect(input.look).toEqual(expect.objectContaining({ colour: expect.any(String), accessory: expect.any(String) }))
    expect(dialog()).toBeNull()
    expect(useChatsStore.getState().activeBotId).toBe('new1')
    expect(host.querySelector('.chat-conversation-header h1')?.textContent).toBe('Inbox helper')
    expect(host.querySelector('.bot-typing')?.getAttribute('aria-label')).toBe('Inbox helper is typing')
    await act(async () => fake.emit.message('new1', message(1, { text: 'Hi, I’m Inbox helper.' })))
    expect(host.querySelector('.chat-transcript')?.textContent).toContain('Hi, I’m Inbox helper.')
  })

  it('creates with Enter in the name and Cmd/Ctrl+Enter, not a plain Enter in the sentence', async () => {
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    // A plain Enter in the sentence is a new line.
    await keyDown(textBox(), { key: 'Enter' })
    expect(creates()).toHaveLength(0)
    await pressEnterIn(nameBox())
    await act(async () => {})
    expect(creates()).toHaveLength(1)
  })

  it('sends the name when one is given', async () => {
    await open([])
    await type(nameBox(), '  Garden  ')
    await type(textBox(), 'Remind me to water the plants.')
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]?.[1]).toMatchObject({ name: 'Garden' })
  })

  it('opens from Automations with the automation’s words, and hands the bot back', async () => {
    const onCreated = vi.fn()
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(NewBotDialog, { initialDescription: 'Every Friday, sum up my week.', onCreated })))
    expect(textBox().value).toBe('Every Friday, sum up my week.')
    expect(document.activeElement).toBe(nameBox())
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).toMatchObject({ description: 'Every Friday, sum up my week.' })
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'new1' }))
    // Automations picks the bot; its chat does not open.
    expect(useChatsStore.getState().activeBotId).toBeNull()
  })
})

describe('Create bot always answers', () => {
  it('shows Creating… while the create is on its way, and a second click or Ctrl+Enter makes no second request', async () => {
    await open([])
    const pending = deferred<ReturnType<typeof summary>>()
    vi.mocked(fake.client.create).mockImplementationOnce((input) => { fake.calls.push(['create', input]); return pending.promise })
    await type(textBox(), 'Watch for cheap flights.')
    await act(async () => { createButton()!.click(); createButton()!.click() })
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    const busy = [...dialog()!.querySelectorAll('button')].find((element) => element.textContent?.includes('Creating…')) as HTMLButtonElement
    expect(busy?.disabled).toBe(true)
    expect(faceButton().disabled).toBe(true)
    expect(creates()).toHaveLength(1)
    await act(async () => pending.resolve(summary('new1', { name: 'Flight deals' })))
    await act(async () => {})
    expect(dialog()).toBeNull()
    expect(useChatsStore.getState().activeBotId).toBe('new1')
  })

  it('says in plain words when the create fails, keeps everything put in, and a retry reuses the request', async () => {
    await open([])
    await fillIn()
    vi.mocked(fake.client.create).mockRejectedValueOnce({ code: 'platform_request_failed', message: 'Something went wrong. Please try again or report this error. Reference: 1234' })
    await click(createButton())
    await act(async () => {})
    const alert = dialog()?.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alert).toBe('Mousse couldn’t finish making the bot. What you wrote is kept: press Create bot to try again. It won’t make the same bot twice.')
    expect(alert).not.toMatch(/Reference|Something went wrong/)
    expect(useChatsStore.getState().activeBotId).toBeNull()
    expect(await filledIn()).toEqual(FILLED)
    expect(createButton()?.disabled).toBe(false)
    await click(createButton())
    await act(async () => {})
    const [[first], [second]] = vi.mocked(fake.client.create).mock.calls
    expect(second!.clientRequestId).toBe(first!.clientRequestId)
    expect(useChatsStore.getState().activeBotId).toBe('new1')
  })

  it('keeps the new bot open when a list asked for before it was made arrives after it', async () => {
    await open([summary('a', { name: 'Inbox helper' })])
    const stale = deferred<ReturnType<typeof summary>[]>()
    vi.mocked(fake.client.list).mockImplementationOnce(() => stale.promise)
    await type(textBox(), 'Every morning, tell me which emails need a reply.')
    // The 2-second poll is on its way when Create bot is pressed.
    void useBotsStore.getState().refresh()
    await click(createButton())
    await act(async () => {})
    await act(async () => stale.resolve([summary('a', { name: 'Inbox helper' })]))
    await act(async () => {})
    expect(useChatsStore.getState().activeBotId).toBe('new2')
    expect(host.querySelector('.chat-conversation-header h1')?.textContent).toBe('Inbox helper')
    expect(useBotsStore.getState().bots.map((bot) => bot.id)).toEqual(['a', 'new2'])
  })
})

describe('New bot keeps what was put in', () => {
  it('folding the look picker away and opening it again', async () => {
    await open([])
    await fillIn()
    await click(faceButton())
    expect(lookShown()).toBe(false)
    expect(await filledIn()).toEqual(FILLED)
  })

  it('through polls, a bot opening behind it and the chat pane going away', async () => {
    fake.chats.a = [message(1)]
    await open([summary('a', { name: 'Inbox helper' })])
    await fillIn()
    fake.bots = [summary('a', { name: 'Inbox helper', state: 'working', stateText: 'Working…' }), summary('b', { name: 'Garden helper' })]
    await act(async () => { fake.emit.changed('a'); await useBotsStore.getState().refresh() })
    expect(await filledIn()).toEqual(FILLED)
    // A bot's chat opens behind it (a notification, a bot's own event).
    await act(async () => useChatsStore.setState({ activeBotId: 'a' }))
    expect(await filledIn()).toEqual(FILLED)
    // The pane switches to Projects (a thread is selected) and back.
    await render(false)
    expect(await filledIn()).toEqual(FILLED)
    await render(true)
    expect(await filledIn()).toEqual(FILLED)
  })

  it('ignores a click beside it once something is put in, and Close keeps it for next time', async () => {
    await open([])
    // Opening the look picker is not putting anything in.
    await click(faceButton())
    await mouseDown(backdrop())
    expect(dialog()).toBeNull()
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    await fillIn()
    await mouseDown(backdrop())
    expect(dialog()).not.toBeNull()
    await click(dialog()!.querySelector<HTMLElement>('[aria-label="Close"]')!)
    expect(dialog()).toBeNull()
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    expect(await filledIn()).toEqual(FILLED)
  })

  it('starts empty again once the bot is made', async () => {
    await open([])
    await fillIn()
    await click(createButton())
    await act(async () => {})
    expect(dialog()).toBeNull()
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    expect([nameBox().value, textBox().value]).toEqual(['', ''])
  })
})

const rowPicker = (label: string) => dialog()!.querySelector<HTMLButtonElement>(`button[aria-label^="New bot's ${label} model"]`) ?? undefined
const menu = () => document.querySelector('[role="listbox"][aria-label="Select model"]')
async function pick(label: string, entry: string) {
  await click(rowPicker(label))
  const option = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.title.includes(entry))
  if (!option()) await click(document.querySelector<HTMLElement>(`[role="tab"][aria-label="${entry}"]`) ?? undefined)
  await click(option())
  // Picking a model leaves the menu open for its reasoning level; toggle it closed before moving to the next row.
  if (menu()) await click(rowPicker(label))
}

describe('Runs on with rows (#673)', () => {
  /** The same model on a subscription and on a paid API key, as `bots.model.choices` gives them to the picker. */
  const PROVIDERS = [
    { id: 'claude', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', thinkingOff: false }] },
    { id: 'pi', instanceId: 'pi:key', label: 'Anthropic API', models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'high'], thinkingOff: false }] }
  ]
  const SUB = { instanceId: 'claude', model: 'opus' }
  const KEY = { instanceId: 'pi:key', model: 'opus' }
  const withRows = (extra: object = {}, providers: object[] = PROVIDERS) => vi.mocked(fake.client.modelChoices).mockImplementation(async () => ({ models: [], providers, computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }], ...extra }) as never)
  const labels = () => [...dialog()!.querySelectorAll('.bot-new-row > span:first-child, .bot-model-row-label')].map((element) => element.textContent)

  it('shows Computer, then Talk and Work, each one picker; the first bot starts empty and Create bot waits for both', async () => {
    withRows()
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    expect(labels()).toEqual(['Computer', 'Talk', 'Work'])
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe('New bot\'s Talk model: Pick a model')
    expect(createButton()?.disabled).toBe(true)
    expect(createButton()?.title).toBe('Pick a model for Talk and Work')
    await pick('Talk', 'Claude Code')
    expect(createButton()?.disabled).toBe(true)
    // A new bot needs both rows: Work never says it follows Talk here.
    expect(rowPicker('Work')?.getAttribute('aria-label')).toBe("New bot's Work model: Pick a model")
    await pick('Work', 'Anthropic API')
    expect(createButton()?.disabled).toBe(false)
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).toMatchObject({ slots: { talk: SUB, light: KEY, medium: KEY, hard: KEY } })
    expect(creates()[0]![1]).not.toHaveProperty('model')
  })

  it('Escape in an open model menu closes the menu, not New bot', async () => {
    withRows()
    await open([])
    // A click focuses the picker in a browser; jsdom's click() does not.
    await act(async () => rowPicker('Talk')!.focus())
    await click(rowPicker('Talk'))
    expect(menu()).not.toBeNull()
    await keyDown((document.activeElement as HTMLElement | null) ?? document.body, { key: 'Escape' })
    expect(menu()).toBeNull()
    expect(dialog()).not.toBeNull()
  })

  it('Advanced fits in the form: each kind of work, starting from Work\'s pick', async () => {
    withRows()
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    await pick('Talk', 'Claude Code')
    await pick('Work', 'Claude Code')
    await click(dialog()!.querySelector<HTMLElement>('.bot-model-advanced [role="switch"]') ?? undefined)
    expect(labels()).toEqual(['Computer', 'Talk', 'Light work', 'Medium work', 'Hard work'])
    expect(rowPicker('Hard work')?.getAttribute('aria-label')).toBe('New bot\'s Hard work model: Opus · Medium on Claude Code')
    await pick('Hard work', 'Anthropic API')
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).toMatchObject({ slots: { talk: SUB, light: SUB, medium: SUB, hard: KEY } })
  })

  it('a later bot starts from the owner\'s last picks that are still offered; one no longer offered is empty', async () => {
    withRows({ last: { talk: SUB, light: { instanceId: 'pi:gone', model: 'opus' }, medium: { instanceId: 'pi:gone', model: 'opus' }, hard: { instanceId: 'pi:gone', model: 'opus' } } })
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe('New bot\'s Talk model: Opus · Medium on Claude Code')
    expect(rowPicker('Work')?.getAttribute('aria-label')).toBe('New bot\'s Work model: Pick a model')
    expect(createButton()?.disabled).toBe(true)
  })

  it('a pick refused by Create bot shows the message, and that row is empty again', async () => {
    withRows()
    await open([])
    await type(textBox(), 'Remind me to water the plants.')
    await pick('Talk', 'Claude Code')
    await pick('Work', 'Anthropic API')
    vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('The model you picked is not available now. Pick another one.'), { code: 'model_unavailable' }))
    // The key is gone by then.
    withRows({}, [PROVIDERS[0]!])
    await click(createButton())
    await act(async () => {})
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('The model you picked is not available now. Pick another one.')
    expect(rowPicker('Work')?.getAttribute('aria-label')).toBe('New bot\'s Work model: Pick a model')
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe('New bot\'s Talk model: Opus · Medium')
    expect(createButton()?.disabled).toBe(true)
  })
})

describe('Lives on, under More: a new bot made on another computer', () => {
  const livesOn = () => dialog()!.querySelector<HTMLElement>('[aria-label="Computer the new bot lives on"]')
  const optionsShown = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => [option.textContent, option.getAttribute('aria-disabled')])
  const deviceSwitch = (label: string) => dialog()!.querySelector<HTMLButtonElement>(`[role="switch"][aria-label^="${label} reaches"]`)
  const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
  /** Each computer answers Runs on with its own models and devices, as rows; the laptop lists this computer (`caller`) among them. */
  const provider = (label: string, id: string) => [{ id: 'claude', instanceId: 'claude', label: `${label} Claude`, models: [{ id, label: id === 'opus' ? 'Opus' : 'Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', thinkingOff: false }] }]
  const choicesByComputer = () => vi.mocked(fake.client.modelChoices).mockImplementation(async (node?: string) => (node === 'nod_laptop'
    ? { models: [], providers: provider('Laptop', 'opus'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }], reachOnCreate: true,
      devices: [{ node: 'nod_desk', name: 'Desk', kind: 'computer', caller: true }, { node: 'nod_pocket', name: 'Pocket', kind: 'phone' }] }
    : { models: [], providers: provider('Desk', 'sonnet'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }], reachOnCreate: true }) as never)
  const OPUS = { instanceId: 'claude', model: 'opus' }
  const SONNET = { instanceId: 'claude', model: 'sonnet' }
  const pickBoth = async (entry: string) => { await pick('Talk', entry); await pick('Work', entry) }
  /** Lives on the laptop, with its model on both rows. */
  async function onLaptop() {
    await showMore()
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    await pickBoth('Opus')
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toContain('Opus')
  }

  it('offers the computers where this one has Full bot access, after this computer, which is picked; one offline is greyed', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }, { node: 'nod_server', name: 'Server', offline: true }]
    choicesByComputer()
    await open([])
    await type(textBox(), 'Sort my inbox.')
    expect(livesOn()).toBeNull()
    await showMore()
    expect(livesOn()?.textContent).toContain('This computer')
    // The Computer row above names where it runs.
    expect(dialog()!.querySelector('.bot-new-runs-on-computer')?.textContent).toBe('Desk')
    await click(livesOn()!)
    expect(optionsShown()).toEqual([['This computer', null], ['Laptop', null], ['Server · offline', 'true']])
  })

  it('is not there without such a computer: the bot is made here, as before', async () => {
    choicesByComputer()
    await open([])
    await type(textBox(), 'Sort my inbox.')
    expect(moreButton()).toBeUndefined()
    expect(livesOn()).toBeNull()
    expect(dialog()!.querySelector('.bot-new-runs-on-computer')?.textContent).toBe('Desk')
    await pickBoth('Sonnet')
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).not.toHaveProperty('node')
    expect(creates()[0]![1]).toMatchObject({ slots: { talk: SONNET, light: SONNET, medium: SONNET, hard: SONNET } })
  })

  it('makes it on the computer picked: that computer\'s models and devices, and this computer always reaches it', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    choicesByComputer()
    await open([])
    await type(textBox(), 'Sort my inbox.')
    expect(dialog()!.querySelector('[data-testid="bot-new-devices"]')).toBeNull()
    await onLaptop()
    expect(vi.mocked(fake.client.modelChoices).mock.calls).toEqual([[undefined], ['nod_laptop']])
    expect(dialog()!.querySelector('.bot-new-runs-on-computer')?.textContent).toBe('Laptop')
    // The laptop's other devices, with the laptop and this computer always on.
    expect(deviceSwitch('Laptop')?.getAttribute('aria-checked')).toBe('true')
    expect(deviceSwitch('Laptop')?.disabled).toBe(true)
    expect(deviceSwitch('This computer')?.disabled).toBe(true)
    expect(deviceSwitch('Desk')).toBeNull()
    expect(deviceSwitch('Pocket')?.getAttribute('aria-checked')).toBe('false')
    await click(deviceSwitch('Pocket')!)
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).toMatchObject({ node: 'nod_laptop', slots: { talk: OPUS, light: OPUS, medium: OPUS, hard: OPUS }, access: { mode: 'chosen', nodes: ['nod_pocket'] } })
    expect(creates()[0]![1]).not.toHaveProperty('model')
    expect(useBotsStore.getState().bots.find((bot) => bot.id === 'new1')?.lives).toEqual({ node: 'nod_laptop', name: 'Laptop', level: 'full' })
  })

  it('picking this computer again clears the other computer\'s model and devices, and asks this computer', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    choicesByComputer()
    await open([])
    await type(textBox(), 'Sort my inbox.')
    await onLaptop()
    await click(deviceSwitch('Pocket')!)
    await click(livesOn()!)
    await pickOption('This computer')
    await settle()
    expect(vi.mocked(fake.client.modelChoices).mock.calls.at(-1)).toEqual([undefined])
    expect(dialog()!.querySelector('[data-testid="bot-new-devices"]')).toBeNull()
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe("New bot's Talk model: Pick a model")
    await pickBoth('Sonnet')
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).not.toHaveProperty('node')
    expect(creates()[0]![1]).toMatchObject({ slots: { talk: SONNET, light: SONNET, medium: SONNET, hard: SONNET }, access: { mode: 'this_computer' } })
  })

  it.each([
    ['goes offline', [{ node: 'nod_laptop', name: 'Laptop', offline: true }], 'Laptop is offline now, so the bot is made on this computer.'],
    ['lowers this computer to Use', [], 'Laptop no longer gives this computer Full bot access, so the bot is made on this computer.']
  ])('the computer picked %s: says so, and its models and devices are cleared', async (_case, after, notice) => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    choicesByComputer()
    await open([])
    await type(textBox(), 'Sort my inbox.')
    await onLaptop()
    await click(deviceSwitch('Pocket')!)
    await act(async () => { useBotsStore.setState({ remoteComputers: after }) })
    await settle()
    expect(dialog()!.textContent).toContain(notice)
    expect(vi.mocked(fake.client.modelChoices).mock.calls.at(-1)).toEqual([undefined])
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe("New bot's Talk model: Pick a model")
    expect(rowPicker('Work')?.getAttribute('aria-label')).toBe("New bot's Work model: Pick a model")
    expect(useBotsStore.getState().newBotDraft).toMatchObject({ node: null, devices: [] })
  })

  it('a computer that does not answer: says so, and the bot is made here', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    choicesByComputer()
    await open([])
    await type(textBox(), 'Sort my inbox.')
    vi.mocked(fake.client.modelChoices).mockRejectedValueOnce(Object.assign(new Error('No answer'), { code: 'timeout' }))
    await showMore()
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    expect(dialog()!.textContent).toContain('Laptop did not answer, so the bot is made on this computer.')
    expect(livesOn()?.textContent).toContain('This computer')
    await pickBoth('Sonnet')
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).not.toHaveProperty('node')
  })
})
