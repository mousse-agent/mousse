// @vitest-environment jsdom
/**
 * Setting up a Group bot from Channel info, and changing it in its Agent settings, as a person does it. Inputs: who may add one (role, channel, posting rule,
 * an older service), an answer that was lost, a Group that changed, another account signing in,
 * a bot that is connecting, ready or paused, and bots that are not this computer's to change. For a change to one: refused,
 * never answered, one that would turn a paused bot on, and rights or an account that go while it is open.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { atlas } from '../fixtures/groups/atlas'
import { responders } from '../fixtures/groups/responders'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
// The app's model menu has tests of its own. Here it is a plain list of what it was given.
vi.mock('../../src/renderer/components/settings/SettingsModelPicker', async () => {
  const { createElement } = await import('react')
  type Entry = { id: string; instanceId: string; models: { id: string; label: string }[] }
  return {
    SettingsModelPicker: ({ ariaLabel, providers, instanceId, modelId, disabled, onSelect }: {
      ariaLabel: string; providers: Entry[]; instanceId?: string; modelId: string; disabled?: boolean
      onSelect(provider: string, pick: { model: string }, instanceId: string): void
    }) => createElement('select', {
      'aria-label': ariaLabel, disabled, value: instanceId ? instanceId + '/' + modelId : '',
      onChange: (event: { target: { value: string } }) => {
        const [entry, model] = event.target.value.split('/') as [string, string]
        onSelect(entry, { model }, entry)
      }
    }, createElement('option', { value: '' }), ...providers.flatMap((p) => p.models.map((m) =>
      createElement('option', { key: p.instanceId + m.id, value: p.instanceId + '/' + m.id }, m.label))))
  }
})
const { GroupWorkspace } = await import('../../src/renderer/components/groups/GroupWorkspace')
const { openBotSheet } = await import('../../src/renderer/components/groups/GroupBotSheet')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
const { useBotsStore } = await import('../../src/renderer/stores/botsStore')
const { linkPermissions } = await import('../../src/renderer/stores/groupPermissions')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root, api: ReturnType<typeof atlas>, service: ReturnType<typeof responders>
let profile = 0, account = 0
const before = (window as { mousse?: unknown }).mousse

const named = (label: string) => (el: Element) => (el.getAttribute('aria-label') ?? el.textContent?.trim()) === label
const find = (label: string) => [...document.body.querySelectorAll('button')].find(named(label))
const click = async (label: string) => {
  const target = find(label)
  if (!target) throw new Error('Missing control ' + label)
  await act(async () => target.click())
  await settle()
}
/** From the plus beside the Bots heading. */
const addBot = async () => {
  await click('Add a bot')
  await click('Create group bot')
  if (find('Next')) await click('Next')
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 0)))
const field = (label: string) =>
  document.body.querySelector<HTMLInputElement | HTMLTextAreaElement>(`:is(input, textarea)[aria-label="${label}"]`)
const type = async (label: string, value: string) => {
  const input = field(label)!
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
const pick = async (label: string, of = 'Model') => {
  await act(async () => document.body.querySelector<HTMLElement>(`[aria-label="${of}"]`)!.click())
  const option = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find((o) => o.textContent === label)!
  await act(async () => option.click())
}
/** New bot's model, as `entry/model`. */
const pickModel = async (value: string) => {
  const list = dialog()!.querySelector<HTMLSelectElement>(`select[aria-label="New bot's model"]`)!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(list, value)
    list.dispatchEvent(new Event('change', { bubbles: true }))
  })
}
const dialog = () => document.body.querySelector('[role="dialog"]')
const submit = async (label = 'Create bot') => {
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === label)!.click())
  await settle()
}
/** The bot's Agent settings, where its model is a list and Instructions a page. */
const agent = () => document.body.querySelector<HTMLElement>('.group-agent')
const talk = () => agent()!.querySelector<HTMLSelectElement>('select')!
const pickTalk = async (value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(talk(), value)
    talk().dispatchEvent(new Event('change', { bubbles: true }))
  })
  await settle()
}
const editInstructions = async (value: string) => {
  await act(async () => agent()!.querySelector<HTMLElement>('[data-about-page="prompt"]')!.click())
  await click("Edit Notes's prompt")
  await type("Notes's prompt", value)
}
const changed = async () => {
  api.group.revision = String(BigInt(api.group.revision) + 1n)
  await act(async () => useGroupsStore.getState().reread())
  await settle()
}
const notes = (state: 'ready' | 'paused' = 'ready') => service.state.bots.set('general', [
  { botId: 'notes', name: 'Notes', instanceId: 'claude', model: 'sonnet', instructions: 'Old', allowed: ['mina', 'jo'], state }
])
/** What a save answers instead of the service. */
const answerSave = (answer: () => Promise<unknown>) => {
  const { request } = service
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) =>
    method === 'groups.responders.save' ? answer() : request(method, input) } }
}
const info = () => document.body.querySelector('aside')!.textContent ?? ''
async function open(channelId = 'general') {
  await act(async () => {
    const id = 'profile-' + ++profile
    useGroupsStore.getState().activate(id)
    await useGroupsStore.getState().connect(id, api)
    await useGroupsStore.getState().open('atlas', channelId, 'channel')
    root.render(createElement(GroupWorkspace))
  })
  await settle()
}

