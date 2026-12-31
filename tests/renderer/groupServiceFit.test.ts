// @vitest-environment jsdom
/**
 * Approval cards and request lines against what the profile service answers (its approvals and requests modules). What
 * is lost here is an answer sent twice or never, or a person told that nothing happened when it did.
 * Inputs: an answer that was lost, a card that is being sent, one that another took the place of, one the service takes
 * nothing for, an end that comes while it is on screen, and a request that moved on after a lost answer.
 */
import { createElement, Fragment } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ApprovalCard, GroupRequest } from '../../src/shared/groupPermissions'
import { act } from './testAct'

vi.mock('../../src/renderer/dictation/microphone', () => ({}))
const { GroupApprovalCard } = await import('../../src/renderer/components/groups/GroupApprovalCard')
const { GroupRequestLine } = await import('../../src/renderer/components/groups/GroupRequestLine')
const { refusedWords } = await import('../../src/renderer/components/groups/groupNotices')
const { linkPermissions, permissionsChanged, useApprovals, useGroupRead } = await import('../../src/renderer/stores/groupPermissions')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
const at = { groupId: 'g', channelId: 'c' }
const people = {
  members: [{ memberId: 'sam', name: 'Sam' }, { memberId: 'priya', name: 'Priya' }],
  bots: [{ botId: 'scout', name: 'Scout' }]
} as never
const coded = (code: string) => Object.assign(new Error(code), { code })
const open = (change: Partial<ApprovalCard> = {}): ApprovalCard => ({
  ...at, conversationId: 'p', approvalId: 'a1', botId: 'scout', messageId: 'm', askerId: 'priya', askerName: 'Priya',
  question: 'Are you around?', state: 'open', text: 'Yes, from 3.', files: [], digest: 'd1', expires: Date.now() + 3_600_000, canToday: true,
  audience: {
    version: 1, everyone: false, laterReadEarlier: false, bots: [{ botId: 'scout', name: 'Scout' }],
    readers: [{ memberId: 'priya', name: 'Priya', why: 'started' }, { memberId: 'sam', name: 'Sam', why: 'you' }, { memberId: 'kim', name: 'Kim', why: 'chosen' }]
  },
  ...change
})
const wants = (change: Partial<GroupRequest> = {}): GroupRequest => ({
  ...at, requestId: 'r', version: 1, messageId: 'm', botId: 'scout', askerId: 'priya', state: 'notice', notice: 'confirm_action', can: ['confirm'],
  confirm: { digest: 'step', ability: 'create_event', input: [{ label: 'Title', value: 'Lunch' }], receivers: [], expires: Date.now() + 3_600_000, as: 'asker' },
  ...change
})

let host: HTMLElement, root: Root
let cards: ApprovalCard[], requests: GroupRequest[]
let calls: { method: string; input: Record<string, unknown> }[]
/** What the service does with the next change. */
let change: (method: string, input: Record<string, unknown>) => unknown

const LINES = { ...at }
function Place() {
  const approvals = useApprovals()
  const { value } = useGroupRead('groups.requests.list', LINES)
  return createElement(Fragment, null,
    ...approvals.cards.map((card) => createElement(GroupApprovalCard, { key: card.approvalId, card, me: 'sam', botName: 'Scout' })),
    ...(value?.requests ?? []).map((request) => createElement(GroupRequestLine, { key: request.requestId, request, group: people, me: 'priya', onOpen: () => {} }))
  )
}
const text = () => host.textContent!
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent!.trim() === name)
const press = async (name: string) => {
  const found = button(name)
  if (!found || found.disabled) throw new Error('No button to press: ' + name)
  await act(async () => found.click())
}
const until = (check: () => void) => act(() => vi.waitFor(check))
const sent = (method: string) => calls.filter((c) => c.method === method).map((c) => c.input)
const show = async () => {
  await act(async () => root.render(createElement(Place)))
}

beforeEach(() => {
  cards = []
  requests = []
  calls = []
  change = () => {
    throw coded('not_available')
  }
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  linkPermissions(
    (async (method: string, input: Record<string, unknown>) => {
      calls.push({ method, input: structuredClone(input) })
      if (method === 'groups.approvals.list') return structuredClone({ cards, agreements: [] })
      if (method === 'groups.requests.list') return structuredClone({ requests })
      return structuredClone(change(method, input))
    }) as never,
    ['groups.approvals.list', 'groups.approvals.decide', 'groups.approvals.revise', 'groups.approvals.end', 'groups.requests.list', 'groups.requests.confirm', 'groups.requests.cancel']
  )
})
afterEach(async () => {
  await act(async () => root.unmount())
  linkPermissions(undefined)
  host.remove()
  vi.useRealTimers()
})

