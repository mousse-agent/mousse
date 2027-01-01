// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { NO_PROJECT_PLACES, placeProjects, projectSortDue, sortByThreads } from '../../src/renderer/lib/projectPlaces'
import { orderedThreadIds } from '../../src/renderer/lib/threadOrder'
import { useProjectSort } from '../../src/renderer/lib/useProjectSort'
import { useAppStore } from '../../src/renderer/stores/appStore'
import type { Project, Thread } from '../../src/shared/types'

vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

const HOUR = 60 * 60_000
const group = (id: string, over: { node?: string; pinnedAt?: string } = {}) => ({ id, project: { id, ...over } })
const ids = (groups: { id: string }[]) => groups.map((entry) => entry.id).join(' ')

const thread = (id: string, projectId: string) => ({ id, name: id, projectId, order: 0, createdAt: '2027-01-01', startedAt: '2027-01-01' }) as Thread

describe('the places of projects', () => {
  it.each([
    ['saved places are kept', [group('a'), group('b'), group('c')], ['c', 'a', 'b'], 'c a b'],
    ['before the first sort, the list order is', [group('a'), group('b')], [], 'a b'],
    ['one added here goes on top, one of another computer last', [group('a'), group('new'), group('there', { node: 'n' })], ['a'], 'new a there'],
    ['pinned ones come first', [group('a'), group('b'), group('pin', { pinnedAt: 'x' })], ['a', 'b', 'pin'], 'pin a b'],
    ['a removed project leaves no gap', [group('a'), group('c')], ['c', 'gone', 'a'], 'c a']
  ])('%s', (_name, groups, order, expected) => {
    expect(ids(placeProjects(groups, order))).toBe(expected)
  })

  it.each([
    ['most threads first, none last', 'a b c', { b: 5, c: 1 }, '', 'b c a'],
    ['equal ones keep their order', 'a b c d', { a: 2, b: 2, c: 2, d: 3 }, '', 'd a b c'],
    ['one that stays keeps its exact place', 'a b c d', { c: 9, d: 4, a: 1 }, 'b', 'c b d a'],
    ['also with no threads, on top', 'a b c', { b: 1, c: 2 }, 'a', 'a c b']
  ])('sorting: %s', (_name, placed, threads: Record<string, number>, stays, expected) => {
    expect(sortByThreads(placed.split(' ').map((id) => group(id)), (id) => threads[id] ?? 0, (entry) => stays.includes(entry.id)).join(' ')).toBe(expected)
  })

  const now = 1_000 * HOUR
  it.each([
    ['never sorted yet', { sortedAt: 0, lastUsedAt: now, windowHidden: false }, true],
    ['a day on, in use', { sortedAt: now - 24 * HOUR, lastUsedAt: now - HOUR / 2 + 1, windowHidden: false }, false],
    ['a day on, untouched for half an hour', { sortedAt: now - 24 * HOUR, lastUsedAt: now - HOUR / 2, windowHidden: false }, true],
    ['a day on, out of sight', { sortedAt: now - 24 * HOUR, lastUsedAt: now, windowHidden: true }, true],
    ['within the day, out of sight', { sortedAt: now - 24 * HOUR + 1, lastUsedAt: 0, windowHidden: true }, false]
  ])('sorts: %s', (_name, state, due) => {
    expect(projectSortDue({ ...state, now })).toBe(due)
  })

  it('the next-thread shortcut walks the projects in the places the sidebar shows', () => {
    const input = { projects: [{ id: 'a' }, { id: 'b' }], threads: [thread('in-a', 'a'), thread('in-b', 'b')], view: 'projects' as const }
    expect(orderedThreadIds({ ...input, projectOrder: ['b', 'a'] })).toEqual(['in-b', 'in-a'])
  })

  it('waits for the threads to load before the first sort, which would find every project empty', () => {
    const project = (id: string) => ({ id, name: id, path: `/p/${id}`, createdAt: '', order: 0 }) as Project
    useAppStore.setState({ projects: [project('a'), project('b')], threads: [], profileReady: true, workspaceReady: false, projectPlaces: NO_PROJECT_PLACES })
    const root = createRoot(document.createElement('div'))
    act(() => root.render(createElement(function Sorted() { useProjectSort(); return null })))
    expect(useAppStore.getState().projectPlaces).toEqual(NO_PROJECT_PLACES)
    act(() => useAppStore.setState({ threads: [thread('in-b', 'b')], workspaceReady: true }))
    expect(useAppStore.getState().projectPlaces.order).toEqual(['b', 'a'])
    act(() => root.unmount())
  })
})