beforeEach(() => {
  api = atlas()
  service = responders(api)
  // A save that was never answered waits for its account, also in the next test.
  service.state.account = 'account-' + ++account
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: service.request } }
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
})
afterEach(() => {
  act(() => {
    openBotSheet(undefined)
    root.unmount()
  })
  useBotsStore.setState({ remoteComputers: [] })
  linkPermissions(undefined)
  host.remove()
  useGroupsStore.getState().activate(null)
  ;(window as { mousse?: unknown }).mousse = before
})

it('adds a bot to the channel that nobody can ask yet, and says who can change that', async () => {
  await open()
  await addBot()
  expect(dialog()!.textContent).toMatch(/Nobody can ask it at first\. The Group owner or an admin chooses who can/)
  expect(find('Add people')).toBeUndefined()
  const revision = api.group.revision
  await type('Bot name', '  Helper ')
  await pickModel('openai/mini')
  await type('Instructions', 'Be brief.')
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Create bot')!.click())
  await settle()
  expect(service.state.saves).toEqual([
    {
      groupId: 'atlas', channelId: 'general', memberId: 'mina', account: service.state.account,
      opId: expect.stringMatching(/^[0-9a-f]{32}$/), expectedRevision: revision,
      name: 'Helper', instanceId: 'openai', model: 'mini', instructions: 'Be brief.', allowed: ['mina'],
      look: expect.stringMatching(/^v1(\|[a-z0-9_]+){5}$/)
    }
  ])
  expect(dialog()).toBeNull()
  expect(info()).toContain('Connecting…')
  service.state.bots.get('general')![0].state = 'ready'
  api.group.revision = String(BigInt(api.group.revision) + 1n)
  await act(async () => useGroupsStore.getState().reread())
  await settle()
  expect(info()).toContain('Ready')
})

describe('without asking again by time', () => {
  let tell: (groupId?: string) => Promise<void>
  let lists: number
  let hold: Promise<void> | undefined
  beforeEach(() => {
    const heard = new Set<(change: { groupId: string }) => void>()
    lists = 0
    hold = undefined
    tell = async (groupId = 'atlas') => {
      await act(async () => heard.forEach((cb) => cb({ groupId })))
      await settle()
    }
    const { request } = service
    ;(window as { mousse?: unknown }).mousse = {
      chats: { onGroupBotsChanged: (cb: (change: { groupId: string }) => void) => (heard.add(cb), () => heard.delete(cb)) },
      platformRequest: { request: async (method: string, input: never) => {
        const answer = await request(method, input)
        if (method === 'groups.responders.list') {
          lists++
          await hold
        }
        return answer
      } }
    }
  })
  const say = (state: 'ready' | 'connecting' | 'unavailable') => { service.state.bots.get('general')![0].state = state }

  it('reads the bots once when told that one changed here, and never otherwise', async () => {
    notes()
    say('connecting')
    // From before the window opens, so a timer that it starts counts too. It goes on by itself for what waits a moment.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await open()
      const before = lists
      await act(async () => vi.advanceTimersByTimeAsync(120_000))
      expect(lists).toBe(before)
    } finally {
      vi.useRealTimers()
    }
    expect(info()).toContain('Connecting…')
    say('ready')
    const before = lists
    await tell('another-group')
    expect(lists).toBe(before)
    await tell()
    expect(lists).toBe(before + 1)
    expect(info()).toContain('Ready')
  })

  it('reads once more after a read during which words came, however many', async () => {
    notes()
    say('connecting')
    await open()
    let go = () => {}
    hold = new Promise((resolve) => (go = resolve))
    const before = lists
    await tell()
    say('ready')
    await tell()
    await tell()
    expect(lists).toBe(before + 1)
    hold = undefined
    await act(async () => go())
    await settle()
    expect(lists).toBe(before + 2)
    expect(info()).toContain('Ready')
  })

  it('reads once more after the first read too, however many words came', async () => {
    notes()
    say('connecting')
    let go = () => {}
    hold = new Promise((resolve) => (go = resolve))
    await open()
    const first = lists
    say('ready')
    await tell()
    await tell()
    expect(lists).toBe(first)
    hold = undefined
    await act(async () => go())
    await settle()
    expect(lists).toBe(first + 1)
    expect(info()).toContain('Ready')
  })

  it('reads them after a reconnect, when a word may have been missed', async () => {
    notes()
    await open()
    say('unavailable')
    await act(async () => useGroupsStore.setState({ online: false }))
    await act(async () => useGroupsStore.setState({ online: true }))
    await settle()
    expect(info()).toContain('Can’t answer now')
  })

  it('shows what the account that is signed in now has, once told', async () => {
    notes()
    await open()
    service.state.account = 'account-jo'
    service.state.bots.clear()
    await tell()
    expect(info()).not.toContain('Ready')
  })

  it('hears nothing more once it is closed', async () => {
    notes()
    await open()
    await act(async () => root.render(null))
    const before = lists
    await tell()
    expect(lists).toBe(before)
  })
})

