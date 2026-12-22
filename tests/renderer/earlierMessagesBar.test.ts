// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EarlierMessagesBar, loadEarlierPage } from '../../src/renderer/components/EarlierMessagesBar'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { ChatMessage } from '../../src/shared/types'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const message = (id: string): ChatMessage => ({ id, role: 'user', content: id, timestamp: `2026-12-22T10:00:0${id}Z` }) as ChatMessage
type Page = { messages: ChatMessage[]; earlier?: { before: string; count: number } }
const initial = useAppStore.getInitialState()
let root: Root
let asked: Array<{ before: string; answer: (page: Page) => void; fail: (cause: Error) => void }>

const frame = () => act(async () => { await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0))) })
const view = (messages: ChatMessage[], earlier: Page['earlier']) =>
  act(async () => { useAppStore.getState().applyThreadView({ threadId: 't', messages, earlier } as never) })
/** An undo: the transcript is replaced by what is left of it. */
const undo = (messages: ChatMessage[], earlier: Page['earlier']) =>
  act(async () => { useAppStore.getState().applyThreadMessages({ threadId: 't', messages, replace: true, earlier } as never, 'p') })

/** How high the transcript is: jsdom measures every element as 0. Its one turn never fills it. */
let height: number

beforeEach(() => {
  asked = []
  height = 600
  for (const side of ['clientHeight', 'scrollHeight'] as const) vi.spyOn(Element.prototype, side, 'get').mockImplementation(() => height)
  ;(window as unknown as { mousse: unknown }).mousse = {
    threads: { loadEarlier: (_thread: string, before: string) => new Promise<Page>((answer, fail) => asked.push({ before, answer, fail })) }
  }
  useAppStore.setState({ ...initial, profileId: 'p', activeThreadId: 't', messages: [], earlierByThread: {} })
  root = createRoot(document.body.appendChild(document.createElement('div')))
})
afterEach(async () => {
  await act(async () => root.unmount())
  // No page stays on its way into the next test.
  await act(async () => { for (const page of asked) page.answer({ messages: [] }) })
  vi.restoreAllMocks()
  document.body.innerHTML = ''
  useAppStore.setState({ ...initial })
})

/** The bar beside a transcript of one turn, which does not fill the view. */
const show = async () => {
  const transcript = createElement('div', { className: 'an-message-list' }, createElement('div', { 'data-turn-key': 'a' }))
  await act(async () => root.render(createElement('div', null, transcript, createElement(EarlierMessagesBar))))
  await frame()
}
const places = () => asked.map((one) => one.before)
const failure = () => document.querySelector('[role="alert"]')?.textContent

it('loads the page the transcript needs now, also while one for the place it left is still on its way', async () => {
  await view([message('3'), message('4')], { before: '3', count: 2 })
  await show()
  expect(asked.map((one) => one.before)).toEqual(['3'])

  await view([message('7'), message('8')], { before: '7', count: 6 })
  await frame()
  expect(asked.map((one) => one.before)).toEqual(['3', '7'])

  // The late page changes nothing, and does not ask for the page in flight once more.
  await act(async () => { asked[0]!.answer({ messages: [message('1'), message('2')] }) })
  await frame()
  expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['7', '8'])
  expect(asked).toHaveLength(2)
  await act(async () => { asked[1]!.answer({ messages: ['1', '2', '3', '4', '5', '6'].map(message) }) })
  expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['1', '2', '3', '4', '5', '6', '7', '8'])
})

it('asks for a page once when the transcript comes back to its place while it is on its way', async () => {
  await view([message('3'), message('4')], { before: '3', count: 2 })
  await show()
  await view([message('7'), message('8')], { before: '7', count: 6 })
  await frame()
  await undo([message('3'), message('4')], { before: '3', count: 2 })
  await frame()
  expect(places()).toEqual(['3', '7'])
  await act(async () => { asked[0]!.answer({ messages: [message('1'), message('2')] }) })
  expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['1', '2', '3', '4'])
})

it('says a page failed only at the place it was for, and loads it when the transcript is back there', async () => {
  await view([message('3'), message('4')], { before: '3', count: 2 })
  await show()
  // It fails after the transcript began elsewhere: nothing to say there.
  await view([message('7'), message('8')], { before: '7', count: 6 })
  await act(async () => { asked[0]!.fail(new Error('The other computer is off.')) })
  expect(failure()).toBeUndefined()
  await frame()

  // It fails where the reader is: Retry shows, and nothing loads by itself. Back at the first place, that page loads.
  await act(async () => { asked[1]!.fail(new Error('The other computer is off.')) })
  expect(failure()).toBe('The other computer is off.')
  await frame()
  expect(places()).toEqual(['3', '7'])
  await undo([message('3'), message('4')], { before: '3', count: 2 })
  await frame()
  expect(failure()).toBeUndefined()
  expect(places()).toEqual(['3', '7', '3'])
})

it('loads a page that failed once Retry is pressed', async () => {
  await view([message('3'), message('4')], { before: '3', count: 2 })
  await show()
  await act(async () => { asked[0]!.fail(new Error('The other computer is off.')) })
  await act(async () => document.querySelector<HTMLButtonElement>('.earlier-messages-load')!.click())
  expect(failure()).toBeUndefined()
  expect(places()).toEqual(['3', '3'])
  await act(async () => { asked[1]!.answer({ messages: [message('1'), message('2')] }) })
  expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['1', '2', '3', '4'])
})

it('shares a page on its way with whoever else needs it, such as a quote further up', async () => {
  await view([message('3'), message('4')], { before: '3', count: 2 })
  await show()
  const forQuote = loadEarlierPage('t', '3')
  expect(places()).toEqual(['3'])
  await act(async () => { asked[0]!.answer({ messages: [message('1'), message('2')] }) })
  await forQuote
  expect(useAppStore.getState().messages.map((entry) => entry.id)).toEqual(['1', '2', '3', '4'])
  // Answered: asked again, it is a new request.
  void loadEarlierPage('t', '3')
  expect(places()).toEqual(['3', '3'])
})

it('loads nothing by itself while the transcript is behind another page', async () => {
  await view([message('5'), message('6')], { before: '5', count: 4 })
  await show()
  height = 0
  await act(async () => { asked[0]!.answer({ messages: [message('3'), message('4')], earlier: { before: '3', count: 2 } }) })
  await frame()
  expect(places()).toEqual(['5'])
})
