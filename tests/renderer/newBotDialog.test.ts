// @vitest-environment jsdom
/**
 * New bot (bot-ui §4.2) in three steps, as Add provider shows them: Look (already picked, one the owner's other bots
 * don't wear, Shuffle), What it does (an optional name and one sentence, which Next waits for) and Runs on, where
 * Create bot opens the chat. An older service has no Runs on step. Create bot always answers (busy, then the bot or a
 * plain error on the step that can fix it), and nothing that moves between steps, closes, remounts or hides the
 * dialog loses what the owner put in.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeBots, installPreload, message, summary, type FakeBots } from './fakeBotsClient'
import { useProviderSnapshotsStore } from '../../src/renderer/lib/providerSnapshots'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { model, snapshot } from '../providerSnapshotFixture'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

vi.mock('../../src/renderer/components/chats/ChatResourcesPanel', () => ({ ChatResourcesPanel: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTranscript', () => ({ NetworkTranscript: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkChatActions', () => ({ NetworkChatActions: () => null }))
vi.mock('../../src/renderer/components/chats/NetworkTaskPicker', () => ({ NetworkTaskPicker: () => null }))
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
const { setBotsClient, setNewBotRecheckForTests, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { forgetOwnerNameClaims } = await import('../../src/renderer/lib/ownerAddress')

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
const nextButton = () => buttonNamed('Next')
const backButton = () => buttonNamed('Back')
/** The step shown: look, about or runsOn. */
const stepNow = () => dialog()?.querySelector<HTMLElement>('.bot-new-step')?.dataset.step
const stepLabels = () => [...(dialog()?.querySelectorAll('.wizard-step-label') ?? [])].map((element) => element.textContent)
const stepTab = (label: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>('.wizard-step')].find((element) => element.querySelector('.wizard-step-label')?.textContent?.startsWith(label))!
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
/** From Look to What it does, then (with a sentence) to Runs on. */
async function toAbout() { if (stepNow() === 'look') await click(nextButton()) }
async function toRunsOn(text?: string) {
  await toAbout()
  if (text) await type(textBox(), text)
  await click(nextButton())
}
/** Purple with a crown, Garden, and a sentence: everything the owner can put in, on the first two steps. */
async function fillIn() {
  await click(dialog()!.querySelector<HTMLElement>('[aria-label="Purple"]')!)
  await click(dialog()!.querySelector<HTMLElement>('[aria-label="Crown"]')!)
  await click(nextButton())
  await type(nameBox(), 'Garden')
  await type(textBox(), 'Remind me to water the plants.')
}
/** What the first two steps show, read by going back to Look through the step bar and on again. */
async function filledIn() {
  await click(stepTab('Look'))
  const look = { colour: picked('bot-look-colour'), accessory: picked('bot-look-accessory') }
  await click(nextButton())
  return { name: nameBox()?.value, text: textBox()?.value, ...look }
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
  it('is three steps: a look, what it does and where it runs, and nothing about permissions', async () => {
    await open([])
    const box = dialog()!
    expect(box.querySelector('h2')?.textContent).toBe('New bot')
    expect(stepLabels()).toEqual(['Look', 'What it does', 'Runs on'])
    // Look: already picked, with the face large; Next works at once and there is nothing to go back to.
    expect(stepNow()).toBe('look')
    expect([...box.querySelectorAll('.bot-look-picker__colours [role="radio"]')]).toHaveLength(8)
    expect([...box.querySelectorAll('.bot-look-picker__accessories [role="radio"]')]).toHaveLength(12)
    expect(box.querySelector('.bot-look-picker__preview .bot-face')?.getAttribute('width')).toBe('150')
    expect(nextButton()?.disabled).toBe(false)
    expect(backButton()).toBeUndefined()
    expect(box.textContent).not.toMatch(/sonnet|permission|schedule|device/i)
    // What it does: an optional name and one sentence.
    await click(nextButton())
    expect(stepNow()).toBe('about')
    expect(nameBox().placeholder).toBe('Optional. Leave it empty and the bot names itself.')
    expect(textBox().placeholder).toBe('For example: every morning, tell me which emails need a reply.')
    expect([...box.querySelectorAll('input, textarea, select')]).toHaveLength(2)
    expect(box.textContent).not.toMatch(/sonnet|permission|schedule|device/i)
    // Runs on: this computer, by usage, as About → Runs on says it. No model is named until one is picked.
    await toRunsOn('Remind me to water the plants.')
    expect(stepNow()).toBe('runsOn')
    expect(box.querySelector('[data-testid="bot-new-runs-on"]')?.textContent).toBe('ComputerDeskModelBy usage')
    expect(createButton()?.disabled).toBe(false)
    expect(nextButton()).toBeUndefined()
    expect(box.textContent).not.toMatch(/sonnet|permission|schedule|device/i)
  })

  it('lands focus on each step’s first control', async () => {
    await open([])
    expect(document.activeElement?.textContent?.trim()).toBe('Shuffle')
    await click(nextButton())
    expect(document.activeElement).toBe(nameBox())
    await toRunsOn('Remind me to water the plants.')
    expect(document.activeElement).toBe(modelPicker())
  })

  it('with a service from before rows: one Model picker, by usage when left alone, or a model picked by hand (#673)', async () => {
    await open([])
    await toRunsOn('Remind me to water the plants.')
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
    await toRunsOn('Remind me to water the plants.')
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
    await toRunsOn('Remind me to water the plants.')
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

  it('with another device (a phone counts), a Devices step after Runs on: each device off at first, this computer always on', async () => {
    choicesWith([{ node: 'nod_pocket', name: 'Pocket', kind: 'phone' }, { node: 'nod_tablet', name: 'Tablet', kind: 'computer' }])
    await open([])
    await toRunsOn('Remind me to water the plants.')
    expect(stepLabels()).toEqual(['Look', 'What it does', 'Runs on', 'Devices'])
    expect(createButton()).toBeUndefined()
    await click(nextButton())
    expect(stepNow()).toBe('devices')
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
    await toRunsOn('Keep my diary.')
    await click(nextButton())
    expect(deviceSwitch('Pocket')?.getAttribute('aria-checked')).toBe('false')
    await click(createButton())
    await act(async () => {})
    expect(creates()[1]![1]).toMatchObject({ access: { mode: 'this_computer' } })
  })

  it('with this computer the only device, no Devices step: Create bot is on Runs on and the bot is this computer\'s alone', async () => {
    choicesWith()
    await open([])
    await toRunsOn('Remind me to water the plants.')
    expect(stepLabels()).toEqual(['Look', 'What it does', 'Runs on'])
    expect(dialog()!.querySelector('[data-testid="bot-new-devices"]')).toBeNull()
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).toMatchObject({ access: { mode: 'this_computer' } })
  })

  it('has no Devices step with a home that can\'t take the choice at creation, and sends none', async () => {
    // The default service here answers model choices without `reachOnCreate`: one from before this choice.
    await open([])
    await toRunsOn('Remind me to water the plants.')
    expect(dialog()!.querySelector('[data-testid="bot-new-devices"]')).toBeNull()
    expect(dialog()!.textContent).not.toMatch(/device|everywhere/i)
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).not.toHaveProperty('access')
    expect(creates()[0]![1]).not.toHaveProperty('sandbox')
  })

  it('with a home that takes it, a Sandbox step after Runs on: off at first, and what is set there goes with the create', async () => {
    vi.mocked(fake.client.modelChoices).mockImplementation(async () => ({ models: [{ model: 'sonnet', label: 'Claude · sonnet' }], computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }], sandboxOnCreate: true }))
    await open([])
    await toRunsOn('Remind me to water the plants.')
    expect(stepLabels()).toEqual(['Look', 'What it does', 'Runs on', 'Sandbox'])
    await click(nextButton())
    expect(stepNow()).toBe('sandbox')
    const sandbox = () => dialog()!.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Limit commands"]')!
    const choice = (name: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>('[data-testid="bot-sandbox-network"] [role="radio"]')].find((element) => element.textContent === name)!
    expect(sandbox().getAttribute('aria-checked')).toBe('false')
    expect(choice('Public web').getAttribute('aria-checked')).toBe('true')
    expect(choice('Blocked').disabled).toBe(true)
    await click(sandbox())
    await click(choice('Blocked'))
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]![1]).toMatchObject({ sandbox: { sandbox: 'on', network: { kind: 'blocked' } } })
  })


  it('says so on Runs on when the picked model is gone by Create bot, and shows it as not available now', async () => {
    await open([])
    await toRunsOn('Remind me to water the plants.')
    await click(modelPicker())
    await pickOption('Claude · sonnet')
    vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('The model you picked is not available now. Pick another one, or By usage.'), { code: 'model_unavailable' }))
    vi.mocked(fake.client.modelChoices).mockImplementationOnce(async () => ({ models: [], computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }] }))
    await click(createButton())
    await act(async () => {})
    expect(stepNow()).toBe('runsOn')
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('The model you picked is not available now. Pick another one, or By usage.')
    expect(dialog()?.querySelector('[data-testid="bot-new-runs-on"]')?.textContent).toContain('sonnet (not available now)')
    expect(useChatsStore.getState().activeBotId).toBeNull()
  })

  it('goes back to What it does with the service’s own words when it refuses the sentence', async () => {
    await open([])
    await toRunsOn('Watch for cheap flights.')
    vi.mocked(fake.client.create).mockRejectedValueOnce({ code: 'invalid_params', message: 'Say what the bot should do in 1 to 500 characters.' })
    await click(createButton())
    await act(async () => {})
    expect(stepNow()).toBe('about')
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('Say what the bot should do in 1 to 500 characters.')
    expect(textBox().value).toBe('Watch for cheap flights.')
    // Moving on clears it; it was the sentence's.
    await click(nextButton())
    expect(dialog()?.querySelector('[role="alert"]')).toBeNull()
  })

  it('has two steps with an older service, Create bot on What it does, and creates by usage as before', async () => {
    vi.mocked(fake.client.modelChoices).mockRejectedValue(Object.assign(new Error('Unknown method'), { code: 'method_not_found' }))
    await open([])
    expect(stepLabels()).toEqual(['Look', 'What it does'])
    await click(nextButton())
    expect(stepNow()).toBe('about')
    expect(nextButton()).toBeUndefined()
    expect(dialog()!.querySelector('[data-testid="bot-new-runs-on"]')).toBeNull()
    expect(createButton()?.disabled).toBe(true)
    await type(textBox(), 'Remind me to water the plants.')
    // Cmd/Ctrl+Enter in the sentence is Create bot here.
    await keyDown(textBox(), { key: 'Enter', metaKey: true })
    await act(async () => {})
    expect(creates()).toHaveLength(1)
    expect(creates()[0]![1]).not.toHaveProperty('model')
  })

  it('lists the person’s other computers greyed, as About does', async () => {
    vi.mocked(fake.client.modelChoices).mockImplementation(async () => ({ models: [], computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }, { id: 'nod_laptop', name: 'Laptop', unavailable: 'A bot runs on the computer that holds it.' }] }))
    await open([])
    await toRunsOn('Remind me to water the plants.')
    await click(dialog()!.querySelector<HTMLElement>('[aria-label="New bot\'s computer"]')!)
    const laptop = [...document.querySelectorAll('[role="option"]')].find((option) => option.textContent?.includes('Laptop'))
    expect(laptop?.getAttribute('aria-disabled')).toBe('true')
    expect(laptop?.textContent).toContain('A bot runs on the computer that holds it.')
  })

  it('starts with a look the other bots don’t wear', async () => {
    await open([summary('a', { look: { colour: 'coral', accessory: 'none' } }), summary('b', { look: { colour: 'teal', accessory: 'headphones' } })])
    expect(picked('bot-look-accessory')).not.toMatch(/^(None|Headphones)$/)
    expect(picked('bot-look-colour')).toBeTruthy()
  })

  it('changes the look by colour, accessory and Shuffle', async () => {
    await open([])
    const box = dialog()!
    await click(box.querySelector<HTMLElement>('[aria-label="Purple"]')!)
    await click(box.querySelector<HTMLElement>('[aria-label="Crown"]')!)
    expect([picked('bot-look-colour'), picked('bot-look-accessory')]).toEqual(['Purple', 'Crown'])
    expect(box.querySelector('.bot-look-picker__preview .bot-face')?.getAttribute('data-colour')).toBe('purple')
    await click([...box.querySelectorAll<HTMLElement>('button')].find((element) => element.textContent?.trim() === 'Shuffle'))
    expect([picked('bot-look-colour'), picked('bot-look-accessory')]).not.toEqual(['Purple', 'Crown'])
  })

  it('moves past What it does only with a sentence, then Create bot opens the chat with its first message', async () => {
    await open([])
    await click(nextButton())
    expect(nextButton()?.disabled).toBe(true)
    await type(textBox(), '   ')
    expect(nextButton()?.disabled).toBe(true)
    // Enter in the name with no sentence yet goes to the sentence, not on.
    await pressEnterIn(nameBox())
    expect(stepNow()).toBe('about')
    expect(document.activeElement).toBe(textBox())
    expect(stepTab('Runs on').disabled).toBe(true)
    await type(textBox(), 'Every morning, tell me which emails need a reply.')
    expect(nextButton()?.disabled).toBe(false)
    await click(nextButton())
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

  it('moves on with Enter in the name and Cmd/Ctrl+Enter in the sentence', async () => {
    await open([])
    await click(nextButton())
    await type(textBox(), 'Remind me to water the plants.')
    await pressEnterIn(nameBox())
    expect(stepNow()).toBe('runsOn')
    await click(backButton())
    await keyDown(textBox(), { key: 'Enter', ctrlKey: true })
    expect(stepNow()).toBe('runsOn')
    // A plain Enter in the sentence is a new line, not a step.
    await click(backButton())
    await keyDown(textBox(), { key: 'Enter' })
    expect(stepNow()).toBe('about')
    expect(creates()).toHaveLength(0)
  })

  it('sends the name when one is given', async () => {
    await open([])
    await click(nextButton())
    await type(nameBox(), '  Garden  ')
    await toRunsOn('Remind me to water the plants.')
    await click(createButton())
    await act(async () => {})
    expect(creates()[0]?.[1]).toMatchObject({ name: 'Garden' })
  })

  it('opens from Automations on What it does with the automation’s words, and hands the bot back', async () => {
    const onCreated = vi.fn()
    await act(async () => useChatsStore.getState().activate('p1'))
    await act(async () => root.render(createElement(NewBotDialog, { initialDescription: 'Every Friday, sum up my week.', onCreated })))
    expect(stepNow()).toBe('about')
    expect(textBox().value).toBe('Every Friday, sum up my week.')
    expect(document.activeElement).toBe(nameBox())
    await click(nextButton())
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
    await toRunsOn('Watch for cheap flights.')
    await act(async () => { createButton()!.click(); createButton()!.click() })
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    const busy = [...dialog()!.querySelectorAll('button')].find((element) => element.textContent?.includes('Creating…')) as HTMLButtonElement
    expect(busy?.disabled).toBe(true)
    expect(backButton()?.disabled).toBe(true)
    expect(creates()).toHaveLength(1)
    await act(async () => pending.resolve(summary('new1', { name: 'Flight deals' })))
    await act(async () => {})
    expect(dialog()).toBeNull()
    expect(useChatsStore.getState().activeBotId).toBe('new1')
  })

  it('says in plain words when the create fails, keeps everything put in, and a retry reuses the request', async () => {
    await open([])
    await fillIn()
    await click(nextButton())
    vi.mocked(fake.client.create).mockRejectedValueOnce({ code: 'platform_request_failed', message: 'Something went wrong. Please try again or report this error. Reference: 1234' })
    await click(createButton())
    await act(async () => {})
    // No step can fix this one: it stays where Create bot was pressed.
    expect(stepNow()).toBe('runsOn')
    const alert = dialog()?.querySelector('[role="alert"]')?.textContent ?? ''
    expect(alert).toBe('Mousse couldn’t finish making the bot. What you wrote is kept: press Create bot to try again.')
    expect(alert).not.toMatch(/Reference|Something went wrong/)
    expect(useChatsStore.getState().activeBotId).toBeNull()
    expect(await filledIn()).toEqual(FILLED)
    await click(nextButton())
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
    await toRunsOn('Every morning, tell me which emails need a reply.')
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
  it('moving back and forth between the steps', async () => {
    await open([])
    await fillIn()
    await click(nextButton())
    await click(backButton())
    await click(backButton())
    expect(stepNow()).toBe('look')
    expect([picked('bot-look-colour'), picked('bot-look-accessory')]).toEqual(['Purple', 'Crown'])
    await click(nextButton())
    expect([nameBox().value, textBox().value]).toEqual(['Garden', 'Remind me to water the plants.'])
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

  it('ignores a click beside it once something is put in, and Close keeps it, and its step, for next time', async () => {
    await open([])
    // Moving to a step is not putting anything in.
    await click(nextButton())
    await mouseDown(backdrop())
    expect(dialog()).toBeNull()
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    await click(stepTab('Look'))
    await fillIn()
    await mouseDown(backdrop())
    expect(dialog()).not.toBeNull()
    await click(dialog()!.querySelector<HTMLElement>('[aria-label="Close"]')!)
    expect(dialog()).toBeNull()
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    expect(stepNow()).toBe('about')
    expect(await filledIn()).toEqual(FILLED)
  })

  it('starts empty again, on Look, once the bot is made', async () => {
    await open([])
    await fillIn()
    await click(nextButton())
    await click(createButton())
    await act(async () => {})
    expect(dialog()).toBeNull()
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    expect(stepNow()).toBe('look')
    await click(nextButton())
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
    await toRunsOn('Remind me to water the plants.')
    expect(labels()).toEqual(['Computer', 'Talk', 'Work'])
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe('New bot\'s Talk model: Pick a model')
    // The step's first focusable control: Talk's picker (one computer is plain text).
    expect(document.activeElement).toBe(rowPicker('Talk'))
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
    await toRunsOn('Remind me to water the plants.')
    await click(rowPicker('Talk'))
    expect(menu()).not.toBeNull()
    await keyDown((document.activeElement as HTMLElement | null) ?? document.body, { key: 'Escape' })
    expect(menu()).toBeNull()
    expect(dialog()).not.toBeNull()
  })

  it('Advanced fits in the step: each kind of work, starting from Work\'s pick', async () => {
    withRows()
    await open([])
    await toRunsOn('Remind me to water the plants.')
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
    await toRunsOn('Remind me to water the plants.')
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe('New bot\'s Talk model: Opus · Medium on Claude Code')
    expect(rowPicker('Work')?.getAttribute('aria-label')).toBe('New bot\'s Work model: Pick a model')
    expect(createButton()?.disabled).toBe(true)
  })

  it('a pick refused by Create bot returns to Runs on with the message, and that row is empty again', async () => {
    withRows()
    await open([])
    await toRunsOn('Remind me to water the plants.')
    await pick('Talk', 'Claude Code')
    await pick('Work', 'Anthropic API')
    vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('The model you picked is not available now. Pick another one.'), { code: 'model_unavailable' }))
    // The key is gone by then.
    withRows({}, [PROVIDERS[0]!])
    await click(createButton())
    await act(async () => {})
    expect(stepNow()).toBe('runsOn')
    expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe('The model you picked is not available now. Pick another one.')
    expect(rowPicker('Work')?.getAttribute('aria-label')).toBe('New bot\'s Work model: Pick a model')
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe('New bot\'s Talk model: Opus · Medium')
    expect(createButton()?.disabled).toBe(true)
  })

  // A refused pick reads this computer's choices again: until that read answers, the picks read before (the refused one
  // among them) are not sent, by click or Ctrl+Enter, and a read that fails says so. An older service, which never had
  // choices to read, is a different case: it still creates by usage (the two-step test above).
  it('after a refused pick, this computer\'s choices are read again before Create bot or Ctrl+Enter sends anything, and a failed read says so', async () => {
    withRows()
    await open([])
    await toRunsOn('Remind me to water the plants.')
    await pick('Talk', 'Claude Code')
    await pick('Work', 'Claude Code')
    vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('The model you picked is not available now. Pick another one.'), { code: 'model_unavailable' }))
    const again = deferred<never>()
    vi.mocked(fake.client.modelChoices).mockImplementationOnce(() => again.promise)
    await click(createButton())
    await act(async () => {})
    expect(stepNow()).toBe('runsOn')
    // The read is on its way: the rows still show what was picked, and nothing goes.
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toContain('Opus')
    expect(createButton()?.disabled).toBe(true)
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    await act(async () => {})
    expect(vi.mocked(fake.client.create).mock.calls).toHaveLength(1)
    // It fails: said, with Try again, and still nothing goes.
    await act(async () => again.reject(Object.assign(new Error('No answer'), { code: 'service_timeout' })))
    await act(async () => {})
    expect(dialog()!.textContent).toContain('This computer’s models couldn’t be read. Create bot waits until they are.')
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    await act(async () => {})
    expect(vi.mocked(fake.client.create).mock.calls).toHaveLength(1)
    // Read again: Create bot goes with what this computer offers now.
    await click(buttonNamed('Try again'))
    await act(async () => {})
    expect(createButton()?.disabled).toBe(false)
    await click(createButton())
    await act(async () => {})
    expect(vi.mocked(fake.client.create).mock.calls).toHaveLength(2)
  })
})