it('finishes a save whose answer was lost with the same request, also after the dialog was closed', async () => {
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  service.state.loseAnswer = true
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Create bot')!.click())
  await settle()
  expect(dialog()!.textContent).toContain('Can’t confirm yet')
  await click('Close')
  await addBot()
  expect(field('Bot name')!.value).toBe('Helper')
  expect(field('Bot name')!.disabled).toBe(true)
  await click('Try again')
  expect(dialog()).toBeNull()
  expect(service.state.saves).toHaveLength(2)
  expect(service.state.saves[1]).toEqual(service.state.saves[0])
  expect(service.state.bots.get('general')).toHaveLength(1)
  // That one is finished: the next is a new bot.
  await addBot()
  expect(field('Bot name')!.value).toBe('')
})

it('keeps what was written when the Group changed, and saves it for the new revision', async () => {
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  api.group.revision = String(BigInt(api.group.revision) + 1n)
  const submit = () => act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Create bot')!.click())
  await submit()
  await settle()
  expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain('This Group changed')
  await submit()
  await settle()
  expect(dialog()).toBeNull()
  const [first, second] = service.state.saves
  expect(second.expectedRevision).not.toBe(first.expectedRevision)
  expect(second.opId).not.toBe(first.opId)
})

it('drops what was written once somebody else is signed in', async () => {
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  service.state.account = 'account-jo'
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Create bot')!.click())
  await settle()
  expect(dialog()).toBeNull()
  expect(service.state.bots.size).toBe(0)
  expect(info()).toContain('someone else now, so nothing was saved')
  await addBot()
  expect(field('Bot name')!.value).toBe('')
})

it('closes at once when somebody else signed in while a save went unanswered', async () => {
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  const { request } = service
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) => {
    if (method !== 'groups.responders.save') return request(method, input)
    service.state.account = 'account-jo'
    throw Object.assign(new Error(), { code: 'unavailable' })
  } } }
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Create bot')!.click())
  await settle()
  expect(dialog()).toBeNull()
  await addBot()
  expect(field('Bot name')!.value).toBe('')
  expect(field('Bot name')!.disabled).toBe(false)
})

it.each(['not_found', 'unsupported', 'limit', 'access_denied'])('lets a save that was refused (%s) be changed', async (code) => {
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  const { request } = service
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) => {
    if (method === 'groups.responders.save') throw Object.assign(new Error(), { code })
    return request(method, input)
  } } }
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Create bot')!.click())
  await settle()
  expect(dialog()!.querySelector('[role="alert"]')!.textContent).toBeTruthy()
  expect(field('Bot name')!.value).toBe('Helper')
  expect(field('Bot name')!.disabled).toBe(false)
})

it.each(['unprotected', 'storage_unavailable'])('explains a secure storage failure (%s) and retries the same setup', async (code) => {
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  const { request } = service
  const attempts: unknown[] = []
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) => {
    if (method === 'groups.responders.save') {
      attempts.push(input)
      if (attempts.length === 1) throw Object.assign(new Error(), { code })
    }
    return request(method, input)
  } } }
  await act(async () => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === 'Create bot')!.click())
  await settle()
  expect(dialog()!.querySelector('[role="alert"]')!.textContent).toContain('secure storage')
  await click('Try again')
  expect(attempts).toHaveLength(2)
  expect(attempts[1]).toEqual(attempts[0])
  expect(dialog()).toBeNull()
})

/** The service, with some calls answered by the test. */
const answering = (own: (method: string, input: never) => Promise<unknown> | undefined) => {
  const { request } = service
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: (method: string, input: never) => own(method, input) ?? request(method, input) } }
}
const button = (label: string) => [...dialog()!.querySelectorAll('button')].find((b) => b.textContent === label)
const LAPTOP = { node: 'nod_laptop', name: 'Laptop' }
const STUDIO = { node: 'nod_studio', name: 'Studio' }
const withComputers = () => {
  service.state.computers = [{ ...LAPTOP }, { ...STUDIO }]
  service.state.providers.set(LAPTOP.node, [{ id: 'claude', instanceId: 'claude', label: 'Laptop Claude', models: [{ id: 'opus', label: 'Claude Opus' }] }])
  service.state.providers.set(STUDIO.node, [{ id: 'openai', instanceId: 'openai', label: 'Studio OpenAI', models: [{ id: 'mini', label: 'GPT mini' }] }])
}
const LIVES_ON = 'Computer the new bot lives on'

it('opens at once while the Group’s server has not answered, and keeps the look that was picked', async () => {
  await open()
  let answer = () => {}
  const waits = new Promise<void>((resolve) => (answer = resolve))
  answering((method, input) => method === 'groups.responders.choices' ? waits.then(() => service.request(method, input)) : undefined)
  await click('Add a bot')
  await click('Create group bot')
  await click('Shuffle')
  await click('Yellow')
  await click('Next')
  await type('Bot name', 'Helper')
  expect(button('Create bot')!.disabled).toBe(true)
  await act(async () => answer())
  await settle()
  await submit()
  expect(service.state.saves[0].look).toMatch(/^v1\|yellow\|/)
  expect(api.group.bots.at(-1)!.look).toBe(service.state.saves[0].look)
})

