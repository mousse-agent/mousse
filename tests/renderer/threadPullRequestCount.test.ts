// @vitest-environment jsdom
/** The icon beside a thread's pull request count says how the one that still matters stands: the newest open one, else the newest. */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { ThreadPullRequestCount } from '../../src/renderer/components/ThreadRowExtras'
import type { ThreadPullRequestSummary } from '../../src/shared/pullRequests'

type Standing = Pick<ThreadPullRequestSummary, 'state' | 'isDraft'>
const iconOf = (...standings: Standing[]) => {
  const template = document.createElement('template')
  template.innerHTML = renderToStaticMarkup(createElement(ThreadPullRequestCount, {
    threadId: 't1',
    pullRequests: standings.map((standing, index) => ({ number: index + 1, url: `https://github.com/acme/app/pull/${index + 1}`, nameWithOwner: 'acme/app', ...standing }))
  }))
  const icon = template.content.querySelector<SVGElement>('.threads-sidebar-pr-icon')
  return { state: icon?.dataset.state, shape: icon?.innerHTML, count: template.content.textContent }
}

it('takes the state of the newest open pull request, else of the newest', () => {
  expect(iconOf({ state: 'merged' })).toMatchObject({ state: 'merged', count: '1' })
  expect(iconOf({ state: 'open' }, { state: 'merged' })).toMatchObject({ state: 'open', count: '2' })
  expect(iconOf({ state: 'open' }, { state: 'open', isDraft: true }).state).toBe('draft')
  expect(iconOf({ state: 'merged' }, { state: 'closed' }).state).toBe('closed')
  // Linked before Mousse kept a state: no colour, the plain icon.
  expect(iconOf({}).state).toBeUndefined()
})

it('draws an open, a merged and a closed one differently', () => {
  const shapes = [iconOf({ state: 'open' }), iconOf({ state: 'merged' }), iconOf({ state: 'closed' })].map(({ shape }) => shape)
  expect(new Set(shapes).size).toBe(3)
  expect(iconOf({}).shape).toBe(shapes[0])
})
