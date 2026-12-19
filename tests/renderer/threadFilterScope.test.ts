/**
 * The Threads tab's project filter takes several projects. `projectIds` is `null` for all projects (threads in no
 * project too), `[]` for none, or the project groups kept.
 *
 * Inputs that change the outcome: the filter before (all, none, some, every project listed), the action ("All
 * projects", tick, untick, a search suggestion, a chip's clear), and how many projects exist (none, some). A list that
 * comes to hold every project goes back to all, so threads in no project show again; clearing the last project goes back
 * to all, never to none; with no project at all "All projects" never leaves the list empty.
 */
import { afterEach, describe, expect, it } from 'vitest'
import type { Thread } from '../../src/shared/types'
import { filterNarrows, threadInFilter, type ThreadFilter } from '../../src/renderer/lib/threadFilter'
import { useThreadFilterStore } from '../../src/renderer/stores/threadFilterStore'

afterEach(() => useThreadFilterStore.setState(useThreadFilterStore.getInitialState(), true))

type Store = ReturnType<typeof useThreadFilterStore.getState>
const two = ['a', 'b']

describe('the Threads tab\'s projects', () => {
  const rows: { name: string; before: readonly string[] | null; act(store: Store): void; after: readonly string[] | null }[] = [
    { name: '"All projects" while all are kept unticks them all', before: null, act: (s) => s.toggleAllProjects(two), after: [] },
    { name: '"All projects" while every project is listed unticks them all', before: ['b', 'a'], act: (s) => s.toggleAllProjects(two), after: [] },
    { name: '"All projects" from none keeps all again', before: [], act: (s) => s.toggleAllProjects(two), after: null },
    { name: '"All projects" from some keeps all again', before: ['a'], act: (s) => s.toggleAllProjects(two), after: null },
    { name: '"All projects" with no project never leaves none', before: null, act: (s) => s.toggleAllProjects([]), after: null },
    { name: 'unticking one of all keeps the others', before: null, act: (s) => s.toggleProject('a', two), after: ['b'] },
    { name: 'ticking the last unticked one goes back to all', before: ['b'], act: (s) => s.toggleProject('a', two), after: null },
    { name: 'ticking one from none keeps it alone', before: [], act: (s) => s.toggleProject('a', two), after: ['a'] },
    { name: 'unticking the only kept one leaves none', before: ['a'], act: (s) => s.toggleProject('a', two), after: [] },
    { name: 'a suggestion from all keeps it alone', before: null, act: (s) => s.addProject('a', two), after: ['a'] },
    { name: 'a suggestion that completes the list goes back to all', before: ['a'], act: (s) => s.addProject('b', two), after: null },
    { name: 'a suggestion adds to some', before: ['a'], act: (s) => s.addProject('b', [...two, 'c']), after: ['a', 'b'] },
    { name: 'clearing one of several keeps the rest', before: ['a', 'b'], act: (s) => s.removeProject('a'), after: ['b'] },
    { name: 'clearing the last one goes back to all, not none', before: ['a'], act: (s) => s.removeProject('a'), after: null },
    { name: 'clearing "No projects" goes back to all', before: [], act: (s) => s.clearProjects(), after: null }
  ]
  it.each(rows)('$name', ({ before, act, after }) => {
    useThreadFilterStore.setState({ projectIds: before })
    act(useThreadFilterStore.getState())
    expect(useThreadFilterStore.getState().projectIds).toEqual(after)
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
  const base: ThreadFilter = { query: '', show: 'mine', projectIds: null, botIds: [], computerIds: [], archived: false }
  // p1b is a checkout grouped under p1.
  const context = { groupOf: (id: string) => (id === 'p1b' ? 'p1' : id), projectName: () => undefined, botName: () => undefined }
  const thread = (id: string, projectId?: string) => ({ id, name: id, createdAt: '', updatedAt: '', order: 0, projectId }) as Thread
  const threads = [thread('in-p1', 'p1'), thread('in-p1b', 'p1b'), thread('in-p2', 'p2'), thread('loose')]
  const kept = (projectIds: readonly string[] | null) =>
    threads.filter((entry) => threadInFilter(entry, { ...base, projectIds }, context)).map((entry) => entry.id)

  it.each([
    { projectIds: null, kept: ['in-p1', 'in-p1b', 'in-p2', 'loose'], narrows: false },
    { projectIds: [], kept: [], narrows: true },
    { projectIds: ['p1'], kept: ['in-p1', 'in-p1b'], narrows: true },
    { projectIds: ['p1', 'p2'], kept: ['in-p1', 'in-p1b', 'in-p2'], narrows: true }
  ])('$projectIds keeps $kept', ({ projectIds, kept: expected, narrows }) => {
    expect(kept(projectIds)).toEqual(expected)
    expect(filterNarrows({ ...base, projectIds })).toBe(narrows)
  })
})
