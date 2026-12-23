// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { DevicesInput } from '../../src/shared/groups'

const { GroupDevices } = await import('../../src/renderer/components/groups/GroupDevices')
const { useGroupsStore } = await import('../../src/renderer/stores/groupsStore')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const groupId = 'a'.repeat(32)
let root: Root | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.innerHTML = ''
})
const listed = (requests = [{ requestId: 'e'.repeat(32), comparison: 'ab12cd34', expires: 9 }]) => ({
  groupId,
  group: 'f'.repeat(32),
  memberId: 'b'.repeat(32),
  devices: [
    { deviceId: 'd'.repeat(32), current: true, revoked: false },
    { deviceId: '1'.repeat(32), current: false, revoked: false }
  ],
  requests
})
async function render(
  devices: (input: DevicesInput) => Promise<unknown>,
  status?: (input: unknown) => Promise<unknown>,
  group = { groupId, revision: '7' }
) {
  useGroupsStore.getState().connectDevices(devices as never, status as never)
  useGroupsStore.setState({ online: true, refresh: vi.fn(async () => undefined) })
  const host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(async () => root!.render(createElement(GroupDevices, { view: { group, channel: {} } as never })))
}
async function rerender(group: { groupId: string; revision: string }) {
  await act(async () => root!.render(createElement(GroupDevices, { view: { group, channel: {} } as never })))
}
const button = (label: string) =>
  [...document.body.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)!

it('lists this member’s devices and a request with its comparison code', async () => {
  await render(async () => listed())
  expect(document.body.textContent).toContain('Your devices · 2')
  expect(document.body.textContent).toContain('This device')
  expect(document.body.textContent).toContain('Code AB12 CD34')
  // The current device cannot be removed from here.
  expect(button('Remove device dddddddd')).toBeUndefined()
  expect(button('Remove device 11111111')).toBeTruthy()
})