it('shows only the models of the computer picked last, whichever answers first, and creates there', async () => {
  withComputers()
  const held = new Map<string, () => void>()
  answering((method, input) => {
    const { node } = input as { node?: string }
    if (method !== 'groups.responders.choices' || !node) return undefined
    return new Promise<void>((resolve) => held.set(node, resolve)).then(() => service.request(method, input))
  })
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  await pick('Laptop', LIVES_ON)
  // This computer’s model went with it.
  expect(button('Create bot')!.disabled).toBe(true)
  await pick('Studio', LIVES_ON)
  await act(async () => held.get(STUDIO.node)!())
  await settle()
  await act(async () => held.get(LAPTOP.node)!())
  await settle()
  await submit()
  expect(service.state.saves).toHaveLength(1)
  expect(service.state.saves[0]).toMatchObject({ node: STUDIO.node, instanceId: 'openai', model: 'mini', account: service.state.account })
})

it('takes no answer of this computer for another one’s', async () => {
  withComputers()
  answering((method, input) => method === 'groups.responders.choices' && (input as { node?: string }).node
    ? service.request(method, {} as never) : undefined)
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  await pick('Laptop', LIVES_ON)
  expect(button('Create bot')!.disabled).toBe(true)
  expect(dialog()!.querySelector('[role="status"]')!.textContent).toContain('Laptop')
})

it('leaves the form open when the other computer was offline, but keeps a request that may have arrived', async () => {
  withComputers()
  const codes = ['peer_offline', 'timeout', 'peer_offline']
  const asked: { opId: string; node?: string }[] = []
  answering((method, input) => {
    if (method !== 'groups.responders.save' || !codes.length) return undefined
    asked.push(input)
    return Promise.reject(Object.assign(new Error(), { code: codes.shift() }))
  })
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  await pick('Laptop', LIVES_ON)
  await submit()
  // Nothing was sent: it can still be changed.
  expect(field('Bot name')!.disabled).toBe(false)
  await submit()
  expect(field('Bot name')!.disabled).toBe(true)
  await click('Try again')
  // Offline now says nothing of the request before.
  expect(field('Bot name')!.disabled).toBe(true)
  await click('Try again')
  expect(dialog()).toBeNull()
  expect(asked[1].opId).not.toBe(asked[0].opId)
  expect(asked[2]).toEqual(asked[1])
  expect(service.state.saves).toEqual([asked[1]])
  expect(asked.every(({ node }) => node === LAPTOP.node)).toBe(true)
})

it('lets go of an unanswered request only when asked, as another request', async () => {
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  service.state.loseAnswer = true
  await submit()
  expect(field('Bot name')!.disabled).toBe(true)
  await click('Make a new request')
  expect(field('Bot name')!.value).toBe('Helper')
  await type('Bot name', 'Second')
  await submit()
  expect(service.state.saves.map(({ name }) => name)).toEqual(['Helper', 'Second'])
  expect(service.state.saves[1].opId).not.toBe(service.state.saves[0].opId)
})

it('creates nothing once the right to add a bot is gone', async () => {
  await open()
  await addBot()
  await type('Bot name', 'Helper')
  expect(button('Create bot')!.disabled).toBe(false)
  const view = useGroupsStore.getState().view!
  await act(async () => useGroupsStore.setState({ view: { ...view, channel: { ...view.channel, adminsOnly: true } } }))
  expect(button('Create bot')!.disabled).toBe(true)
  await submit()
  expect(service.state.saves).toEqual([])
})

it('changes, pauses and resumes its own bot, never its name', async () => {
  notes()
  await open()
  // Build is Jo's, and stays without controls.
  expect(find('Agent settings of Build')).toBeUndefined()
  await click('Agent settings of Notes')
  // Whom it once let in grants nothing now. It is neither shown nor lost.
  expect(agent()!.textContent).not.toContain('Jo')
  await editInstructions('New')
  await click('Save')
  expect(service.state.saves[0]).toMatchObject({ botId: 'notes', name: 'Notes', instructions: 'New', allowed: ['mina', 'jo'] })
  await click('Back')
  await click('Pause')
  expect(agent()!.textContent).toContain('Paused')
  await click('Resume')
  expect(service.state.saves[1]).toMatchObject({ botId: 'notes', instructions: 'New', allowed: ['mina', 'jo'] })
  expect(agent()!.textContent).not.toContain('Paused')
})

