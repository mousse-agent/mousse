// @vitest-environment jsdom
/** People are shown by their photo where GitHub gave one, and by their letter until it has loaded and wherever it can't be. */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { PersonMark } from '../../src/renderer/components/PullRequestPickers'
import { PeopleHostContext, rememberPhotos } from '../../src/renderer/components/peoplePhotos'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let host: HTMLDivElement
let root: Root
const show = (name: string, at = 'github.com', photo?: string) => act(async () => root.render(
  createElement(PeopleHostContext.Provider, { value: at }, createElement(PersonMark, { key: `${name}${at}`, name, photo }))
))
const image = () => host.querySelector('img')
const tell = (event: string) => act(async () => { image()!.dispatchEvent(new Event(event)) })

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
})
afterEach(async () => {
  await act(async () => root.unmount())
  host.remove()
})

it('shows the small photo once it has loaded, the letter for one that fails, and asks for neither again', async () => {
  rememberPhotos('github.com', { Ada: 'https://avatars.githubusercontent.com/u/1?v=4', 'helper[bot]': 'https://avatars.githubusercontent.com/in/2?v=4' })
  await show('ada')
  expect(image()!.src).toBe('https://avatars.githubusercontent.com/u/1?v=4&s=48')
  expect(image()!.dataset.loading).toBe('true')
  expect(host.textContent).toBe('A')
  await tell('load')
  expect(image()!.dataset.loading).toBeUndefined()
  await show('helper')
  await tell('error')
  expect(image()).toBeNull()
  await show('ada')
  expect(image()!.dataset.loading).toBeUndefined()
  await show('helper')
  expect(image()).toBeNull()
  expect(host.textContent).toBe('H')
})

it.each<[string, string, string, string | undefined]>([
  ['the same login on another host', 'ada', 'github.example.com', undefined],
  ['an address that is not GitHub’s for photos', 'mira', 'github.com', 'https://avatars.githubusercontent.com.example.com/u/1'],
  ['someone nothing was read of', 'jonas', 'github.com', undefined]
])('shows the letter for %s', async (_name, name, at, photo) => {
  rememberPhotos('github.com', { ada: 'https://avatars.githubusercontent.com/u/1?v=4' })
  await show(name, at, photo)
  expect(image()).toBeNull()
})