const twoRequests = [
  { requestId: 'e'.repeat(32), comparison: 'ab12cd34', expires: 9 },
  { requestId: '3'.repeat(32), comparison: '99887766', expires: 9 }
]
const addFor = (code: string) =>
  [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Add' && b.getAttribute('aria-label')?.includes(code))!

it('names each Add by the code it approves', async () => {
  await render(async () => listed(twoRequests))
  const adds = [...document.body.querySelectorAll('button')].filter((b) => b.textContent?.trim() === 'Add')
  expect(adds.map((b) => b.getAttribute('aria-label'))).toEqual(['Add device with code AB12 CD34', 'Add device with code 9988 7766'])
})

it('a retry after the revision moved resends the frozen request, reading status first', async () => {
  const writes: DevicesInput[] = []
  const status = vi.fn(async () => {
    throw Object.assign(new Error('unknown'), { code: 'unknown_operation' })
  })
  let fail = true
  await render(async (input) => {
    if (input.action === 'list') return listed()
    writes.push(input)
    if (fail) {
      fail = false
      throw new Error('lost')
    }
    return { revision: '9', deviceId: '2'.repeat(32) }
  }, status)
  await act(async () => addFor('AB12 CD34').click())
  expect(document.body.textContent).toContain('Could not add this device')
  // The Group moved on meanwhile: the retry must not pick up the new revision.
  await rerender({ groupId, revision: '8' })
  await act(async () => addFor('AB12 CD34').click())
  expect(status).toHaveBeenCalledOnce()
  expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual(writes[0])
  expect(writes[0]).toMatchObject({ action: 'approve', expectedRevision: '7' })
})

it('keeps the frozen request when Group info is closed and opened again', async () => {
  const writes: DevicesInput[] = []
  let fail = true
  const devices = async (input: DevicesInput) => {
    if (input.action === 'list') return listed()
    writes.push(input)
    if (fail) {
      fail = false
      throw new Error('lost')
    }
    return { revision: '9', deviceId: '2'.repeat(32) }
  }
  await render(devices)
  await act(async () => addFor('AB12 CD34').click())
  act(() => root!.unmount())
  root = undefined
  document.body.innerHTML = ''
  await render(devices, undefined, { groupId, revision: '8' })
  await act(async () => addFor('AB12 CD34').click())
  expect(writes[1]).toEqual(writes[0])
})

it('a write the child answers is not kept: the next one gets its own opId', async () => {
  const writes: DevicesInput[] = []
  await render(async (input) => {
    if (input.action === 'list') return listed()
    writes.push(input)
    return { revision: '8' }
  })
  await act(async () => button('Remove device 11111111').click())
  await act(async () => button('Remove device 11111111').click())
  expect((writes[0] as { opId: string }).opId).not.toBe((writes[1] as { opId: string }).opId)
})

function lostOnce(writes: DevicesInput[]) {
  let fail = true
  return async (input: DevicesInput) => {
    if (input.action === 'list') return listed()
    writes.push(input)
    if (fail) {
      fail = false
      throw new Error('lost')
    }
    return { revision: '9', deviceId: '2'.repeat(32) }
  }
}

it('keeps the frozen request when the receipt lookup is denied, and says it cannot confirm yet', async () => {
  const writes: DevicesInput[] = []
  let denied = true
  const status = vi.fn(async () => {
    if (denied) {
      denied = false
      throw Object.assign(new Error('denied'), { code: 'access_denied' })
    }
    throw Object.assign(new Error('unknown'), { code: 'unknown_operation' })
  })
  await render(lostOnce(writes), status)
  await act(async () => addFor('AB12 CD34').click())
  await act(async () => addFor('AB12 CD34').click())
  expect(document.body.textContent).toContain('Can’t confirm this yet')
  expect(writes).toHaveLength(1)
  await act(async () => addFor('AB12 CD34').click())
  expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual(writes[0])
})

it('a committed approval read back as {revision} settles, with nothing sent again', async () => {
  const writes: DevicesInput[] = []
  let opId = ''
  const status = vi.fn(async () => ({ opId, state: 'committed', result: { revision: '9' } }))
  await render(lostOnce(writes), status)
  await act(async () => addFor('AB12 CD34').click())
  opId = (writes[0] as { opId: string }).opId
  await act(async () => addFor('AB12 CD34').click())
  expect(status).toHaveBeenCalledOnce()
  expect(writes).toHaveLength(1)
  expect(document.body.textContent).not.toContain('Can’t confirm this yet')
})

it('a receipt that does not fit the write keeps it frozen and sends nothing', async () => {
  const cases = [
    { revision: '9', channelId: 'c'.repeat(32) },
    { groupId, inviteId: 'f'.repeat(32), purpose: 'member', locator: 'L', expires: 1 },
    { revision: '9', deviceId: '2'.repeat(32) }
  ]
  for (const [n, result] of cases.entries()) {
    // A request of its own per case: the store keeps each frozen write.
    const request = { requestId: String(n + 5).repeat(32), comparison: '1234567' + n, expires: 9 }
    const code = '1234 567' + n
    const writes: DevicesInput[] = []
    let opId = ''
    const status = vi.fn(async () => ({ opId, state: 'committed', result }))
    let fail = true
    await render(async (input) => {
      if (input.action === 'list') return listed([request])
      writes.push(input)
      if (fail) {
        fail = false
        throw new Error('lost')
      }
      return { revision: '9' }
    }, status)
    await act(async () => addFor(code).click())
    opId = (writes[0] as { opId: string }).opId
    await act(async () => addFor(code).click())
    expect(writes).toHaveLength(1)
    expect(document.body.textContent).toContain('Can’t confirm this yet')
    act(() => root!.unmount())
    root = undefined
    document.body.innerHTML = ''
  }
})

it('a receipt under another opId keeps a removal frozen', async () => {
  const writes: DevicesInput[] = []
  let fail = true
  const status = vi.fn(async () => ({ opId: 'someone-else', state: 'committed', result: { revision: '9' } }))
  await render(async (input) => {
    if (input.action === 'list') return listed()
    writes.push(input)
    if (fail) {
      fail = false
      throw new Error('lost')
    }
    return { revision: '9' }
  }, status)
  await act(async () => button('Remove device 11111111').click())
  await act(async () => button('Remove device 11111111').click())
  expect(writes).toHaveLength(1)
  expect(document.body.textContent).toContain('Can’t confirm this yet')
})

it('stays hidden when the client does not list devices for this Group', async () => {
  await render(async () => {
    throw Object.assign(new Error('unsupported'), { code: 'unsupported' })
  })
  expect(document.body.textContent).toBe('')
})

it('shows addedAt date when present and omits it gracefully for older servers', async () => {
  const addedAt = Date.UTC(2026, 5, 15)
  await render(async () => ({
    ...listed([]),
    devices: [
      { deviceId: 'd'.repeat(32), current: true, revoked: false, addedAt },
      { deviceId: '1'.repeat(32), current: false, revoked: false }
    ]
  }))
  expect(document.body.textContent).toContain('Added ' + new Date(addedAt).toLocaleDateString())
  expect(button('Remove device 11111111')).toBeTruthy()
})