it('finishes a change of the model whose answer was lost as it was sent, and changes nothing else before that', async () => {
  notes()
  await open()
  await click('Agent settings of Notes')
  service.state.loseAnswer = true
  await pickTalk('openai/mini')
  expect(agent()!.querySelector('[role="alert"]')!.textContent).toContain('Can’t confirm yet')
  expect([talk().value, talk().disabled]).toEqual(['openai/mini', true])
  await click('Try again')
  expect(service.state.saves).toHaveLength(2)
  expect(service.state.saves[1]).toEqual(service.state.saves[0])
  expect(agent()!.querySelector('[role="alert"]')).toBeNull()
  expect([talk().value, talk().disabled]).toEqual(['openai/mini', false])
})

it.each(['stale_revision', 'unsupported', 'access_denied'])('goes back to the model the bot has when a change was refused (%s)', async (code) => {
  notes()
  await open()
  await click('Agent settings of Notes')
  answerSave(async () => { throw Object.assign(new Error(), { code }) })
  await pickTalk('openai/mini')
  expect(agent()!.querySelector('[role="alert"]')!.textContent).toBeTruthy()
  expect([talk().value, talk().disabled]).toEqual(['claude/sonnet', false])
})

it('keeps a change that was saved when another follows before the bots are read again', async () => {
  notes()
  await open()
  await click('Agent settings of Notes')
  const { request } = service
  const held: (() => void)[] = []
  let saved = false
  ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: async (method: string, input: never) => {
    const answer = await request(method, input)
    if (method === 'groups.responders.save') saved = true
    if (method === 'groups.responders.list' && saved) await new Promise<void>((resolve) => held.push(resolve))
    return answer
  } } }
  await pickTalk('openai/mini')
  expect(talk().value).toBe('openai/mini')
  await editInstructions('New')
  await click('Save')
  expect(service.state.saves[1]).toMatchObject({ instanceId: 'openai', model: 'mini', instructions: 'New' })
  await act(async () => held.splice(0).forEach((answer) => answer()))
  await click('Back')
  expect(talk().value).toBe('openai/mini')
})

it('keeps the instructions being written while a person’s details take their place', async () => {
  notes()
  await open()
  await click('Agent settings of Notes')
  await editInstructions('Half a sentence')
  const details = (at: Parameters<typeof openBotSheet>[0]) => act(async () => openBotSheet(at))
  await details({ groupId: 'atlas', memberId: 'jo' })
  expect(agent()?.querySelector('textarea') ?? null).toBeNull()
  await details({ groupId: 'atlas', botId: 'notes', page: 'prompt' })
  await settle()
  expect(agent()!.querySelector('textarea')!.value).toBe('Half a sentence')
  await click('Cancel')
  expect(agent()!.querySelector('textarea')).toBeNull()
  await details(undefined)
  await details({ groupId: 'atlas', botId: 'notes', page: 'prompt' })
  await settle()
  expect([agent()!.querySelector('textarea'), agent()!.textContent!.includes('Old')]).toEqual([null, true])
})

it('keeps instructions that could not be saved after the channel was left', async () => {
  notes()
  await open()
  await click('Agent settings of Notes')
  await editInstructions('A new sentence')
  const at = { groupId: 'atlas', botId: 'notes', page: 'prompt' as const }
  const ends: ((saved: boolean) => void)[] = []
  const leaveSaving = async () => {
    answerSave(() => new Promise((resolve, reject) => ends.push((saved) => (saved ? resolve({}) : reject(Object.assign(new Error(), { code: 'stale_revision' }))))))
    await click('Save')
    await act(() => useGroupsStore.getState().open('atlas', 'design'))
    expect(agent()).toBeNull()
  }
  const comeBack = async () => {
    await settle()
    await act(() => useGroupsStore.getState().open('atlas', 'general'))
    await act(async () => openBotSheet(at))
    await settle()
    return agent()!.querySelector('textarea')?.value
  }
  await leaveSaving()
  await act(async () => ends[0]!(false))
  expect(await comeBack()).toBe('A new sentence')
  // Saved after all, there is nothing to keep.
  await leaveSaving()
  await act(async () => ends[1]!(true))
  expect(await comeBack()).toBeUndefined()
  // Written on while the one before is still being saved: that one's end takes none of it.
  await click("Edit Notes's prompt")
  await type("Notes's prompt", 'First words')
  await leaveSaving()
  await comeBack()
  await type("Notes's prompt", 'First words and more')
  await act(async () => ends[2]!(true))
  await act(() => useGroupsStore.getState().open('atlas', 'design'))
  expect(await comeBack()).toBe('First words and more')
  await click('Cancel')
})

/** Notes runs on Studio, which has a model that this computer doesn't. */
const onStudio = (state: 'ready' | 'paused' = 'ready') => {
  service.state.computers = [{ node: 'studio', name: 'Studio' }]
  service.state.providers.set('studio', [{ id: 'pi', instanceId: 'pi', label: 'Pi', models: [{ id: 'small', label: 'Small' }, { id: 'big', label: 'Big' }] }])
  service.state.elsewhere.set('notes', {
    botId: 'notes', name: 'Notes', instanceId: 'pi', model: 'small', instructions: 'Old', allowed: ['mina'], state, computer: { id: 'studio', name: 'Studio' }
  })
}
const openNotes = async () => {
  await open()
  await act(async () => openBotSheet({ groupId: 'atlas', botId: 'notes' }))
  await settle()
}

