// @vitest-environment jsdom
/**
 * A change of a pull request shows at once, and what is shown ends as the host has it. The host here answers each call
 * when the test says so, since the order of the answers is what these are about.
 */
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { changePullRequest, refreshViewedPullRequest, useGitPullRequestStore, useViewedPullRequestDetail, useWithPendingChanges } from '../../src/renderer/stores/pullRequestStore'
import type { PullRequestChange } from '../../src/shared/pullRequestChanges'
import type { PullRequestDetail } from '../../src/shared/pullRequests'
import { plainPullRequest } from '../fixtures/pullRequestFacts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const target = { host: 'github.com', nameWithOwner: 'acme/app', number: 7 }
const label = (name: string) => ({ name, color: 'ededed', description: '' })
const labels = (add: string[], remove: string[] = []): PullRequestChange => ({ type: 'labels', add, remove })
const detail = (...names: string[]) => ({ ...plainPullRequest, identity: target, number: 7, state: 'open', mergeState: 'clean', labels: names.map(label) }) as unknown as PullRequestDetail

/** Calls that wait for the test to answer them, oldest first. */
function held<T>() {
  const waiting: Array<{ resolve(value: T): void; reject(error: Error): void }> = []
  const call = vi.fn((..._args: unknown[]) => new Promise<T>((resolve, reject) => waiting.push({ resolve, reject })))
  return {
    call,
    answer: (value: T) => act(async () => waiting.shift()!.resolve(value)),
    refuse: (message: string) => act(async () => waiting.shift()!.reject(new Error(message)))
  }
}

let view: ReturnType<typeof held<PullRequestDetail>>
let change: ReturnType<typeof held<{ labels: ReturnType<typeof label>[] }>>
let root: Root
let shown: string[]

function Page() {
  const page = useWithPendingChanges(useViewedPullRequestDetail(target)?.detail ?? null)
  shown = page?.labels.map(({ name }) => name) ?? []
  return null
}

beforeEach(async () => {
  view = held()
  change = held()
  Object.assign(window, { mousse: { pullRequests: { view: view.call, change: change.call } } })
  useGitPullRequestStore.setState({ viewedDetails: {}, pendingChanges: {} })
  root = createRoot(document.createElement('div'))
  await act(async () => root.render(createElement(Page)))
  await view.answer(detail('bug'))
  expect(shown).toEqual(['bug'])
})
afterEach(() => act(async () => root.unmount()))

const ask = async (...changes: PullRequestChange[]): Promise<Array<Promise<void>>> => {
  let asked: Array<Promise<void>> = []
  await act(async () => { asked = changes.map((next) => changePullRequest(target, next)) })
  for (const answer of asked) answer.catch(() => undefined)
  return asked
}

it('shows a change at once, and puts it back with the reason when the host refuses it', async () => {
  const [refused] = await ask(labels(['ready']))
  expect(shown).toEqual(['bug', 'ready'])
  await change.refuse('Needs triage access')
  await expect(refused).rejects.toThrow('Needs triage access')
  expect(shown).toEqual(['bug'])
  // What the host has now is read: a refused change may have been made in part.
  expect(view.call).toHaveBeenCalledTimes(2)
  await view.answer(detail('bug', 'triage'))
  expect(shown).toEqual(['bug', 'triage'])
})

it('sends the ticks made while one is on its way as one change, by what was asked last of each', async () => {
  await ask(labels(['a']), labels(['b']), labels(['c'], ['bug']), labels([], ['b']))
  expect(shown).toEqual(['a', 'c'])
  expect(change.call.mock.calls.map(([, sent]) => sent)).toEqual([labels(['a'])])
  await change.answer({ labels: [label('bug'), label('a')] })
  expect(shown).toEqual(['a', 'c'])
  expect(change.call.mock.calls[1]![1]).toEqual(labels(['c'], ['b', 'bug']))
  await change.answer({ labels: [label('a'), label('c')] })
  expect(shown).toEqual(['a', 'c'])
  expect(useGitPullRequestStore.getState().pendingChanges).toEqual({})
})

it('goes through the computer it was asked on, also when the page was open from another one first', async () => {
  const from = (threadId: string) => ({ ...target, threadId })
  await act(async () => { for (const [to, name] of [['pc:1', 'a'], ['pc:1', 'b'], ['mac:2', 'c']]) void changePullRequest(from(to), labels([name])) })
  for (const name of ['a', 'b', 'c']) await change.answer({ labels: [label(name)] })
  expect(change.call.mock.calls).toEqual([[from('pc:1'), labels(['a'])], [from('pc:1'), labels(['b'])], [from('mac:2'), labels(['c'])]])
})

it('is not undone by a read that began before it', async () => {
  await act(async () => { void refreshViewedPullRequest(target, { force: true }) })
  await ask(labels(['ready'], ['bug']))
  await change.answer({ labels: [label('ready')] })
  expect(shown).toEqual(['ready'])
  await view.answer(detail('bug'))
  expect(shown).toEqual(['ready'])
})
