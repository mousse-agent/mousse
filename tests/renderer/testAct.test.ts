// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { act } from './testAct'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let root: Root
let host: HTMLElement
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const shows = async (text: string, ms: number) => {
  await act(async () => { root.render(createElement('p', null, text)); await wait(ms) })
  expect(host.textContent).toBe(text)
}

beforeEach(() => { host = document.createElement('div'); root = createRoot(host) })
afterEach(() => { act(() => root.unmount()) })

let late = false
// In the middle of a step when its time is up, and with more to do.
it.fails('a test that runs out of time', async () => {
  await act(async () => { await wait(120) })
  await act(async () => { late = true; await wait(120) })
}, 40)

it('leaves the test after it its own page', async () => { await shows('one', 200) })

it('and the ones after that', async () => {
  await shows('two', 0)
  expect(late).toBe(false)
})
