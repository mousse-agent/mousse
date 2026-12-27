// @vitest-environment jsdom
/**
 * How a window asks what it shows of permissions. The Groups client takes eight requests at a time, for all windows, and
 * a window that asks for the same thing from many places leaves no room for the messages.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { act } from './testAct'

const permissions = await import('../../src/renderer/stores/groupPermissions')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root
let asked: ((methods: string[]) => Promise<void>)[]
const Place = () => createElement('i', null, permissions.useOffered('atlas')('groups.audience') ? 'yes' : 'no')
const places = (n: number) => act(async () => root.render(Array.from({ length: n }, (_, i) => createElement(Place, { key: i }))))

beforeEach(() => {
  asked = []
  permissions.linkPermissions((() => new Promise((resolve) => asked.push((methods) => act(async () => resolve({ methods }))))) as never, ['groups.features', 'groups.audience'])
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  permissions.linkPermissions(undefined)
  host.remove()
})

it('asks once for all places, also for one that comes while the answer is on its way', async () => {
  await places(12)
  expect(asked).toHaveLength(1)
  await places(13)
  expect(asked).toHaveLength(1)
  await asked[0](['groups.audience'])
  expect(host.textContent).toBe('yes'.repeat(13))
})

it('asks again for a change told while an answer was on its way, and shows the newer one', async () => {
  await places(3)
  await act(async () => permissions.permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  expect(asked).toHaveLength(2)
  await asked[1]([])
  await asked[0](['groups.audience'])
  expect(host.textContent).toBe('nonono')
})

it.each([
  ['access to the Group is lost', () => permissions.forgetPermissions('atlas')],
  ['the connection or the account changes', () => permissions.resetPermissions()],
  ['word was missed', () => permissions.permissionsMissed('atlas', true)]
])('still asks for a place that comes after %s', async (_, happens) => {
  await places(1)
  await places(0)
  await act(async () => happens())
  await places(2)
  expect(asked).toHaveLength(2)
  await asked[1](['groups.audience'])
  await asked[0]([])
  expect(host.textContent).toBe('yesyes')
})
