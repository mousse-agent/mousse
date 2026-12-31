/**
 * The Threads tab's project filter takes several projects. `projectIds` is `null` for all projects (threads in no
 * project too), `[]` for none, or the project groups kept.
 *
 * Inputs that change the outcome: the filter before (all, none, some, every project listed), the action ("All
 * projects", tick, untick, a search suggestion), and how many projects exist (none, some). A list that comes to hold
 * every project goes back to all, so threads in no project show again; with no project at all "All projects" never
 * leaves the list empty. A chip's clear always goes back to all (sidebarAffordances.test.ts).
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { Thread } from '../../src/shared/types'
import { filterNarrows, pickProjects, threadInFilter, type ThreadFilter } from '../../src/renderer/lib/threadFilter'
import { useThreadFilterStore } from '../../src/renderer/stores/threadFilterStore'

afterEach(() => useThreadFilterStore.setState(useThreadFilterStore.getInitialState(), true))

const two = ['a', 'b']

describe('the Threads tab\'s projects', () => {
  // picked: a project, or null for "All projects"; add: a search suggestion.
  const rows: { name: string; before: readonly string[] | null; picked: string | null; all?: readonly string[]; add?: boolean; after: readonly string[] | null }[] = [
    { name: '"All projects" while all are kept unticks them all', before: null, picked: null, after: [] },
    { name: '"All projects" while every project is listed unticks them all', before: ['b', 'a'], picked: null, after: [] },
    { name: '"All projects" from none keeps all again', before: [], picked: null, after: null },
    { name: '"All projects" from some keeps all again', before: ['a'], picked: null, after: null },
    { name: '"All projects" with no project never leaves none', before: null, picked: null, all: [], after: null },
    { name: 'unticking one of all keeps the others', before: null, picked: 'a', after: ['b'] },
    { name: 'ticking the last unticked one goes back to all', before: ['b'], picked: 'a', after: null },
    { name: 'ticking one from none keeps it alone', before: [], picked: 'a', after: ['a'] },
    { name: 'unticking the only kept one leaves none', before: ['a'], picked: 'a', after: [] },
    { name: 'a suggestion from all keeps it alone', before: null, picked: 'a', add: true, after: ['a'] },
    { name: 'a suggestion already kept changes nothing', before: ['a'], picked: 'a', add: true, after: ['a'] },
    { name: 'a suggestion that completes the list goes back to all', before: ['a'], picked: 'b', add: true, after: null },
    { name: 'a suggestion adds to some', before: ['a'], picked: 'b', all: [...two, 'c'], add: true, after: ['a', 'b'] }
  ]
  it.each(rows)('$name', ({ before, picked, all = two, add, after }) => {
    expect(pickProjects(before, picked, all, add)).toEqual(after)
  })

  it('lasts the session only: a profile\'s load and a bot\'s "See all" go back to all', () => {
    useThreadFilterStore.setState({ projectIds: ['a'] })
    useThreadFilterStore.getState().showBot('bot')
    expect(useThreadFilterStore.getState().projectIds).toBeNull()
    useThreadFilterStore.setState({ projectIds: [] })
    useThreadFilterStore.getState().load('profile-2')
    expect(useThreadFilterStore.getState().projectIds).toBeNull()
  })
})

describe('which threads the projects keep', () => {
  const base: ThreadFilter = { query: '', show: 'mine', projectIds: null, botIds: [], computerIds: [], archived: false, hidden: false }
  // p1b is a checkout grouped under p1.
  const context = { groupOf: (id: string | undefined) => (id === 'p1b' ? 'p1' : id ?? ':other'), projectName: () => undefined, botName: () => undefined }
  const thread = (id: string, projectId?: string) => ({ id, name: id, createdAt: '', updatedAt: '', order: 0, projectId }) as Thread
  const threads = [thread('in-p1', 'p1'), thread('in-p1b', 'p1b'), thread('in-p2', 'p2'), thread('loose')]
  const kept = (projectIds: readonly string[] | null) =>
    threads.filter((entry) => threadInFilter(entry, { ...base, projectIds }, context)).map((entry) => entry.id)

  it.each([
    { projectIds: null, kept: ['in-p1', 'in-p1b', 'in-p2', 'loose'], narrows: false },
    { projectIds: [], kept: [], narrows: true },
    { projectIds: [':other'], kept: ['loose'], narrows: true },
    { projectIds: ['p1'], kept: ['in-p1', 'in-p1b'], narrows: true },
    { projectIds: ['p1', 'p2'], kept: ['in-p1', 'in-p1b', 'in-p2'], narrows: true }
  ])('$projectIds keeps $kept', ({ projectIds, kept: expected, narrows }) => {
    expect(kept(projectIds)).toEqual(expected)
    expect(filterNarrows({ ...base, projectIds })).toBe(narrows)
  })

  it('excludes user-hidden threads by default, shows them under Hidden or search', () => {
    const sample: Thread[] = [
      { id: 'normal', name: 'Normal chat', createdAt: '', updatedAt: '', order: 0 },
      { id: 'hidden-forever', name: 'Quiet forever', createdAt: '', updatedAt: '', order: 0, hide: { mode: 'forever' } },
      { id: 'hidden-reply', name: 'Wait reply', createdAt: '', updatedAt: '', order: 0, hide: { mode: 'until_reply' } },
      { id: 'hidden-expired', name: 'Woke up', createdAt: '', updatedAt: '', order: 0, hide: { mode: 'until', until: '2020-01-01T00:00:00.000Z' } },
      { id: 'bot-hidden', name: 'Bot job', createdAt: '', updatedAt: '', order: 0, hidden: true, startedByBot: { botId: 'b1', name: 'Alpha' } },
      { ...thread('user-hidden-job'), startedByBot: { botId: 'b1', name: 'Alpha' }, hide: { mode: 'forever' } }
    ]
    const ids = (f: ThreadFilter) => sample.filter((entry) => threadInFilter(entry, f, context)).map((entry) => entry.id)
    expect(ids(base)).toEqual(['normal', 'hidden-expired'])
    expect(ids({ ...base, hidden: true })).toEqual(['hidden-forever', 'hidden-reply'])
    expect(ids({ ...base, hidden: true, show: 'bots' })).toEqual([])
    expect(ids({ ...base, hidden: true, query: 'bot' })).toEqual([])
    expect(ids({ ...base, show: 'bots' })).toEqual(['bot-hidden', 'user-hidden-job'])
    expect(ids({ ...base, botIds: ['b1'] })).toEqual(['bot-hidden', 'user-hidden-job'])
    expect(ids({ ...base, query: 'quiet' })).toEqual(['hidden-forever'])
    expect(ids({ ...base, query: 'bot' })).toEqual(['bot-hidden'])
    expect(filterNarrows({ ...base, hidden: true })).toBe(true)
  })
})