describe('What should bots call you?', () => {
  const ownerBox = () => dialog()?.querySelector<HTMLInputElement>('#bot-new-owner-name') ?? null
  const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
  let record: Record<string, unknown>
  let calls: Array<[string, unknown]>
  let refuse: { code: string; message: string } | undefined
  /** Another window took the field first. */
  let claimedElsewhere: boolean
  /** Bots made before the name was saved, when it was. */
  let madeBefore: number | undefined
  let changed: ((settings: unknown) => void) | undefined
  /** The profile's record as the service keeps it, and what the dialog sends it (a new window: no claims yet). */
  function owner(initial: Record<string, unknown>) {
    record = initial
    calls = []
    refuse = undefined
    claimedElsewhere = false
    madeBefore = undefined
    forgetOwnerNameClaims()
    installPreload(fake, {
      settings: { get: async () => ({ profile: { ownerAddress: record } }), onChanged: (listener: (settings: unknown) => void) => { changed = listener; return () => { changed = undefined } } },
      platformRequest: {
        request: async (method: string, params: Record<string, unknown>) => {
          // Anything else the chat asks for is offline here, as without this stub.
          if (!method.startsWith('ownerAddress.')) throw new Error('offline')
          calls.push([method, params])
          if (method === 'ownerAddress.set') {
            madeBefore = creates().length
            if (refuse) throw refuse
            // A setup save keeps a name set since.
            if (params.setup && record.name !== null) return { saved: false, settings: { profile: { ownerAddress: record } } }
            record = { ...record, name: params.name }
            return { saved: true, settings: { profile: { ownerAddress: record } } }
          }
          const claimed = !claimedElsewhere && !record.newBotShown
          record = { ...record, newBotShown: true }
          return { claimed, settings: { profile: { ownerAddress: record } } }
        }
      }
    })
  }
  const UNSET = { name: null, invitation: null }

  it('asks on What it does while no name is set; the name is saved before the bot is made', async () => {
    owner(UNSET)
    await open([])
    await toAbout()
    await settle()
    expect(dialog()!.querySelector('label[for="bot-new-owner-name"]')?.textContent).toBe('What should bots call you?')
    expect(ownerBox()?.placeholder).toBe('Optional. Every bot will use this name.')
    expect(calls).toEqual([['ownerAddress.shown', { surface: 'newBot' }]])
    await type(ownerBox()!, '  Sam ')
    await toRunsOn('Sort my inbox.')
    // Back on What it does, the field and what was typed are still there.
    await click(backButton())
    expect(ownerBox()?.value).toBe('  Sam ')
    await click(nextButton())
    await click(createButton())
    await settle()
    expect(calls.at(-1)).toEqual(['ownerAddress.set', { name: 'Sam', setup: true }])
    expect(madeBefore).toBe(0)
    expect(creates()).toHaveLength(1)
  })

  it('shows only in the window that got it', async () => {
    owner(UNSET)
    claimedElsewhere = true
    await open([])
    await toAbout()
    await settle()
    expect(calls).toEqual([['ownerAddress.shown', { surface: 'newBot' }]])
    expect(ownerBox()).toBeNull()
  })

  it('a name saved since in Settings hides it, and the draft\'s old name is not sent', async () => {
    owner(UNSET)
    await open([])
    await toAbout()
    await settle()
    await type(ownerBox()!, 'Sam')
    await type(textBox(), 'Sort my inbox.')
    await act(async () => useBotsStore.getState().closeNewBot())
    // Settings, in this window or another, saves Alex.
    record = { ...record, name: 'Alex' }
    await act(async () => changed?.({ profile: { ownerAddress: record } }))
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    await settle()
    expect(ownerBox()).toBeNull()
    await click(nextButton())
    await click(createButton())
    await settle()
    expect(creates()).toHaveLength(1)
    expect(calls.map(([method]) => method)).toEqual(['ownerAddress.shown'])
  })

  it('a name typed there is kept through closing on Runs on, and saved on Create bot after the dialog opens again there', async () => {
    owner(UNSET)
    await open([])
    await toAbout()
    await settle()
    await type(ownerBox()!, 'Sam')
    await toRunsOn('Sort my inbox.')
    await act(async () => useBotsStore.getState().closeNewBot())
    await act(async () => useBotsStore.setState({ newBotOpen: true }))
    await settle()
    expect(stepNow()).toBe('runsOn')
    await click(createButton())
    await settle()
    expect(calls).toEqual([['ownerAddress.shown', { surface: 'newBot' }], ['ownerAddress.set', { name: 'Sam', setup: true }]])
    expect(creates()).toHaveLength(1)
  })

  it('after this window moves to another profile, that profile\'s own claim decides', async () => {
    const first = useAppStore.getState().profileId
    owner(UNSET)
    try {
      act(() => useAppStore.setState({ profileId: 'profile-a' }))
      await open([])
      await toAbout()
      await settle()
      expect(ownerBox()).not.toBeNull()
      await act(async () => useBotsStore.getState().closeNewBot())
      // Profile B, whose field another window got.
      record = { ...UNSET }
      claimedElsewhere = true
      act(() => useAppStore.setState({ profileId: 'profile-b' }))
      await act(async () => changed?.({ profile: { ownerAddress: record } }))
      await act(async () => useBotsStore.setState({ newBotOpen: true }))
      await settle()
      expect(stepNow()).toBe('about')
      expect(ownerBox()).toBeNull()
      expect(calls).toEqual([['ownerAddress.shown', { surface: 'newBot' }], ['ownerAddress.shown', { surface: 'newBot' }]])
    } finally {
      act(() => useAppStore.setState({ profileId: first }))
    }
  })

  it('an empty field saves nothing', async () => {
    owner(UNSET)
    await open([])
    await toRunsOn('Sort my inbox.')
    await click(createButton())
    await settle()
    expect(calls.map(([method]) => method)).toEqual(['ownerAddress.shown'])
    expect(creates()).toHaveLength(1)
  })

  it.each([
    ['a name is set', { name: 'Sam', invitation: null }],
    ['New bot asked before', { name: null, newBotShown: true, invitation: null }],
    ['a bot already asked in its chat', { name: null, invitation: { deliveryId: 'act-1', botId: 'ada', at: '2026-11-30T10:00:00.000Z', spentAt: '2026-11-30T10:00:05.000Z' } }]
  ])('is not there when %s', async (_label, initial) => {
    owner(initial)
    await open([])
    await toAbout()
    await settle()
    expect(textBox()).not.toBeNull()
    expect(ownerBox()).toBeNull()
    expect(calls).toEqual([])
  })

  it('is neither shown nor used up while the bot may live on another computer, all the way to a bot made there', async () => {
    owner(UNSET)
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    await open([])
    await toAbout()
    await settle()
    expect(ownerBox()).toBeNull()
    await toRunsOn('Sort my inbox.')
    await click(dialog()!.querySelector<HTMLElement>('[aria-label="Computer the new bot lives on"]')!)
    await pickOption('Laptop')
    await settle()
    await click(backButton())
    expect(ownerBox()).toBeNull()
    await click(nextButton())
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).toMatchObject({ node: 'nod_laptop' })
    expect(calls).toEqual([])
    expect(record.newBotShown).toBeUndefined()
  })

  it.each([
    ['a name it can\'t take', { code: 'invalid_params', message: 'the name is longer than 64 characters' }, 'What bots call you wasn\'t saved: the name is longer than 64 characters. Set it in Settings → General.'],
    ['a write that failed', { code: 'owner_name_not_saved', message: 'EIO: i/o error, rename' }, 'What bots call you wasn\'t saved. Set it in Settings → General.']
  ])('%s still makes the bot, and its new chat says so', async (_label, failure, said) => {
    owner(UNSET)
    await open([])
    await toAbout()
    await settle()
    await type(ownerBox()!, 'Sam')
    refuse = failure
    await toRunsOn('Sort my inbox.')
    await click(createButton())
    await settle()
    expect(creates()).toHaveLength(1)
    const { error, errorBotId } = useBotsStore.getState()
    expect(error).toBe(said)
    expect(errorBotId).toBe(useChatsStore.getState().activeBotId)
  })
})