it('shows and changes a bot of another computer with that computer’s models, and only there', async () => {
  onStudio()
  await openNotes()
  expect(agent()!.textContent).toContain('Studio')
  expect([...talk().options].map((o) => o.value).filter(Boolean)).toEqual(['pi/small', 'pi/big'])
  await pickTalk('pi/big')
  await editInstructions('New')
  await click('Save')
  await click('Back')
  await click('Pause')
  expect(agent()!.textContent).toContain('Paused')
  await click('Resume')
  expect(talk().value).toBe('pi/big')
  expect(service.state.saves).toHaveLength(3)
  for (const save of service.state.saves) {
    expect(save).toMatchObject({ botId: 'notes', node: 'studio', instanceId: 'pi', model: 'big' })
    expect(save).not.toHaveProperty('computer')
  }
  expect(service.state.saves.at(-1)).toMatchObject({ instructions: 'New' })
  expect(service.state.saves.map((save) => save.resume)).toEqual([undefined, undefined, true])
  expect(service.state.bots.size).toBe(0)
})

it('leaves a bot paused that was paused on its own computer meanwhile, and then says so', async () => {
  onStudio()
  await openNotes()
  service.state.elsewhere.get('notes')!.state = 'paused'
  await pickTalk('pi/big')
  expect(service.state.saves).toHaveLength(1)
  expect(service.state.elsewhere.get('notes')).toMatchObject({ state: 'paused', model: 'small' })
  expect(agent()!.textContent).toContain('Paused')
  expect(talk().value).toBe('pi/small')
})

it('keeps a bot in sight and locked while its computer is offline, and shows nothing of it once access ended', async () => {
  // As Mousse tells it: only computers with Full are listed, so one that takes it away leaves the list. The Group stays as it is.
  const tell = async (...remoteComputers: { node: string; name: string; offline?: true }[]) => {
    await act(async () => useBotsStore.setState({ remoteComputers }))
    await settle()
  }
  onStudio()
  await tell({ node: 'studio', name: 'Studio' })
  await openNotes()
  const { revision } = api.group
  service.state.computers = [{ node: 'studio', name: 'Studio', offline: true, unavailable: 'Studio is offline.' }]
  await tell({ node: 'studio', name: 'Studio', offline: true })
  expect([talk().value, talk().disabled, find('Pause')!.disabled]).toEqual(['pi/small', true, true])
  expect(agent()!.textContent).toContain('offline')
  service.state.computers = [{ node: 'studio', name: 'Studio', unavailable: 'Needs Full on Studio.' }]
  await tell()
  expect(agent()!.querySelector('select')).toBeNull()
  expect(agent()!.textContent).toContain('Needs Full on Studio.')
  service.state.computers = [{ node: 'studio', name: 'Studio' }]
  await tell({ node: 'studio', name: 'Studio' })
  expect([talk().value, talk().disabled]).toEqual(['pi/small', false])
  expect(api.group.revision).toBe(revision)
})

describe('a bot of another computer whose settings stay open', () => {
  let word: (change?: { groupId?: string; node?: string }) => Promise<void>
  let finds: number
  /** Each read of the bot waits here, with what that computer said when it was asked. */
  let held: (() => void)[] | undefined
  beforeEach(() => {
    const heard = new Set<(change: { groupId?: string; node?: string }) => void>()
    finds = 0
    held = undefined
    word = async (change = { node: 'studio' }) => {
      await act(async () => heard.forEach((cb) => cb(change)))
      await settle()
    }
    const { request } = service
    ;(window as { mousse?: unknown }).mousse = {
      chats: { onGroupBotsChanged: (cb: (change: { groupId?: string; node?: string }) => void) => (heard.add(cb), () => heard.delete(cb)) },
      platformRequest: { request: async (method: string, input: never) => {
        const answer = await request(method, input)
        if (method === 'groups.responders.find') {
          finds++
          if (held) await new Promise<void>((resolve) => held!.push(resolve))
        }
        return answer
      } }
    }
    onStudio()
  })
  const there = (state: 'ready' | 'paused') => { service.state.elsewhere.get('notes')!.state = state }
  const says = () => agent()!.textContent

  it('shows a pause and a resume made there once told, and asks for neither by time', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await openNotes()
      const before = finds
      there('paused')
      await act(async () => vi.advanceTimersByTimeAsync(120_000))
      // A bot of this computer changed: nothing about that one.
      await word({ groupId: 'atlas' })
      expect(finds).toBe(before)
      await word()
      expect(finds).toBe(before + 1)
    } finally {
      vi.useRealTimers()
    }
    expect(says()).toContain('Paused')
    there('ready')
    await word()
    expect(says()).not.toContain('Paused')
    expect(find('Pause')!.disabled).toBe(false)
  })

  it('shows each answer while words keep coming, and reads once more after it', async () => {
    await openNotes()
    held = []
    there('paused')
    const before = finds
    await word()
    // Another computer says something again and again meanwhile.
    for (let i = 0; i < 5; i++) await word({ node: 'laptop' })
    expect(finds).toBe(before + 1)
    there('ready')
    const [first] = held.splice(0)
    await act(async () => first())
    await settle()
    expect(says()).toContain('Paused')
    expect(finds).toBe(before + 2)
    const [last] = held.splice(0)
    held = undefined
    await act(async () => last())
    await settle()
    expect(says()).not.toContain('Paused')
    expect(finds).toBe(before + 2)
  })

  it('takes no answer from before a change made here, whichever comes last', async () => {
    await openNotes()
    held = []
    await word()
    await click('Pause')
    expect(held).toHaveLength(2)
    const [older, newer] = held.splice(0)
    held = undefined
    await act(async () => newer())
    await settle()
    expect(says()).toContain('Paused')
    await act(async () => older())
    await settle()
    expect(says()).toContain('Paused')
  })

  it('takes the controls away with the access, and shows a pause made meanwhile once it is back', async () => {
    await openNotes()
    service.state.computers = [{ node: 'studio', name: 'Studio', unavailable: 'Needs Full on Studio.' }]
    there('paused')
    await word()
    expect(agent()!.querySelector('select')).toBeNull()
    expect(says()).toContain('Needs Full on Studio.')
    expect(says()).not.toContain('Paused')
    service.state.computers = [{ node: 'studio', name: 'Studio' }]
    await word()
    expect(says()).toContain('Paused')
  })

  it('shows a pause made while that computer was out of reach once it is heard again', async () => {
    await openNotes()
    service.state.computers = [{ node: 'studio', name: 'Studio', offline: true, unavailable: 'Studio is offline.' }]
    await word()
    expect(find('Pause')!.disabled).toBe(true)
    there('paused')
    service.state.computers = [{ node: 'studio', name: 'Studio' }]
    await word()
    expect(says()).toContain('Paused')
  })

  it('hears nothing more once it is closed', async () => {
    await openNotes()
    await act(async () => openBotSheet(undefined))
    const before = finds
    await word()
    expect(finds).toBe(before)
  })
})

