// @vitest-environment jsdom
/**
 * About this bot (bot-ui §4.8): the mouse beside what it does now, with Pause and Delete; its context and cache; its
 * model; then one line for each page (Instructions, Can use, Devices, Automations, Reminders), which opens in the list's
 * place, and Memory.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FAKE_MOUSSE_TEXT, fakeBots, installPreload, summary, type FakeBots } from './fakeBotsClient'
import { model } from '../providerSnapshotFixture'
import type { BotSandboxView } from '../../src/shared/bots/personal/sandbox'
import type { AccessRow, BotDeviceSharing } from '../../src/shared/access'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const { BotAboutPanel, nextRunText, reminderWhenText } = await import('../../src/renderer/components/bots/BotAboutPanel')
const { sharingOf } = await import('../../src/renderer/components/bots/BotDevices')
const { setBotsClient, useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { BotDialogs } = await import('../../src/renderer/components/bots/BotDialogs')
const { useBotSandbox } = await import('../../src/renderer/stores/botSandboxStore')

let root: Root
let host: HTMLElement
let fake: FakeBots
const botsInitial = useBotsStore.getInitialState()
const bot = summary('b1', { name: 'Inbox helper', description: 'Tells me which emails need a reply.', look: { colour: 'green', accessory: 'scarf' } })
const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label)
const click = async (element: Element | undefined) => { await act(async () => { (element as HTMLElement).click() }); await act(async () => {}) }
/** A line of the panel's list, found by its name as a person reads it. */
const line = (title: string) => [...host.querySelectorAll<HTMLButtonElement>('.bot-about-nav-row')].find((element) => element.querySelector('.bot-about-nav-title')?.textContent === title)
const openPage = (title: string) => click(line(title))
async function show(current = bot) {
  fake.bots = [current]
  await act(async () => root.render(createElement(BotAboutPanel, { bot: current })))
  await act(async () => {})
}

beforeEach(() => {
  fake = fakeBots({
    details: {
      b1: {
        summary: bot,
        permissions: [
          { id: 'fp1', enabled: true, title: 'use files on this computer', note: "Read and change any file or folder, except Mousse's own data.", grantedAt: '2026-11-06T10:00:00.000Z' },
          { id: 'fp2', title: 'use the pdf skill', note: '', grantedAt: '2026-11-06T11:00:00.000Z' }
        ],
        runs: [{ id: 's1', label: 'every weekday · 09:00', kind: 'schedule' }]
      }
    }
  })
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
  useBotsStore.setState(botsInitial)
  window.localStorage.clear()
})