describe('Lives on: a new bot made on another computer', () => {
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
    await toRunsOn('Sort my inbox.')
    expect(livesOn()?.textContent).toContain('This computer')
    // Lives on names the computer: no Computer row beside it.
    expect(dialog()!.querySelector('.bot-new-runs-on-computer')).toBeNull()
    await click(livesOn()!)
    expect(optionsShown()).toEqual([['This computer', null], ['Laptop', null], ['Server · offline', 'true']])
  })

  it('offers the computer picked its models as it lists them, even one this computer hides on an entry of the same id', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    choicesByComputer()
    useProviderSnapshotsStore.setState({
      profileId: useAppStore.getState().profileId,
      scopes: { device: { loading: false, snapshots: [snapshot({ models: { entries: [model('opus', { hidden: true }), model('sonnet')], source: 'live' } })] } }
    })
    try {
      await open([])
      await toRunsOn('Sort my inbox.')
      await onLaptop()
    } finally {
      useProviderSnapshotsStore.setState({ profileId: null, scopes: {} })
    }
  })

  it('is not there without such a computer: the bot is made here, as before', async () => {
    choicesByComputer()
    await open([])
    await toRunsOn('Sort my inbox.')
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
    await toRunsOn('Sort my inbox.')
    expect(stepLabels()).toEqual(['Look', 'What it does', 'Runs on'])
    await onLaptop()
    expect(vi.mocked(fake.client.modelChoices).mock.calls).toEqual([[undefined], ['nod_laptop']])
    // The laptop's other devices: a Devices step, with the laptop and this computer always on.
    expect(stepLabels()).toEqual(['Look', 'What it does', 'Runs on', 'Devices'])
    await click(nextButton())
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
    await toRunsOn('Sort my inbox.')
    await onLaptop()
    await click(nextButton())
    await click(deviceSwitch('Pocket')!)
    await click(stepTab('Runs on'))
    await click(livesOn()!)
    await pickOption('This computer')
    await settle()
    expect(vi.mocked(fake.client.modelChoices).mock.calls.at(-1)).toEqual([undefined])
    expect(stepLabels()).toEqual(['Look', 'What it does', 'Runs on'])
    expect(rowPicker('Talk')?.getAttribute('aria-label')).toBe("New bot's Talk model: Pick a model")
    await pickBoth('Sonnet')
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).not.toHaveProperty('node')
    expect(creates()[0]![1]).toMatchObject({ slots: { talk: SONNET, light: SONNET, medium: SONNET, hard: SONNET }, access: { mode: 'this_computer' } })
  })

  // #2746: these replace tests that expected the bot to be made on this computer instead. The computer picked stays
  // picked; Create bot (and Ctrl+Enter) waits for it and never sends the bot anywhere else.
  it.each([
    ['goes offline', [{ node: 'nod_laptop', name: 'Laptop', offline: true }], 'Laptop is offline. Create bot waits until it’s back, or pick another computer.', 'Laptop · offline'],
    ['lowers this computer to Use', [], 'Laptop no longer gives this computer Full bot access. Pick another computer to create the bot.', 'Laptop · no access']
  ])('the computer picked %s before Create bot: it stays picked, Create bot waits, and nothing is made on this computer', async (_case, after, notice, shown) => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    choicesByComputer()
    await open([])
    await toRunsOn('Sort my inbox.')
    await onLaptop()
    await click(nextButton())
    await click(deviceSwitch('Pocket')!)
    await act(async () => { useBotsStore.setState({ remoteComputers: after }) })
    await settle()
    // Said on the last step, where Create bot is, and the button waits; Ctrl+Enter sends nothing either.
    expect(stepNow()).toBe('devices')
    expect(dialog()!.textContent).toContain(notice)
    expect(createButton()?.disabled).toBe(true)
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    await settle()
    expect(creates()).toEqual([])
    // Still the laptop's: its models and devices stay, and this computer's models are never asked for.
    expect(useBotsStore.getState().newBotDraft).toMatchObject({ node: 'nod_laptop', devices: ['nod_pocket'], slots: { talk: OPUS, light: OPUS, medium: OPUS, hard: OPUS } })
    expect(vi.mocked(fake.client.modelChoices).mock.calls.at(-1)).toEqual(['nod_laptop'])
    await click(stepTab('Runs on'))
    expect(livesOn()?.textContent).toContain(shown)
    // Back: its models are read again, and Create bot sends the bot there.
    await act(async () => { useBotsStore.setState({ remoteComputers: [{ node: 'nod_laptop', name: 'Laptop' }] }) })
    await settle()
    expect(vi.mocked(fake.client.modelChoices).mock.calls.at(-1)).toEqual(['nod_laptop'])
    await click(nextButton())
    await click(createButton())
    await settle()
    expect(creates()).toHaveLength(1)
    expect(creates()[0]![1]).toMatchObject({ node: 'nod_laptop', access: { mode: 'chosen', nodes: ['nod_pocket'] } })
  })

  it('a computer whose models are not read: it stays picked, Create bot waits, and Try again reads them', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    choicesByComputer()
    await open([])
    await toRunsOn('Sort my inbox.')
    vi.mocked(fake.client.modelChoices).mockRejectedValueOnce(Object.assign(new Error('No answer'), { code: 'timeout' }))
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    expect(dialog()!.textContent).toContain('Laptop didn’t answer. Create bot waits until it does, or pick another computer.')
    expect(livesOn()?.textContent).toContain('Laptop')
    expect(createButton()?.disabled).toBe(true)
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    await settle()
    expect(creates()).toEqual([])
    await click(buttonNamed('Try again'))
    await settle()
    await pickBoth('Opus')
    await click(nextButton())
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).toMatchObject({ node: 'nod_laptop' })
  })

  // Reads of the choices answer in any order: only the newest, for the computer still picked, is applied.
  it('an older read of another computer\'s models that answers last changes nothing: the computer picked now keeps its models and Create bot', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }, { node: 'nod_server', name: 'Server' }]
    const laptopLate = deferred<never>()
    const server = deferred<never>()
    let laptopReads = 0
    vi.mocked(fake.client.modelChoices).mockImplementation(async (node?: string) => {
      if (node === 'nod_laptop') return (laptopReads += 1) === 1 ? Promise.reject(Object.assign(new Error('No answer'), { code: 'timeout' })) : laptopLate.promise
      if (node === 'nod_server') return server.promise
      return { models: [], providers: provider('Desk', 'sonnet'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }] } as never
    })
    await open([])
    await toRunsOn('Sort my inbox.')
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    // Try again on the laptop, then the server picked while that read is still on its way.
    await click(buttonNamed('Try again'))
    await click(livesOn()!)
    await pickOption('Server')
    await act(async () => server.resolve({ models: [], providers: provider('Server', 'sonnet'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Server' }] } as never))
    await settle()
    // The laptop answers last, with picks of its own to start from.
    await act(async () => laptopLate.resolve({ models: [], providers: provider('Laptop', 'opus'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }], last: { talk: OPUS, light: OPUS, medium: OPUS, hard: OPUS } } as never))
    await settle()
    expect(useBotsStore.getState().newBotDraft).toMatchObject({ node: 'nod_server', slots: { talk: null, light: null, medium: null, hard: null } })
    await pickBoth('Sonnet')
    expect(createButton()?.disabled).toBe(false)
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).toMatchObject({ node: 'nod_server', slots: { talk: SONNET, light: SONNET, medium: SONNET, hard: SONNET } })
  })

  it('back online, the computer picked is read again before Create bot or Ctrl+Enter sends anything: its models may have changed', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    choicesByComputer()
    await open([])
    await toRunsOn('Sort my inbox.')
    await onLaptop()
    await click(nextButton())
    expect(stepNow()).toBe('devices')
    await act(async () => { useBotsStore.setState({ remoteComputers: [{ node: 'nod_laptop', name: 'Laptop', offline: true }] }) })
    await settle()
    // Back, with its read still on its way: the picks from before still show, and nothing is sent.
    const read = deferred<never>()
    vi.mocked(fake.client.modelChoices).mockImplementationOnce(() => read.promise)
    await act(async () => { useBotsStore.setState({ remoteComputers: [{ node: 'nod_laptop', name: 'Laptop' }] }) })
    await settle()
    expect(createButton()?.disabled).toBe(true)
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    await settle()
    expect(creates()).toEqual([])
    await act(async () => read.resolve({ models: [], providers: provider('Laptop', 'opus'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }], reachOnCreate: true,
      devices: [{ node: 'nod_desk', name: 'Desk', kind: 'computer', caller: true }, { node: 'nod_pocket', name: 'Pocket', kind: 'phone' }] } as never))
    await settle()
    expect(createButton()?.disabled).toBe(false)
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).toMatchObject({ node: 'nod_laptop', slots: { talk: OPUS } })
  })

  it('the laptop, another computer, then the laptop again: Ctrl+Enter sends nothing until the laptop\'s models are read again', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }, { node: 'nod_server', name: 'Server' }]
    choicesByComputer()
    await open([])
    await toRunsOn('Sort my inbox.')
    await onLaptop()
    const server = deferred<never>(), laptopAgain = deferred<never>()
    vi.mocked(fake.client.modelChoices).mockImplementationOnce(() => server.promise).mockImplementationOnce(() => laptopAgain.promise)
    await click(livesOn()!)
    await pickOption('Server')
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    await settle()
    expect(creates()).toEqual([])
    await act(async () => laptopAgain.resolve({ models: [], providers: provider('Laptop', 'opus'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }] } as never))
    await settle()
    await pickBoth('Opus')
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    await settle()
    expect(creates()).toHaveLength(1)
    expect(creates()[0]![1]).toMatchObject({ node: 'nod_laptop', slots: { talk: OPUS, medium: OPUS } })
  })

  it('an older read of the same computer that fails after a newer one answered does not say it didn\'t answer', async () => {
    fake.remoteComputers = [{ node: 'nod_laptop', name: 'Laptop' }]
    const older = deferred<never>()
    const newer = deferred<never>()
    let laptopReads = 0
    vi.mocked(fake.client.modelChoices).mockImplementation(async (node?: string) => {
      if (node !== 'nod_laptop') return { models: [], providers: provider('Desk', 'sonnet'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }] } as never
      laptopReads += 1
      return laptopReads === 1 ? Promise.reject(Object.assign(new Error('No answer'), { code: 'timeout' })) : laptopReads === 2 ? older.promise : newer.promise
    })
    await open([])
    await toRunsOn('Sort my inbox.')
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    // Try again twice: the second answers first, then the first fails.
    await click(buttonNamed('Try again'))
    await click(buttonNamed('Try again'))
    await act(async () => newer.resolve({ models: [], providers: provider('Laptop', 'opus'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }] } as never))
    await settle()
    await act(async () => older.reject(Object.assign(new Error('No answer'), { code: 'timeout' })))
    await settle()
    expect(dialog()!.textContent).not.toContain('didn’t answer')
    await pickBoth('Opus')
    expect(createButton()?.disabled).toBe(false)
    await click(createButton())
    await settle()
    expect(creates()[0]![1]).toMatchObject({ node: 'nod_laptop' })
  })
})