it('finishes a lost change on the computer it was sent to', async () => {
  onStudio()
  await openNotes()
  service.state.loseAnswer = true
  await pickTalk('pi/big')
  expect(talk().disabled).toBe(true)
  await click('Try again')
  expect(service.state.saves).toHaveLength(2)
  expect(service.state.saves[1]).toEqual(service.state.saves[0])
  expect(service.state.saves[1]).toMatchObject({ node: 'studio' })
  expect([talk().value, talk().disabled]).toEqual(['pi/big', false])
})

it('turns a paused bot on only when told that a change does', async () => {
  notes('paused')
  await open()
  await click('Agent settings of Notes')
  await pickTalk('openai/mini')
  expect(service.state.saves).toEqual([])
  await click('Cancel')
  expect(talk().value).toBe('claude/sonnet')
  await pickTalk('openai/mini')
  await click('Save and resume')
  expect(service.state.saves).toMatchObject([{ botId: 'notes', instanceId: 'openai', model: 'mini', instructions: 'Old' }])
})

it('saves a new look for the Group with all else as it was', async () => {
  notes()
  await open()
  await click('Agent settings of Notes')
  await act(async () => [...agent()!.querySelectorAll<HTMLElement>('.bot-about-nav-row')].find((row) => row.textContent!.startsWith('Appearance'))!.click())
  await act(async () => dialog()!.querySelector<HTMLElement>('[aria-label="Purple"]')!.click())
  await submit('Save')
  expect(dialog()).toBeNull()
  expect(service.state.saves).toMatchObject([{ botId: 'notes', model: 'sonnet', instructions: 'Old', look: expect.stringMatching(/^v1\|purple\|/) }])
})

it('takes no late answer of a change into the settings of another account', async () => {
  notes()
  await open()
  await click('Agent settings of Notes')
  let refuse!: () => void
  answerSave(() => new Promise((_resolve, reject) => { refuse = () => reject(Object.assign(new Error(), { code: 'stale_revision' })) }))
  await pickTalk('openai/mini')
  expect(agent()!.textContent).toContain('Saving…')
  service.state.account = 'account-jo'
  await changed()
  expect(agent()).toBeNull()
  await act(async () => refuse())
  await settle()
  expect(agent()).toBeNull()
})

it('shows of somebody else’s bot only what this person may do with it, and closes when the bot is gone', async () => {
  await open()
  await act(async () => openBotSheet({ groupId: 'atlas', botId: 'build' }))
  await settle()
  expect(agent()!.textContent).toContain('Jo’s bot')
  expect([agent()!.querySelector('select'), find('Pause'), agent()!.querySelector('[data-about-page="prompt"]')]).toEqual([null, undefined, null])
  expect(find('Remove from Group')).toBeTruthy()
  asMember()
  await changed()
  expect(find('Remove from Group')).toBeUndefined()
  api.group.bots = api.group.bots.filter((bot) => bot.botId !== 'build')
  await changed()
  expect(agent()).toBeNull()
})