describe('About this bot', () => {
  describe('model rows (#673)', () => {
    const PROVIDERS = [
      { id: 'claude', instanceId: 'claude', label: 'Claude Code', models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', thinkingOff: false }, { id: 'haiku', label: 'Haiku', thinkingOff: false }] },
      { id: 'pi', instanceId: 'pi:key', label: 'Anthropic API', models: [{ id: 'opus', label: 'Opus', efforts: ['low', 'high'], thinkingOff: false }] }
    ]
    const EMPTY = { talk: null, work: null }
    let served: object = EMPTY
    const withRows = (slots: object, extra: object = {}) => {
      served = slots
      vi.mocked(fake.client.model).mockImplementation(async () => ({ slots: served, providers: PROVIDERS, computer: 'this_computer', computers: [{ id: 'this_computer', name: 'Desk' }], ...extra }) as never)
    }
    const labels = () => [...host.querySelectorAll('.bot-model-row-label')].map((element) => element.textContent)
    const picker = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label^="Inbox helper's ${label} model"]`) ?? undefined
    const saves = () => fake.calls.filter((entry) => entry[0] === 'setSlots').map((entry) => entry[2])
    /** Opens a row's picker and picks a model on an entry. */
    async function pick(label: string, model: string, entry: string) {
      await click(picker(label))
      const option = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(model) && item.title.includes(entry))
      if (!option()) await click(document.querySelector<HTMLElement>(`[role="tab"][aria-label="${entry}"]`) ?? undefined)
      await click(option())
    }

    it('a pick saves only its own rows, so a change the bot made meanwhile stays', async () => {
      withRows(EMPTY)
      await show()
      await pick('Work', 'Opus', 'Anthropic API')
      const onKey = { instanceId: 'pi:key', model: 'opus' }
      // Talk is not sent.
      expect(saves().at(-1)).toEqual({ work: onKey })
      // Meanwhile the bot moved Talk with use_model; About still shows the rows it read.
      const fromBot = { instanceId: 'claude', model: 'opus', effort: 'high' }
      served = { talk: fromBot, work: onKey }
      await pick('Talk', 'Haiku', 'Claude Code')
      expect(saves().at(-1)).toEqual({ talk: { instanceId: 'claude', model: 'haiku' } })
      // Read again after the save: what the service has now.
      await act(async () => {})
      expect(picker('Work')?.getAttribute('aria-label')).toBe('Inbox helper\'s Work model: Opus · Low on Anthropic API')
    })
  })

  it('Allow everything turns on only after its approval dialog, and off at once; an older service shows no switch', async () => {
    fake.details.b1 = { ...fake.details.b1!, fullTrust: false }
    fake.bots = [bot]
    await act(async () => root.render(createElement('div', null, createElement(BotAboutPanel, { bot }), createElement(BotDialogs))))
    await act(async () => {})
    await openPage('Can use')
    const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Allow everything"]')!
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    await click(toggle())
    // Nothing is granted until the owner allows it in the dialog.
    expect(fake.calls.some(([name]) => name === 'setPermission')).toBe(false)
    const dialog = host.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('Allow Inbox helper everything?')
    expect(dialog.textContent).toContain('Your switches, Settings and Labs still apply.')
    await click([...dialog.querySelectorAll('button')].find((element) => element.textContent === 'Allow everything'))
    expect(fake.calls).toContainEqual(['setPermission', 'b1', 'full_trust', true])
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(toggle().getAttribute('aria-checked')).toBe('true')
    await click(toggle())
    expect(fake.calls).toContainEqual(['setPermission', 'b1', 'full_trust', false])
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    // An older service sends no fullTrust: no switch.
    fake.details.b1 = { ...fake.details.b1!, fullTrust: undefined }
    await click(button('Back'))
    useBotsStore.setState({ details: {} })
    await show()
    await act(async () => { await useBotsStore.getState().loadDetail('b1') })
    await openPage('Can use')
    expect(toggle()).toBeNull()
  })

  it('pauses, resumes and asks before deleting', async () => {
    await show()
    await click(button('Pause'))
    expect(fake.calls).toContainEqual(['pause', 'b1'])
    await show({ ...bot, state: 'paused', stateText: 'Paused' })
    await click(button('Resume'))
    expect(fake.calls).toContainEqual(['resume', 'b1'])
    await click(button('Delete bot'))
    expect(useBotsStore.getState().dialog).toEqual({ kind: 'delete', botId: 'b1' })
    expect(fake.calls.some(([name]) => name === 'remove')).toBe(false)
  })
})

describe("the bot's prompt in About", () => {
  /** About as the chat mounts it: the bot as the store holds it now, so a save shows. */
  const Host = () => {
    const current = useBotsStore((s) => s.bots.find((entry) => entry.id === 'b1'))
    return current ? createElement(BotAboutPanel, { bot: current }) : null
  }
  async function mount(current = bot) {
    fake.bots = [current]
    fake.details.b1 = { ...fake.details.b1!, summary: current }
    useBotsStore.setState({ bots: [current] })
    await act(async () => root.render(createElement(Host)))
    await act(async () => {})
    await openPage('Instructions')
  }
  const field = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Inbox helper\'s prompt"]')
  const body = () => host.querySelector('.bot-prompt-body')?.textContent
  const edit = () => click(button("Edit Inbox helper's prompt"))
  const type = async (value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(field(), value)
      field()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const updates = () => vi.mocked(fake.client.update).mock.calls

  it('keeps the editor open with why when a save fails', async () => {
    await mount()
    vi.mocked(fake.client.update).mockRejectedValueOnce(Object.assign(new Error('Say what the bot should do in 1 to 500 characters'), { code: 'invalid_params' }))
    await edit()
    await type('New words.')
    await click(button('Save'))
    expect(host.querySelector('.bot-prompt-error')?.textContent).toContain('1 to 500 characters')
    expect(field()!.value).toBe('New words.')
    expect(body()).toBeUndefined()
  })
})

describe("the bot's system instructions in About", () => {
  /** About as the chat mounts it: the bot as the store holds it now, so a change the service reports shows. */
  const Host = () => {
    const current = useBotsStore((s) => s.bots.find((entry) => entry.id === 'b1'))
    return current ? createElement(BotAboutPanel, { bot: current }) : null
  }
  /** The store as the app runs it: active for the profile, so the service's change events reach it. */
  async function mount(current = bot) {
    fake.bots = [current]
    fake.details.b1 = { ...fake.details.b1!, summary: current }
    await act(async () => useBotsStore.getState().activate('p1'))
    // A bot of another computer is listed by its computer, not this one's list: the store holds it as given.
    if (current.lives) useBotsStore.setState({ bots: [current] })
    await act(async () => root.render(createElement(Host)))
    await act(async () => {})
    await openPage('Instructions')
  }
  const entry = () => [...host.querySelectorAll<HTMLButtonElement>('.bot-sysinstr-entry')][0]
  const field = () => document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Inbox helper\'s system instructions"]')
  const dialogButton = (label: string) => [...document.body.querySelectorAll<HTMLButtonElement>('.modal button')].find((element) => element.textContent === label)
  const type = async (value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(field(), value)
      field()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  const waitClosed = () => vi.waitFor(() => expect(field()).toBeNull())

  it('keeps a draft made from instructions edited since on another device, and says so instead of saving over them', async () => {
    await mount()
    await click(entry())
    await type(`${FAKE_MOUSSE_TEXT}\n- Keep it short.`)
    // A phone saves its own edit meanwhile.
    fake.systemText.b1 = `${FAKE_MOUSSE_TEXT}\n- Answer in Spanish.`
    fake.systemRevision.b1 = 1
    await click(dialogButton('Save'))
    await vi.waitFor(() => expect(host.ownerDocument.body.textContent).toContain('changed on another device'))
    expect(field()!.value).toBe(`${FAKE_MOUSSE_TEXT}\n- Keep it short.`)
    expect(fake.systemText.b1).toBe(`${FAKE_MOUSSE_TEXT}\n- Answer in Spanish.`)
  })
})

describe('the command sandbox in About', () => {
  afterEach(() => useBotSandbox.setState(useBotSandbox.getInitialState(), true))

  const held = (network: BotSandboxView['setting']['network']['kind'], revision = 1, over: Partial<BotSandboxView> = {}): BotSandboxView => ({
    setting: { sandbox: 'on', network: { kind: network }, revision }, computer: 'Desk', provider: 'Claude Code',
    policy: { kind: 'held', revision, network: { kind: network === 'open' ? 'public' : network } }, ...over
  })
  const off = (revision = 1): BotSandboxView => ({ setting: { sandbox: 'off', network: { kind: 'public' }, revision }, computer: 'Desk', provider: 'Claude Code', policy: { kind: 'open', revision } })
  const unavailable = (over: Partial<Extract<BotSandboxView['policy'], { kind: 'unavailable' }>>): BotSandboxView => ({
    setting: { sandbox: 'on', network: { kind: 'blocked' }, revision: 3 }, computer: 'Ubuntu box', provider: 'Claude Code',
    policy: { kind: 'unavailable', revision: 3, reason: 'missing_packages', provider: 'Claude Code', missing: ['socat'], repair: 'install', ...over }
  })
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-labelledby], [role="dialog"][aria-label="Sandbox"]')
  const inDialog = (label: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find((element) => element.getAttribute('aria-label') === label || element.textContent === label)
  const sandboxSwitch = () => dialog()!.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Limit commands"]')!
  const choice = (name: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((element) => element.textContent === name)!
  const picked = (testId: string) => dialog()!.querySelector(`[data-testid="${testId}"] [role="radio"][aria-checked="true"]`)?.textContent ?? null
  /** The summary as a person reads it: each row's name and what it says. */
  const summary = () => [...dialog()!.querySelectorAll('[data-testid="bot-sandbox-reach"] .settings-item')].map((item) => `${item.querySelector('.settings-item-title')!.textContent}: ${item.querySelector('.bot-sandbox-value')!.textContent}`)
  const state = () => host.querySelector('[data-testid="bot-sandbox"] .bot-sandbox-open')!.textContent
  const sets = () => fake.calls.filter(([name]) => name === 'setSandbox')
  const open = async () => { await openPage('Can use'); await click(host.querySelector('[data-testid="bot-sandbox"] .bot-sandbox-open')!) }
  async function again(current = bot) {
    act(() => root.unmount())
    root = createRoot(host)
    useBotSandbox.setState(useBotSandbox.getInitialState(), true)
    await show(current)
  }

  it("lists the secrets the bot may use with each one's rule: one given in its chat, and a saved one given to it there", async () => {
    const home = { ...bot, homeThreadId: 'home-b1' }
    fake.details.b1 = { ...fake.details.b1!, summary: home }
    ;(window.mousse as unknown as { platformRequest: unknown }).platformRequest = { request: async () => ({ secrets: [
      { name: 'GITHUB_TOKEN', keep: 'saved', threadId: 'home-b1', binding: { service: 'GitHub', host: 'api.github.com', readOnly: true } },
      { name: 'NPM_TOKEN', keep: 'saved', threadId: 'other', threads: ['other', 'home-b1'] },
      { name: 'SOMEONE_ELSES', keep: 'saved', threadId: 'other' }
    ] }) }
    fake.sandboxes.b1 = off()
    await show(home)
    await open()
    const secrets = [...dialog()!.querySelectorAll('[data-testid="bot-sandbox-secret"]')].map((item) => `${item.querySelector('.settings-item-title')!.textContent}: ${item.querySelector('.bot-sandbox-value')!.textContent}`)
    expect(secrets).toEqual(['GITHUB_TOKEN: Only GitHub, read only', 'NPM_TOKEN: One command at a time'])
  })
})

describe('which devices see the bot', () => {
  const row = (device: string, over: Partial<AccessRow> = {}): AccessRow => ({ device, name: device, kind: 'computer', direction: 'both', online: true, level: 'full', projects: null, ...over })

  it("is made anew from the listed devices, so another pairing's id left in the old choice brings nothing back", () => {
    const devices = [row('phone'), row('laptop')]
    // The computer keeps both pairings of the phone; the phone's row has one of them.
    const kept = new Set(['phone', 'phone-2', 'laptop'])
    const on = (device: AccessRow) => device.device !== 'phone' && kept.has(device.device)
    expect(sharingOf(devices, on, false)).toEqual({ mode: 'chosen', nodes: ['laptop'] })
    expect(sharingOf(devices, on, true)).toEqual({ mode: 'all', except: ['phone'] })
    expect(sharingOf(devices, () => true, true)).toEqual({ mode: 'all' })
  })

  it('Devices switches one device at a time, and leaves out those below Full', async () => {
    let choice: BotDeviceSharing = { mode: 'chosen', nodes: ['phone', 'laptop'] }
    const sent: unknown[] = []
    ;(window.mousse as unknown as { platformRequest: unknown }).platformRequest = { request: async (method: string, params: { choice: BotDeviceSharing }) => {
      if (method === 'deviceAccess.setBot') { sent.push(params); choice = params.choice }
      return { devices: [row('phone', { kind: 'phone' }), row('laptop'), row('mini', { level: 'read' })], tickable: [], bots: [{ botId: 'b1', name: bot.name, look: bot.look, every: false, choice }] }
    } }
    await show()
    await vi.waitFor(() => expect(line('Devices')?.textContent).toBe('Devices2 devices'))
    await openPage('Devices')
    expect(button('mini can use Inbox helper')).toBeUndefined()
    await click(button('phone can use Inbox helper'))
    expect(sent).toEqual([{ botId: 'b1', choice: { mode: 'chosen', nodes: ['laptop'] } }])
    await vi.waitFor(() => expect(button('phone can use Inbox helper')?.getAttribute('aria-checked')).toBe('false'))
    // Those added later join without changing who sees it now.
    await click(button('Devices added later can use Inbox helper'))
    expect(sent.at(-1)).toEqual({ botId: 'b1', choice: { mode: 'all', except: ['phone', 'mini'] } })
    await click(button('Back'))
    expect(line('Devices')?.textContent).toBe('Deviceslaptop')
  })
})