it('finishes an OK whose answer was lost, also once the service lists it as being sent', async () => {
  cards = [open()]
  await show()
  await until(() => expect(button('Allow Once')).toBeTruthy())
  // The OK was recorded, and the server of the Group could not be reached.
  change = () => {
    cards = [open({ state: 'sending', canToday: false })]
    throw coded('cannot_check')
  }
  await press('Allow Once')
  await act(async () => permissionsChanged({ groupId: 'g', what: 'approvals' }))
  await until(() => expect(text()).toContain('Sending your answer'))
  change = () => {
    cards = []
    return open({ state: 'sent', sentAs: 'm2', canToday: false })
  }
  await press('Try again')
  await until(() => expect(text()).not.toContain('Sending your answer'))
  const tries = sent('groups.approvals.decide')
  expect(tries).toHaveLength(2)
  expect(tries[1]).toEqual(tries[0])
})

it('offers no second try for a card that is being sent and was not pressed here', async () => {
  cards = [open({ state: 'sending', canToday: false })]
  await show()
  await until(() => expect(text()).toContain('Sending your answer'))
  expect(button('Try again')).toBeUndefined()
})

it('says so when the service does not take the new text, and keeps what was written', async () => {
  cards = [open()]
  await show()
  await until(() => expect(button('Edit')).toBeTruthy())
  await press('Edit')
  const box = host.querySelector('textarea')!
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Yes,\tfrom 3.')
    box.dispatchEvent(new Event('input', { bubbles: true }))
  })
  change = () => {
    throw coded('approval_void')
  }
  await press('Make new card')
  await until(() => expect(host.querySelector('[role="alert"]')).toBeTruthy())
  expect(host.querySelector('textarea')!.value).toBe('Yes,\tfrom 3.')
  expect(button('Make new card')!.disabled).toBe(false)
})

it('shows only the new card once fewer people were chosen', async () => {
  cards = [open()]
  await show()
  await until(() => expect(button('Choose fewer')).toBeTruthy())
  await press('Choose fewer')
  await act(async () => host.querySelector<HTMLInputElement>('.group-approval-fewer input')!.click())
  change = () => {
    const { audience } = open()
    cards = [open({ approvalId: 'a2', digest: 'd2', changed: ['readers'], audience: { ...audience, readers: audience.readers.filter((r) => r.memberId !== 'kim') } })]
    return cards[0]
  }
  await press('Make new card')
  await until(() => {
    expect(host.querySelectorAll('.group-approval')).toHaveLength(1)
    expect(text()).toContain('Changed since the last card')
  })
  expect(sent('groups.approvals.revise')).toMatchObject([{ approvalId: 'a1', digest: 'd1', memberIds: ['priya', 'sam'] }])
})

it('offers fewer people only where the service takes that: not where people who join later read it', async () => {
  const { audience } = open()
  cards = [open({ conversationId: undefined, audience: { ...audience, laterReadEarlier: true } })]
  await show()
  await until(() => expect(button('Allow Once')).toBeTruthy())
  expect(button('Choose fewer')).toBeUndefined()
})

it('re-reads approvals instead of sending an empty revise on a void card, and hides Choose fewer', async () => {
  cards = [open({ state: 'void', digest: 'd2', changed: ['readers'], canToday: false })]
  await show()
  await until(() => expect(button('Check again')).toBeTruthy())
  expect(button('Choose fewer')).toBeUndefined()
  cards = [open({ approvalId: 'a2', digest: 'd3', canToday: true })]
  await press('Check again')
  await until(() => expect(button('Allow Once')).toBeTruthy())
  expect(sent('groups.approvals.revise')).toEqual([])
})

it('reads again once what is on screen has ended, and not on a timer after that', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const soon = Date.now() + 5000
  cards = [open({ state: 'today', until: soon, sentAs: 'm2', canToday: false })]
  requests = [wants({ confirm: { ...wants().confirm!, expires: soon } })]
  await show()
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect([button('End now'), button('Reject')].every(Boolean)).toBe(true)
  cards = []
  requests = []
  await act(() => vi.advanceTimersByTimeAsync(4000))
  expect(button('End now')).toBeTruthy()
  await act(() => vi.advanceTimersByTimeAsync(3000))
  expect([button('End now'), button('Reject')]).toEqual([undefined, undefined])
  const asked = calls.length
  await act(() => vi.advanceTimersByTimeAsync(3_600_000))
  expect(calls).toHaveLength(asked)
})