it('gives no controls for an own bot that the service does not run here', async () => {
  await open()
  expect(info()).toContain('Notes')
  expect(find('Agent settings of Notes')).toBeUndefined()
  expect(find('Pause Notes')).toBeUndefined()
})

const asMember = () => {
  api.group.role = api.group.members[0].role = 'member'
  api.group.members[2].role = 'owner'
}
it.each<[string, string, boolean, (() => void | Promise<unknown>)?]>([
  ['a member in #general', 'general', true, asMember],
  ['the owner in a private channel', 'design', true],
  ['a member in a private channel', 'design', false, asMember],
  ['the owner where only admins post', 'general', false, () =>
    api['groups.channels.posting']({ groupId: 'atlas', channelId: 'general', opId: 'x', expectedRevision: api.group.revision, adminsOnly: true })],
  ['a service from before Group bots', 'general', false, () => {
    service.request = async () => { throw Object.assign(new Error(), { code: 'method_not_available' }) }
    ;(window as { mousse?: unknown }).mousse = { platformRequest: { request: service.request } }
  }]
])('offers Add bot by who may: %s', async (_who, channelId, offered, prepare) => {
  await prepare?.()
  await open(channelId)
  expect(!!find('Add a bot')).toBe(offered)
  expect(info()).not.toContain('Couldn’t check')
})

it('starts nothing from an open menu once the connection is gone, and takes the menu away with the right to add', async () => {
  await open()
  const personal = ['groups.features', 'groups.personal.add', 'groups.personal.list']
  await act(async () => linkPermissions((async (method: string) => (method === 'groups.features' ? { methods: personal } : { bots: [] })) as never, personal))
  await settle()
  await click('Add a bot')
  await act(async () => useGroupsStore.setState({ online: false }))
  await click('Create group bot')
  await click('Add my bot')
  expect(dialog()).toBeNull()
  await act(async () => useGroupsStore.setState({ online: true }))
  await settle()
  await click('Add my bot')
  expect(dialog()!.textContent).toContain('Add your bot to #general')
  await click('Close')
  await click('Add a bot')
  const view = useGroupsStore.getState().view!
  await act(async () => useGroupsStore.setState({ view: { ...view, channel: { ...view.channel, adminsOnly: true } } }))
  expect(find('Create group bot')).toBeUndefined()
  expect(find('Add a bot')).toBeUndefined()
})

it('offers no follow-up, and keeps the one a bot had when something else is changed', async () => {
  const bot = { instanceId: 'claude', model: 'sonnet', instructions: '', allowed: ['mina'], state: 'ready' as const }
  api.group.bots.push({ botId: 'helper', name: 'Helper', ownerMemberId: 'mina', online: true })
  service.state.bots.set('general', [
    { ...bot, botId: 'notes', name: 'Notes', followUp: 'helper' },
    { ...bot, botId: 'helper', name: 'Helper' }
  ])
  await open()
  await click('Agent settings of Notes')
  expect(agent()!.textContent).not.toMatch(/follow/i)
  await editInstructions('New')
  await click('Save')
  expect(service.state.saves[0]).toMatchObject({ instructions: 'New', followUp: 'helper' })
})

it('shows Set up for a bot not set up on this computer and saves with its existing botId', async () => {
  service.state.bots.set('general', [
    { botId: 'notes', name: 'Notes', instanceId: '', model: '', instructions: '', allowed: ['mina'], state: 'not_set_up' }
  ])
  await open()
  expect(info()).toContain('Not set up on this computer')
  expect(find('Pause Notes')).toBeUndefined()
  await click('Set up Notes')
  expect(dialog()!.textContent).toContain('Set up Notes')
  expect(dialog()!.textContent).not.toContain('The model it used can’t answer here now')
  expect(field('Bot name')).toBeNull()
  await pick('Claude Sonnet')
  await type('Instructions', 'Ready here')
  await submit('Set up bot')
  expect(dialog()).toBeNull()
  expect(service.state.saves[0]).toMatchObject({
    botId: 'notes', name: 'Notes', instanceId: 'claude', model: 'sonnet', instructions: 'Ready here', allowed: ['mina']
  })
  expect(api.group.bots.filter((b) => b.name === 'Notes')).toHaveLength(1)
  expect(info()).not.toContain('Not set up on this computer')
})

it('shows a rollup only in the channel it was asked for, also when it arrives late', async () => {
  let answer!: (made: { text: string; through: string; messages: number }) => void
  const asked: string[] = []
  service.state.rollup = (input) => {
    asked.push(input.channelId)
    return new Promise((resolve) => (answer = resolve))
  }
  const made = { text: 'Design ships on Friday', through: '3', messages: 3 }
  await open('design')
  await pick('GPT mini', 'Rollup model')
  await click('Summarize')
  await act(async () => useGroupsStore.getState().open('atlas', 'general', 'channel'))
  await settle()
  await act(async () => answer(made))
  await settle()
  expect(info()).not.toContain(made.text)
  await click('Summarize')
  await act(async () => answer({ ...made, text: 'General is quiet' }))
  await settle()
  expect(info()).toContain('General is quiet')
  expect(asked).toEqual(['design', 'general'])
})