describe('A create the other computer did not confirm (#2746)', () => {
  const livesOn = () => dialog()!.querySelector<HTMLElement>('[aria-label="Computer the new bot lives on"]')
  const settle = async () => { for (let turn = 0; turn < 4; turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
  /** Waits (real time, a few ms per turn) until `done` holds: the re-check runs on a timer. */
  const until = async (done: () => boolean) => {
    for (let turn = 0; turn < 200 && !done(); turn += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
    expect(done()).toBe(true)
  }
  const LAPTOP = { node: 'nod_laptop', name: 'Laptop' }
  const OPUS = { instanceId: 'claude', model: 'opus' }
  const provider = (label: string, id: string) => [{ id: 'claude', instanceId: 'claude', label: `${label} Claude`, models: [{ id, label: id === 'opus' ? 'Opus' : 'Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', thinkingOff: false }] }]
  const choicesByComputer = () => vi.mocked(fake.client.modelChoices).mockImplementation(async (node?: string) => (node === 'nod_laptop'
    ? { models: [], providers: provider('Laptop', 'opus'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }] }
    : { models: [], providers: provider('Desk', 'sonnet'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }] }) as never)
  const sentNote = () => dialog()?.querySelector('[data-testid="bot-new-sent"]')?.textContent
  /** What New bot shows was sent, by row. */
  const sentRows = () => Object.fromEntries([...(dialog()?.querySelectorAll('.bot-new-sent-summary .bot-new-row') ?? [])].map((row) => [row.querySelector('dt')!.textContent, row.querySelector('dd')!.textContent]))
  const sentCalls = () => vi.mocked(fake.client.create).mock.calls.map(([input]) => input)
  /** The laptop's answer is lost with the create on its way, and the laptop goes offline. */
  const lostOnce = () => vi.mocked(fake.client.create).mockImplementationOnce(async () => {
    fake.remoteComputers = [{ ...LAPTOP, offline: true }]
    throw Object.assign(new Error('Laptop went offline before it confirmed this. It may have happened; check when it is back.'), { code: 'outcome_uncertain' })
  })
  /** New bot on the laptop, every field filled in, sent once and not confirmed (`lose`: how; `before`: just before it goes). */
  async function sentUnconfirmed(lose: () => void = lostOnce, before?: () => void) {
    fake.remoteComputers = [LAPTOP]
    choicesByComputer()
    await open([])
    await fillIn()
    await click(nextButton())
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    await pick('Talk', 'Opus')
    await pick('Work', 'Opus')
    lose()
    before?.()
    await click(createButton())
    await settle()
  }

  beforeEach(() => { setNewBotRecheckForTests({ everyMs: 5, forMs: 400 }) })
  afterEach(() => { setNewBotRecheckForTests(null) })

  it('says so with what was sent, keeps it through draft changes and closing, and sends exactly that again once the computer is back', async () => {
    await sentUnconfirmed()
    const [first] = sentCalls()
    expect(first).toMatchObject({ node: 'nod_laptop', name: 'Garden', description: 'Remind me to water the plants.', slots: { talk: OPUS, light: OPUS, medium: OPUS, hard: OPUS } })
    // It says so, with what was sent in place of the steps, and its button asks again instead of making a bot.
    expect(stepNow()).toBe('sent')
    expect(stepLabels()).toEqual([])
    expect(sentRows()).toMatchObject({ Name: 'Garden', 'What it does': 'Remind me to water the plants.', 'Lives on': 'Laptop', Talk: expect.stringContaining('Opus'), Work: expect.stringContaining('Opus'), Devices: 'Laptop and this computer' })
    expect(sentNote()).toBe('Laptop didn’t confirm the new bot, so it may already be there. Mousse asks again once Laptop answers.')
    expect(createButton()).toBeUndefined()
    expect(buttonNamed('Try again')?.disabled).toBe(false)
    expect(useChatsStore.getState().activeBotId).toBeNull()
    // Whatever changes meanwhile (the draft, the computers, their models) is not what is sent again.
    await act(async () => {
      useBotsStore.getState().setNewBotDraft({ name: 'Other', description: 'Something else.', node: null, slots: null, devices: ['nod_pocket'] })
      useBotsStore.setState({ remoteComputers: [] })
    })
    vi.mocked(fake.client.modelChoices).mockImplementation(async () => { throw Object.assign(new Error('No answer'), { code: 'timeout' }) })
    // Closing and opening again keeps it.
    await click(dialog()!.querySelector<HTMLElement>('[aria-label="Close"]')!)
    expect(dialog()).toBeNull()
    await act(async () => useBotsStore.getState().openNewBot())
    expect(sentNote()).toContain('Laptop didn’t confirm the new bot')
    // The laptop answers again: the same request goes once more, to the laptop, and the bot it made opens.
    fake.remoteComputers = [LAPTOP]
    await until(() => sentCalls().length === 2)
    await settle()
    expect(sentCalls()[1]).toEqual(first)
    expect(useBotsStore.getState().newBotSent).toBeNull()
    expect(dialog()).toBeNull()
    expect(useChatsStore.getState().activeBotId).toBe('new1')
    expect(useBotsStore.getState().bots.find((bot) => bot.id === 'new1')?.lives).toEqual({ node: 'nod_laptop', name: 'Laptop', level: 'full' })
  })

  it('confirmed after New bot was closed: the bot is listed, and nothing opens', async () => {
    await sentUnconfirmed()
    await click(dialog()!.querySelector<HTMLElement>('[aria-label="Close"]')!)
    fake.remoteComputers = [LAPTOP]
    await until(() => sentCalls().length === 2)
    await settle()
    expect(useBotsStore.getState().bots.map((bot) => bot.id)).toContain('new1')
    expect(useBotsStore.getState().newBotOpen).toBe(false)
    expect(useChatsStore.getState().activeBotId).toBeNull()
  })

  it('still unconfirmed after the wait, and when asking again fails for another reason: says it may be made, and Try again sends the same request', async () => {
    await sentUnconfirmed()
    const [first] = sentCalls()
    // The laptop stays offline past the wait: nothing is sent by itself.
    await until(() => useBotsStore.getState().newBotSent?.phase === 'unresolved')
    expect(sentCalls()).toHaveLength(1)
    expect(sentNote()).toBe('Laptop didn’t confirm the new bot, so it may already be there. Try again asks with the same request, so it won’t make a second bot.')
    // Asked again while it is still offline, or this computer lost access meanwhile: still unknown, and said so.
    vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' }))
    await click(buttonNamed('Try again'))
    await settle()
    expect(sentNote()).toContain('Laptop didn’t confirm the new bot, so it may already be there.')
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe('Laptop is offline.')
    vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('Laptop no longer gives this computer Full bot access.'), { code: 'computer_forbidden' }))
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    await settle()
    expect(sentNote()).toContain('it may already be there')
    // Back: the same request, the same id, to the same computer.
    await click(buttonNamed('Try again'))
    await settle()
    expect(sentCalls()).toHaveLength(4)
    for (const again of sentCalls().slice(1)) expect(again).toEqual(first)
    expect(useChatsStore.getState().activeBotId).toBe('new1')
  })

  // The bridge's own codes for a request to this computer's service that failed in transit (requestErrors.ts).
  it.each(['service_timeout', 'service_connection_lost'])('a create that failed with %s on the way is unconfirmed, not an ordinary failure', async (code) => {
    // The laptop stays offline, so nothing asks again before the assertions.
    await sentUnconfirmed(() => vi.mocked(fake.client.create).mockImplementationOnce(async () => {
      fake.remoteComputers = [{ ...LAPTOP, offline: true }]
      throw Object.assign(new Error('Mousse stopped answering.'), { code })
    }))
    expect(sentNote()).toContain('Laptop didn’t confirm the new bot')
    expect(useBotsStore.getState().newBotSent?.clientRequestId).toBe(sentCalls()[0]!.clientRequestId)
  })

  it.each(['by itself', 'with Try again'])('asked again %s and refused for its model: back on Runs on with that computer\'s models read again, so another can be picked', async (how) => {
    // The laptop stays online throughout: only the answer was lost. With Try again, nothing asks by itself first.
    if (how === 'with Try again') setNewBotRecheckForTests({ everyMs: 10_000, forMs: 20_000 })
    let reads = 0
    await sentUnconfirmed(() => vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('No answer'), { code: 'outcome_uncertain' })), () => {
      // From this create on, the laptop offers Sonnet, not Opus, and refuses the request asked again for it.
      vi.mocked(fake.client.create).mockRejectedValueOnce(Object.assign(new Error('That model isn’t available now.'), { code: 'model_unavailable' }))
      vi.mocked(fake.client.modelChoices).mockImplementation(async (node?: string) => ({ models: [], providers: provider(node === 'nod_laptop' ? 'Laptop' : 'Desk', 'sonnet'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }] }) as never)
      reads = vi.mocked(fake.client.modelChoices).mock.calls.length
    })
    if (how === 'with Try again') await click(buttonNamed('Try again'))
    await until(() => sentCalls().length === 2 && useBotsStore.getState().newBotSent === null)
    await settle()
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe('That model isn’t available now.')
    expect(stepNow()).toBe('runsOn')
    expect(livesOn()?.textContent).toContain('Laptop')
    expect(vi.mocked(fake.client.modelChoices).mock.calls.slice(reads)).toContainEqual(['nod_laptop'])
    await pick('Talk', 'Sonnet')
    await pick('Work', 'Sonnet')
    await click(createButton())
    await settle()
    expect(sentCalls()[2]).toMatchObject({ node: 'nod_laptop', slots: { talk: { model: 'sonnet' }, medium: { model: 'sonnet' } } })
  })

  it('reopened while that computer is offline: the summary shows what was sent from the last step, devices too, and a later offer does not change it', async () => {
    fake.remoteComputers = [LAPTOP]
    vi.mocked(fake.client.modelChoices).mockImplementation(async (node?: string) => (node === 'nod_laptop'
      ? { models: [], providers: provider('Laptop', 'opus'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }], reachOnCreate: true, devices: [{ node: 'nod_pocket', name: 'Pocket', kind: 'phone' }] }
      : { models: [], providers: provider('Desk', 'sonnet'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }] }) as never)
    await open([])
    await fillIn()
    await click(nextButton())
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    await pick('Talk', 'Opus')
    await pick('Work', 'Opus')
    await click(nextButton())
    expect(stepNow()).toBe('devices')
    await click(dialog()!.querySelector<HTMLElement>('[role="switch"][aria-label^="Pocket reaches"]')!)
    lostOnce()
    await click(createButton())
    await settle()
    const [first] = sentCalls()
    await click(dialog()!.querySelector<HTMLElement>('[aria-label="Close"]')!)
    await act(async () => useBotsStore.setState({ remoteComputers: [{ ...LAPTOP, offline: true }] }))
    await act(async () => useBotsStore.getState().openNewBot())
    await settle()
    expect(sentRows()).toMatchObject({ 'Lives on': 'Laptop', Devices: 'Laptop, this computer and 1 other device' })
    expect(sentRows().Talk).toContain('pus')
    // Back, offering Sonnet only: its read changes the draft's rows, not what was sent or what is shown.
    vi.mocked(fake.client.modelChoices).mockImplementation(async () => ({ models: [], providers: provider('Laptop', 'sonnet'), computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Laptop' }] }) as never)
    await act(async () => useBotsStore.setState({ remoteComputers: [LAPTOP] }))
    await settle()
    expect(sentRows().Talk).toContain('opus')
    await click(buttonNamed('Try again'))
    await settle()
    expect(sentCalls()[1]).toEqual(first)
    expect(first).toMatchObject({ slots: { talk: OPUS }, access: { mode: 'chosen', nodes: ['nod_pocket'] } })
  })

  it('a model menu left open closes once Create bot sends, and stays closed once the create is unconfirmed', async () => {
    fake.remoteComputers = [LAPTOP]
    choicesByComputer()
    await open([])
    await fillIn()
    await click(nextButton())
    await click(livesOn()!)
    await pickOption('Laptop')
    await settle()
    await pick('Talk', 'Opus')
    await pick('Work', 'Opus')
    const pending = deferred<never>()
    vi.mocked(fake.client.create).mockImplementationOnce(() => pending.promise)
    await click(rowPicker('Talk')!)
    expect(document.querySelectorAll('[role="option"]').length).toBeGreaterThan(0)
    await keyDown(dialog()!.querySelector('form')!, { key: 'Enter', ctrlKey: true })
    expect(sentCalls()).toHaveLength(1)
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0)
    const rows = useBotsStore.getState().newBotDraft.slots
    await act(async () => { fake.remoteComputers = [{ ...LAPTOP, offline: true }]; pending.reject(Object.assign(new Error('No answer'), { code: 'outcome_uncertain' })) })
    await settle()
    expect(useBotsStore.getState().newBotDraft.slots).toBe(rows)
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(0)
    expect(sentRows().Talk).toContain('Opus')
  })

  it('Make a new request: the draft can change, says the first may still have made a bot, and the next create is a new request', async () => {
    await sentUnconfirmed()
    const [first] = sentCalls()
    await click(buttonNamed('Make a new request'))
    expect(dialog()!.textContent).toContain('The earlier request may still have made a bot on Laptop.')
    expect(useBotsStore.getState().newBotSent).toBeNull()
    // Picking this computer is the owner's own choice now.
    await click(livesOn()!)
    await pickOption('This computer')
    await settle()
    await pick('Talk', 'Sonnet')
    await pick('Work', 'Sonnet')
    await click(createButton())
    await settle()
    const second = sentCalls()[1]!
    expect(second).not.toHaveProperty('node')
    expect(second.clientRequestId).not.toBe(first!.clientRequestId)
    expect(useChatsStore.getState().activeBotId).toBe('new1')
  })

  it('a list still on its way when the wait runs out sends nothing when it answers: the wait ends on time', async () => {
    setNewBotRecheckForTests({ everyMs: 5, forMs: 300 })
    // Every list from just before the create hangs, so the first check is on its way when the wait ends.
    const slow = deferred<{ bots: never[]; computers: typeof LAPTOP[] }>()
    let lists = 0
    await sentUnconfirmed(lostOnce, () => {
      lists = vi.mocked(fake.client.remoteList).mock.calls.length
      vi.mocked(fake.client.remoteList).mockImplementation(() => slow.promise)
    })
    // The refresh after the failure asks once; the check asks again and waits (one past the wait asks nothing).
    await until(() => vi.mocked(fake.client.remoteList).mock.calls.length >= lists + 2)
    await until(() => useBotsStore.getState().newBotSent?.phase === 'unresolved')
    expect(sentNote()).toContain('Try again asks with the same request')
    // The laptop answers that list at last: still nothing is sent by itself.
    await act(async () => slow.resolve({ bots: [], computers: [LAPTOP] }))
    await settle()
    expect(sentCalls()).toHaveLength(1)
    expect(useBotsStore.getState().newBotSent?.phase).toBe('unresolved')
  })

  it('the ask by itself refused before it was sent (offline again by then) waits again, and asks with the same request once the computer is back', async () => {
    setNewBotRecheckForTests({ everyMs: 5, forMs: 2_000 })
    await sentUnconfirmed()
    const [first] = sentCalls()
    // The list says the laptop is back, but it is gone again when the ask goes: refused before anything is sent.
    vi.mocked(fake.client.create).mockImplementationOnce(async () => {
      fake.remoteComputers = [{ ...LAPTOP, offline: true }]
      throw Object.assign(new Error('Laptop is offline.'), { code: 'computer_offline' })
    })
    fake.remoteComputers = [LAPTOP]
    await until(() => sentCalls().length === 2 && useBotsStore.getState().newBotSent?.phase === 'waiting')
    expect(sentNote()).toContain('Mousse asks again once Laptop answers')
    // Back for good, within the same wait: the same request again, which makes the bot.
    fake.remoteComputers = [LAPTOP]
    await until(() => sentCalls().length === 3 && useBotsStore.getState().newBotSent === null)
    for (const again of sentCalls().slice(1)) expect(again).toEqual(first)
    expect(useBotsStore.getState().bots.map((bot) => bot.id)).toContain('new1')
  })

  describe('opened from Automations: a bot goes back only to the automation it was sent for', () => {
    const textNow = () => useBotsStore.getState().newBotDraft.description
    /** New bot as an automation mounts it, with its own words and its own hand for the bot. */
    const mountFor = async (words: string, onCreated: (bot: unknown) => void, onClose = () => {}) => {
      await act(async () => root.render(createElement(NewBotDialog, { initialDescription: words, onCreated, onClose })))
    }
    /** Automation A's New bot sends a create to the laptop that is not confirmed. */
    async function sentForA(onA: (bot: unknown) => void, onClose = () => {}) {
      fake.remoteComputers = [LAPTOP]
      choicesByComputer()
      await act(async () => useChatsStore.getState().activate('p1'))
      await mountFor('Water the plants for A.', onA, onClose)
      expect(stepNow()).toBe('about')
      await click(nextButton())
      await click(livesOn()!)
      await pickOption('Laptop')
      await settle()
      await pick('Talk', 'Opus')
      await pick('Work', 'Opus')
      lostOnce()
      await click(createButton())
      await settle()
      expect(sentNote()).toContain('Laptop didn’t confirm the new bot')
    }

    it.each(['closed', 'unmounted'])('A\'s New bot %s, then B\'s opened: A\'s bot confirmed there is not handed to B, and B gets its own words after', async (how) => {
      const onA = vi.fn(), onB = vi.fn()
      await sentForA(onA, () => { void root.render(null) })
      if (how === 'closed') await click(dialog()!.querySelector<HTMLElement>('[aria-label="Close"]')!)
      else await act(async () => root.render(null))
      expect(dialog()).toBeNull()
      await mountFor('Summarise my mail for B.', onB)
      // B shows A's request as it was sent, not B's words, until it is settled.
      expect(sentNote()).toContain('Laptop didn’t confirm the new bot')
      expect(textNow()).toBe('Water the plants for A.')
      // Asked again from B, and confirmed: A's bot is listed, and handed to neither.
      fake.remoteComputers = [LAPTOP]
      await click(buttonNamed('Try again'))
      await settle()
      expect(sentCalls()).toHaveLength(2)
      expect(useBotsStore.getState().bots.map((bot) => bot.id)).toContain('new1')
      expect(onA).not.toHaveBeenCalled()
      expect(onB).not.toHaveBeenCalled()
      expect(useChatsStore.getState().activeBotId).toBeNull()
      // B is a New bot for B again, with B's words.
      expect(textNow()).toBe('Summarise my mail for B.')
      expect(stepNow()).toBe('about')
    })

    // A's create is still on its way when A's New bot goes (the pane changed) and B's opens.
    it.each(['is confirmed', 'is not confirmed, then is with Try again'])('B opened while A\'s create is on its way keeps A\'s words until it %s, then takes its own', async (outcome) => {
      const onA = vi.fn(), onB = vi.fn()
      fake.remoteComputers = [LAPTOP]
      choicesByComputer()
      await act(async () => useChatsStore.getState().activate('p1'))
      await mountFor('Water the plants for A.', onA)
      await click(nextButton())
      await click(livesOn()!)
      await pickOption('Laptop')
      await settle()
      await pick('Talk', 'Opus')
      await pick('Work', 'Opus')
      const pending = deferred<never>()
      vi.mocked(fake.client.create).mockImplementationOnce(() => pending.promise)
      await click(createButton())
      await act(async () => root.render(null))
      await mountFor('Summarise my mail for B.', onB)
      expect(textNow()).toBe('Water the plants for A.')
      if (outcome === 'is confirmed') {
        await act(async () => pending.resolve({ id: 'madeA', name: 'Plants', description: 'Water the plants for A.', look: { colour: 'teal', accessory: 'cap' }, state: 'idle', stateText: '', unread: 0, createdAt: '2026-12-05T06:00:00.000Z' } as never))
      } else {
        await act(async () => { fake.remoteComputers = [{ ...LAPTOP, offline: true }]; pending.reject(Object.assign(new Error('No answer'), { code: 'outcome_uncertain' })) })
        await settle()
        expect(sentRows()).toMatchObject({ 'What it does': 'Water the plants for A.' })
        expect(textNow()).toBe('Water the plants for A.')
        fake.remoteComputers = [LAPTOP]
        await click(buttonNamed('Try again'))
      }
      await settle()
      expect(textNow()).toBe('Summarise my mail for B.')
      expect(stepNow()).toBe('about')
      expect(onB).not.toHaveBeenCalled()
    })

    it('App\'s New bot opened after A\'s closed: A\'s bot confirmed from there is listed, and App\'s New bot stays open, ready for a new bot', async () => {
      const onA = vi.fn()
      await sentForA(onA)
      await act(async () => root.render(null))
      await act(async () => root.render(createElement(NewBotDialogHost)))
      await act(async () => useBotsStore.getState().openNewBot())
      expect(sentNote()).toContain('Laptop didn’t confirm the new bot')
      fake.remoteComputers = [LAPTOP]
      await click(buttonNamed('Try again'))
      await settle()
      expect(useBotsStore.getState().bots.map((bot) => bot.id)).toContain('new1')
      expect(onA).not.toHaveBeenCalled()
      expect(useChatsStore.getState().activeBotId).toBeNull()
      expect(dialog()).not.toBeNull()
      expect(sentNote()).toBeUndefined()
      expect(stepNow()).toBe('look')
    })

    it('A\'s New bot still open: the bot confirmed by itself once the laptop is back is handed to A, once', async () => {
      const onA = vi.fn()
      await sentForA(onA)
      fake.remoteComputers = [LAPTOP]
      await until(() => onA.mock.calls.length > 0)
      await settle()
      expect(onA).toHaveBeenCalledTimes(1)
      expect(onA.mock.calls[0]![0]).toMatchObject({ id: 'new1', lives: { node: 'nod_laptop' } })
    })
  })

  it('another profile forgets it: nothing is sent once the laptop is back', async () => {
    await sentUnconfirmed()
    await act(async () => useBotsStore.getState().activate('p2'))
    expect(useBotsStore.getState().newBotSent).toBeNull()
    fake.remoteComputers = [LAPTOP]
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)) })
    expect(sentCalls()).toHaveLength(1)
  })
})