it('names the step in words, and after a lost yes takes only that yes again, until the request moved on', async () => {
  requests = [wants()]
  await show()
  await until(() => expect(button('Create an event')).toBeTruthy())
  change = () => {
    throw coded('cannot_check')
  }
  await press('Create an event')
  await until(() => expect(button('Create an event')!.disabled).toBe(false))
  expect(button('Reject')!.disabled).toBe(true)
  await press('Create an event')
  await until(() => expect(button('Create an event')!.disabled).toBe(false))
  const tries = sent('groups.requests.confirm')
  expect(tries).toHaveLength(2)
  expect(tries[1]).toEqual(tries[0])
  // It had gone through.
  requests = [wants({ version: 2, state: 'working', notice: undefined, confirm: undefined, can: ['cancel'] })]
  await act(async () => permissionsChanged({ groupId: 'g', what: 'requests' }))
  await until(() => expect(button('Cancel')?.disabled).toBe(false))
})

it('does not say that nothing was changed where the service says it of a change that went through', () => {
  expect(refusedWords('not_available')).toContain('Nothing was changed')
  expect(refusedWords('limit')).not.toContain('Nothing was')
})

const passing = (confirm: Partial<NonNullable<GroupRequest['confirm']>> = {}): GroupRequest => wants({
  botId: 'scout', notice: 'confirm_passing_on',
  confirm: {
    digest: 'step', ability: 'free_busy', toBotId: 'ledger', as: 'asker', expires: Date.now() + 3_600_000,
    input: [{ label: 'From', value: 'Thursday' }, { label: 'To', value: 'Friday' }],
    receivers: [{ memberId: 'sam', name: 'Sam', why: 'bot_owner', botId: 'ledger' }, { memberId: 'ana', name: 'Ana', why: 'group_owner' }],
    ...confirm
  }
})
const line = (request: GroupRequest, me = 'priya') =>
  act(async () => root.render(createElement(GroupRequestLine, {
    request, me, onOpen: () => {}, group: { members: [{ memberId: 'priya', name: 'Priya' }, { memberId: 'sam', name: 'Sam' }], bots: [{ botId: 'scout', name: 'Scout' }, { botId: 'ledger', name: 'Ledger' }] } as never
  })))

it('asks before a bot passes something on with the whole step: what, with what, to which bot and who would see it', async () => {
  await line(passing())
  for (const words of ['Scout wants to ask Ledger this.', 'Sam (Ledger’s owner), Ana (Group owner)', 'See when I’m free', 'From', 'Thursday', 'To', 'Friday']) expect(text()).toContain(words)
  expect([button('Ask')!.disabled, button('Don’t ask')!.disabled]).toEqual([false, false])
})

it.each<[string, Partial<NonNullable<GroupRequest['confirm']>>]>([
  ['the bot it goes to is not known here', { toBotId: 'gone' }],
  ['nobody is named who would see it', { receivers: [] }],
  ['its input is not shown', { input: [] }]
])('takes no yes for a step that is not all on screen, and still a no: %s', async (_name, confirm) => {
  await line(passing(confirm))
  expect(text()).toContain('Can’t check this step right now.')
  expect([button('Ask')!.disabled, button('Don’t ask')!.disabled]).toEqual([true, false])
})

it('tells the owner of what an action uses who asked for it and exactly what it is', async () => {
  const { confirm } = wants()
  await line(wants({ confirm: { ...confirm!, as: 'resource_owner' } }), 'sam')
  for (const words of ['Scout wants to do this.', 'Priya asked for it.', 'Create an event', 'Title', 'Lunch']) expect(text()).toContain(words)
  // An action names those it reaches in its input. That nobody else would see it is no reason to refuse a yes.
  expect(button('Allow Once')!.disabled).toBe(false)
})

it('lifts approval edit maxLength only while uncapped.approvals is true and keeps the text on a limit refusal', async () => {
  const longText = 'x'.repeat(4001)
  try {
    useGroupsStore.setState({ uncapped: new Map() })
    cards = [open()]
    await show()
    await until(() => expect(button('Edit')).toBeTruthy())
    await press('Edit')
    const box = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Answer"]')!
    expect(box().getAttribute('maxlength')).toBe('4000')

    await act(async () => {
      useGroupsStore.setState({ uncapped: new Map([['g', { approvals: true, botText: false }]]) })
    })
    expect(box().getAttribute('maxlength')).toBeNull()

    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setValue.call(box(), longText)
      box().dispatchEvent(new Event('input', { bubbles: true }))
    })
    change = () => {
      throw coded('limit')
    }
    await press('Make new card')
    await until(() => expect(text()).toContain(refusedWords('limit')))
    expect(box().value).toBe(longText)
  } finally {
    useGroupsStore.setState({ uncapped: new Map() })
  }
})
