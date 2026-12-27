// @vitest-environment jsdom
/**
 * How a window asks what it shows of permissions. The Groups client takes eight requests at a time: a window that asks
 * for the same thing from many places leaves no room for the messages. Inputs: many places at once, one that comes while
 * the answer is on its way, a change meanwhile, failures that pass and refusals that don't, and nobody looking.
 */
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act } from './testAct'

const permissions = await import('../../src/renderer/stores/groupPermissions')
;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let host: HTMLElement, root: Root
let asked: { resolve(value: unknown): void; reject(error: unknown): void }[]
const answer = (n: number, methods: string[]) => act(async () => asked[n].resolve({ methods }))
const fail = (n: number, code: string) => act(async () => asked[n].reject(Object.assign(new Error(), { code })))
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
const Place = () => createElement('i', null, permissions.useOffered('atlas')('groups.private.start') ? 'yes' : 'no')
const places = (n: number) => act(async () => root.render(Array.from({ length: n }, (_, i) => createElement(Place, { key: i }))))
const shown = () => host.textContent

beforeEach(() => {
  vi.useFakeTimers()
  asked = []
  permissions.linkPermissions((() => new Promise((resolve, reject) => asked.push({ resolve, reject }))) as never, ['groups.features', 'groups.private.start'])
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  permissions.linkPermissions(undefined)
  host.remove()
  vi.useRealTimers()
})

it('asks once for all places, also for one that comes while the answer is on its way', async () => {
  await places(12)
  expect(asked).toHaveLength(1)
  await places(13)
  expect(asked).toHaveLength(1)
  await answer(0, ['groups.private.start'])
  expect(shown()).toBe('yes'.repeat(13))
})

it('asks again for a change that was told while an older answer was on its way, and shows the newer one', async () => {
  await places(3)
  await act(async () => permissions.permissionsChanged({ groupId: 'atlas', what: 'rights' }))
  expect(asked).toHaveLength(2)
  await answer(1, [])
  await answer(0, ['groups.private.start'])
  expect(shown()).toBe('nonono')
})

it.each(['busy', 'cannot_check', 'timeout'])('tries again by itself after %s, with growing pauses, and only while it is shown', async (code) => {
  await places(2)
  await fail(0, code)
  await pass(1000)
  expect(asked).toHaveLength(1)
  await pass(1500)
  expect(asked).toHaveLength(2)
  await fail(1, code)
  await pass(3000)
  expect(asked).toHaveLength(2)
  await pass(4000)
  expect(asked).toHaveLength(3)
  await answer(2, ['groups.private.start'])
  expect(shown()).toBe('yesyes')
  await pass(120_000)
  expect(asked).toHaveLength(3)

  await act(async () => permissions.permissionsMissed('atlas'))
  await fail(3, code)
  await places(0)
  await pass(120_000)
  expect(asked).toHaveLength(4)
})

it('takes a refusal as the answer', async () => {
  await places(1)
  await fail(0, 'access_denied')
  await pass(120_000)
  expect(asked).toHaveLength(1)
})

it('keeps nothing waiting for the account before', async () => {
  await places(1)
  await fail(0, 'busy')
  await act(async () => permissions.resetPermissions())
  expect(asked).toHaveLength(2)
  await answer(1, [])
  await pass(120_000)
  expect(asked).toHaveLength(2)
})
