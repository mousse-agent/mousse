import { describe, expect, it } from 'vitest'
import { createFilesSearchState, filesSearchKeyAction, filesSearchReducer, searchKey, snippetHighlight, type FilesSearchAction, type FilesSearchState } from '../src/renderer/components/filesSearchState'
import { fileWorkspaceScope } from '../src/renderer/stores/filesStore'
import type { FileSearchResponse, FileSearchResult } from '../src/shared/types'

const SCOPE = fileWorkspaceScope('default', 'thread-a', 'project-a')
const OTHER_SCOPE = fileWorkspaceScope('default', 'thread-b', 'project-a')

function file(path: string, positions: number[] = []): FileSearchResult {
  return { path, kind: 'file', score: 1, positions }
}

function filesResponse(results: FileSearchResult[], over: Partial<FileSearchResponse> = {}): FileSearchResponse {
  return {
    root: '/repo',
    source: 'git',
    results,
    indexed: results.length,
    indexedAt: null,
    truncated: false,
    indexing: false,
    complete: true,
    ...over
  }
}

function reduce(state: FilesSearchState, ...actions: FilesSearchAction[]): FilesSearchState {
  return actions.reduce(filesSearchReducer, state)
}

/** A box that asked `query` as request 1 and got `response`. */
function answeredFiles(query: string, response: FileSearchResponse, scopeKey = SCOPE): FilesSearchState {
  const state = reduce(createFilesSearchState('files', scopeKey), { type: 'query', query })
  return reduce(
    state,
    { type: 'request-started', request: 1, key: searchKey(state) },
    { type: 'response', request: 1, scopeKey, key: searchKey(state), result: { mode: 'files', response } }
  )
}

const twentyFiles = Array.from({ length: 20 }, (_, i) => file(`src/file${String(i).padStart(2, '0')}.ts`))

describe('quick open state', () => {
  it('drops an answer for an earlier request', () => {
    const typed = reduce(createFilesSearchState('files', SCOPE), { type: 'query', query: 'a' })
    const first = searchKey(typed)
    const second = reduce(typed, { type: 'query', query: 'ab' })
    const asked = reduce(
      second,
      { type: 'request-started', request: 1, key: first },
      { type: 'request-started', request: 2, key: searchKey(second) }
    )
    const late = reduce(asked, {
      type: 'response',
      request: 1,
      scopeKey: SCOPE,
      key: first,
      result: { mode: 'files', response: filesResponse([file('late.ts')]) }
    })
    expect(late).toBe(asked)
    expect(late.files).toEqual([])
    expect(late.status).toBe('loading')
  })

  it('drops an answer that belongs to another thread, and an error from one', () => {
    const asked = reduce(createFilesSearchState('files', SCOPE), { type: 'request-started', request: 1, key: 'k' })
    const wrongScope = reduce(asked, {
      type: 'response',
      request: 1,
      scopeKey: OTHER_SCOPE,
      key: 'k',
      result: { mode: 'files', response: filesResponse([file('other-thread.ts')]) }
    })
    expect(wrongScope).toBe(asked)
    expect(reduce(asked, { type: 'error', request: 1, scopeKey: OTHER_SCOPE, message: 'boom' })).toBe(asked)
    expect(reduce(asked, { type: 'error', request: 9, scopeKey: SCOPE, message: 'boom' })).toBe(asked)
  })

  it('drops an answer that comes after the box changed mode', () => {
    const asked = reduce(createFilesSearchState('files', SCOPE), { type: 'request-started', request: 1, key: 'k' })
    const switched = reduce(asked, { type: 'mode', mode: 'text' })
    const late = reduce(switched, {
      type: 'response',
      request: 1,
      scopeKey: SCOPE,
      key: 'k',
      result: { mode: 'files', response: filesResponse([file('late.ts')]) }
    })
    expect(late).toBe(switched)
    expect(late.files).toEqual([])
  })

  it('clears rows and selection when the thread or project changes, and ignores a repeat', () => {
    const state = reduce(answeredFiles('f', filesResponse(twentyFiles)), { type: 'move', key: 'End' })
    expect(state.selected).toBe(19)
    const moved = reduce(state, { type: 'scope-changed', scopeKey: OTHER_SCOPE })
    expect(moved).toMatchObject({ files: [], groups: [], selected: 0, status: 'idle', request: 0, scopeKey: OTHER_SCOPE, resultsKey: null, meta: null })
    expect(moved.query).toBe('f')
    expect(reduce(moved, { type: 'scope-changed', scopeKey: OTHER_SCOPE })).toBe(moved)
    // The old thread's answer, still in flight, is now dropped.
    const late = reduce(moved, {
      type: 'response',
      request: 1,
      scopeKey: SCOPE,
      key: 'files\0f',
      result: { mode: 'files', response: filesResponse([file('old.ts')]) }
    })
    expect(late.files).toEqual([])
  })
})

describe('keyboard', () => {
  const key = (over: Partial<Parameters<typeof filesSearchKeyAction>[0]> & { key: string }) => filesSearchKeyAction(over)

  it('does nothing while an input method is composing, or for a modified Enter', () => {
    expect(key({ key: 'Enter', isComposing: true })).toBeNull()
    expect(key({ key: 'Enter', keyCode: 229 })).toBeNull()
    expect(key({ key: 'Enter', shiftKey: true })).toBeNull()
    expect(key({ key: 'ArrowDown', shiftKey: true })).toBeNull()
  })
})

describe('snippetHighlight', () => {
  it('highlights a match that follows an emoji by UTF-16 column', () => {
    const text = 'a😀b needle c'
    const column = text.indexOf('needle') + 1
    expect(snippetHighlight({ text, column, snippetStart: 0, matchLength: 6 })).toEqual({
      before: 'a😀b ',
      match: 'needle',
      after: ' c',
      caret: false
    })
  })
})
