// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { UIMessage } from 'ai'
import { TurnEditSummary } from '../../src/renderer/chat/components/agent-elements/turn-edit-summary'
import { EditTool } from '../../src/renderer/chat/components/agent-elements/tools/edit-tool'
import { TranscriptThread } from '../../src/renderer/chat/components/agent-elements/thread-images'
import { TurnIdContext } from '../../src/renderer/chat/components/agent-elements/turn-context'
import { setTurnChangedFiles } from '../../src/renderer/lib/turnChangedFilesSetting'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { useChangesStore } from '../../src/renderer/stores/changesStore'
import { DocumentPanel } from '../../src/renderer/components/DocumentPanel'
import { ToastHost, dismissToast } from '../../src/renderer/components/ui/Toast'
import { NO_COMPUTERS, useComputersStore } from '../../src/renderer/lib/computers'
import type { ReviewFileSide, ReviewFilesResult, ReviewScope } from '../../src/shared/review'
import type { TurnFileResult } from '../../src/shared/turnFiles'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

// jsdom draws no lines in the code viewer: the single-file view shows the text it is given, so the test reads what the
// Documents tab passes it. The diff view stays the real one.
vi.mock('@pierre/diffs/react', async (importOriginal) => {
  const { createElement: element } = await import('react')
  return { ...(await importOriginal<object>()), File: ({ file }: { file: { contents: string } }) => element('pre', { className: 'file-text' }, file.contents) }
})

let root: Root
let host: HTMLElement

const edit = (path: string) => ({
  type: 'tool-Edit', toolCallId: path, state: 'output-available',
  input: { file_path: path, old_string: 'a', new_string: 'b\nc' }
})
const outside = 'J:/ryspa/mousse/scratch/mousse-test.txt'
const files = ['src/cart/Cart.tsx', 'src/cart/useCart.ts', 'docs/cart.md', outside]
const messages = [{ id: 'a1', role: 'assistant', parts: files.map(edit) }] as unknown as UIMessage[]
const turnId = 'run:thread:t1:ordinal:2'

const draw = () => act(() => root.render(createElement(TurnEditSummary, { messages, turnId })))
const click = (target: Element | null) => act(() => { (target as HTMLElement).click() })
const toggle = () => host.querySelector<HTMLButtonElement>('.turn-edits-toggle')!
/** openTurnInChanges awaits the worktree check before it opens the Changes tab. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

/** The thread's own worktree, or the shared checkout of a thread without one. */
const ownWorktree = { metadata: { lifecycle: 'ready' }, execution: { lifecycle: 'ready', workspacePath: '/wt/t1', primaryPath: '/repo' } }
let status: unknown
/** What the Changes tab lists for each scope, and where each written file stands on disk. */
let listed: Partial<Record<ReviewScope['kind'], string[]>>
let located: Record<string, TurnFileResult>
const turnFileCalls: string[] = []

const listOf = (scope: ReviewScope, root: string): ReviewFilesResult => ({
  root, scope, range: { from: null, to: { kind: 'worktree' } }, truncated: false, mergeCommits: 0,
  files: (scope.kind === 'worktree' && scope.staged ? [] : listed[scope.kind] ?? []).map((path) => ({ path, status: 'modified', additions: 1, deletions: 1, binary: false, countsExact: true }))
})

beforeEach(() => {
  host = document.createElement('div')
  document.body.append(host)
  root = createRoot(host)
  status = ownWorktree
  listed = { turn: ['src/cart/Cart.tsx', 'src/cart/useCart.ts', 'docs/cart.md'] }
  located = {}
  turnFileCalls.length = 0
  ;(window as unknown as { mousse: unknown }).mousse = {
    app: { getActiveProjectPath: async () => '/wt/t1', getFilesRoot: async () => '/wt/t1' },
    workspace: { getStatus: async () => status },
    review: {
      files: async ({ scope }: { scope: ReviewScope }) => listOf(scope, status === ownWorktree ? '/wt/t1' : '/repo'),
      turnFile: async ({ path }: { path: string }) => {
        turnFileCalls.push(path)
        const found = located[path]
        if (!found) throw new Error('Only a file this thread’s agent wrote opens here')
        return found
      }
    }
  }
  useAppStore.setState({ activeThreadId: 't1', mainView: 'browser', openedSurfaceKinds: [], mainAreaOpen: false, documentTabs: [], activeDocumentTabByThread: {} })
  useChangesStore.setState({ byThread: {} })
})

afterEach(() => {
  act(() => root.unmount())
  host.remove()
  setTurnChangedFiles('summary')
  act(() => dismissToast())
})

describe('an edit in a thread shown beside the open one', () => {
  it('opens that thread, then the file in its Changes tab', async () => {
    const asked: string[] = []
    ;(window.mousse as unknown as { threads: unknown }).threads = { select: async (id: string) => { useAppStore.setState({ activeThreadId: id, openingThreadId: null }) } }
    ;(window.mousse.workspace as { getStatus: unknown }).getStatus = async (threadId: string) => { asked.push(threadId); return ownWorktree }
    act(() => root.render(createElement(TranscriptThread.Provider, { value: 'beside' },
      createElement(TurnIdContext.Provider, { value: turnId }, createElement(EditTool, { part: edit('src/cart/Cart.tsx') })))))
    click(host.querySelector('[aria-label="Open Cart.tsx in Changes"]'))
    await settle()
    expect(useAppStore.getState()).toMatchObject({ activeThreadId: 'beside', mainView: 'git' })
    expect(new Set(asked)).toEqual(new Set(['beside']))
  })
})

describe('an edit in a side chat of the open thread', () => {
  const path = 'src/cart/Cart.tsx'
  let ownTree: boolean
  let selected: string[]
  /** Each list the Changes tab was asked for, as `scope@thread`. */
  let lists: string[]
  beforeEach(() => {
    ownTree = true
    selected = []
    lists = []
    useAppStore.setState({ threads: [{ id: 't1' }, { id: 'side', lineage: { parentThreadId: 't1', relationship: 'side' } }] as never })
    const mousse = window.mousse as unknown as Record<string, Record<string, unknown>>
    mousse.threads = { select: async (id: string) => { selected.push(id); useAppStore.setState({ activeThreadId: id, openingThreadId: null }) } }
    // A side chat works in its parent's folder, so it never has a worktree of its own.
    mousse.workspace!.getStatus = async (id: string) => id === 't1' && ownTree
      ? ownWorktree
      : { metadata: { lifecycle: 'shared' }, execution: { lifecycle: 'shared', workspacePath: '/repo', primaryPath: '/repo' } }
    mousse.review!.files = async ({ target, threadId, scope }: { target?: { threadId: string }; threadId?: string; scope: ReviewScope }) => {
      lists.push(`${scope.kind}@${target?.threadId ?? threadId}`)
      return listOf(scope, '/wt/t1')
    }
    // As the daemon answers: only for a file the asked thread's own agent wrote.
    mousse.review!.turnFile = async ({ threadId, path: asked }: { threadId: string; path: string }) => {
      if (threadId !== 'side' || !located[asked]) throw new Error('Only a file this thread’s agent wrote opens here')
      return located[asked]
    }
  })
  afterEach(() => useAppStore.setState({ threads: [] }))
  const inSideChat = (child: ReturnType<typeof createElement>) => act(() => root.render(
    createElement(TranscriptThread.Provider, { value: 'side' }, createElement(TurnIdContext.Provider, { value: turnId }, child))))
  const clickEdit = async (file: string) => {
    inSideChat(createElement(EditTool, { part: edit(file) }))
    click(host.querySelector(`[aria-label="Open ${file.split('/').pop()} in Changes"]`))
    await settle()
  }
  const request = () => useChangesStore.getState().byThread.t1

  it.each([
    { own: true, scope: 'thread' as const, requested: 'thread', shown: 'the thread\'s changes' },
    { own: false, scope: 'worktree' as const, requested: 'uncommitted', shown: 'Uncommitted' }
  ])('keeps the open thread and shows the file in $shown (own worktree: $own)', async ({ own, scope, requested }) => {
    ownTree = own
    listed = { [scope]: [path] }
    await clickEdit(path)
    expect(useAppStore.getState()).toMatchObject({ activeThreadId: 't1', mainView: 'git' })
    expect(selected).toEqual([])
    expect(lists).toContain(`${scope}@t1`)
    expect(request()).toMatchObject({ requested, pendingFile: { path } })
    expect(useChangesStore.getState().byThread.side).toBeUndefined()
  })

  it('does the same from the turn\'s changed files and its Review', async () => {
    listed = { thread: [path] }
    inSideChat(createElement(TurnEditSummary, { messages, turnId, threadId: 'side' }))
    click([...host.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Review')!)
    await settle()
    expect(useAppStore.getState()).toMatchObject({ activeThreadId: 't1', mainView: 'git' })
    expect(request()).toMatchObject({ requested: 'thread' })
    click(toggle())
    click(host.querySelector(`[aria-label="Review ${path}"]`))
    await settle()
    expect(request()).toMatchObject({ requested: 'thread', pendingFile: { path } })
    expect(selected).toEqual([])
  })

  it('shows a file outside the folder in the open thread\'s Documents tab, looked up as the side chat\'s', async () => {
    located = { [outside]: { kind: 'diff', path: outside, version: { original: { content: 'a\n', size: 2 }, modified: { content: 'b\n', size: 2 } } } as unknown as TurnFileResult }
    await clickEdit(outside)
    const { activeThreadId, mainView, documentTabs, activeDocumentTabByThread } = useAppStore.getState()
    expect({ activeThreadId, mainView }).toEqual({ activeThreadId: 't1', mainView: 'documents' })
    expect(documentTabs).toMatchObject([{ ownerThreadId: 't1', turnFile: { threadId: 'side', path: outside } }])
    expect(activeDocumentTabByThread).toEqual({ t1: documentTabs[0]!.id })
    expect(selected).toEqual([])
  })
})

describe('a changed file of a thread on another computer', () => {
  const NODE = 'nod_0123456789abcdefghjkmnpqrs'
  const REMOTE = `${NODE}:t1`
  let toastRoot: Root
  let toasts: HTMLElement
  beforeEach(() => {
    useComputersStore.setState({ ...NO_COMPUTERS, loaded: true, routed: true, byNode: { [NODE]: { node: NODE as never, name: 'Laptop', online: true } } })
    useAppStore.setState({ activeThreadId: REMOTE, threads: [{ id: REMOTE, node: NODE, name: 'On the laptop' }] as never })
    toasts = document.createElement('div')
    document.body.append(toasts)
    toastRoot = createRoot(toasts)
    act(() => toastRoot.render(createElement(ToastHost)))
  })
  afterEach(() => {
    act(() => toastRoot.unmount())
    toasts.remove()
    useComputersStore.setState(NO_COMPUTERS)
    useAppStore.setState({ threads: [] })
  })
  const clickFile = async (path: string) => {
    draw()
    click(toggle())
    click(host.querySelector(`[aria-label="Review ${path}"]`))
    await settle()
  }

  it('says to update that computer when it is too old to look the file up', async () => {
    ;(window.mousse.review as { turnFile: unknown }).turnFile = async () => {
      // As the window receives the router's refusal: its code and the computer it names.
      throw { name: 'AppError', code: 'computer_outdated', message: 'Update Mousse on Laptop to do this.', details: { node: 'nod_laptop', name: 'Laptop', method: 'review.turnFile' } }
    }
    await clickFile(outside)
    expect(document.body.textContent).toContain('Update Mousse on Laptop to open this file')
    expect([...document.body.querySelectorAll('button')].map((button) => button.textContent)).toContain('Update Laptop…')
    expect(useAppStore.getState().mainView).toBe('browser')
  })

  /** `review.turnFile` as that computer answers it: a plain file's content only when asked for (`read: 'file'`). */
  /** That computer's answers; `file` is what the file holds when it is read. */
  const answering = (file: ReviewFileSide | (() => ReviewFileSide), reads: string[]) => {
    ;(window.mousse.review as { turnFile: unknown }).turnFile = async ({ path, read }: { path: string; read?: string }) => {
      // The open list also asks whether each file is there (`exists`) for its "No longer exists" mark; only opening is counted.
      if (read === 'exists') return { kind: 'present', path }
      reads.push(read ?? 'default')
      return read === 'file' ? { kind: 'plain', path, file: typeof file === 'function' ? file() : file } : { kind: 'plain', path }
    }
  }
  const shownText = (panel: HTMLElement) => panel.querySelector('.turn-file-content .file-text')?.textContent
  const mountPanel = async () => {
    const panel = document.createElement('div')
    document.body.append(panel)
    const panelRoot = createRoot(panel)
    act(() => panelRoot.render(createElement(DocumentPanel)))
    await settle()
    return { panel, close: () => { act(() => panelRoot.unmount()); panel.remove() } }
  }

  it('shows a file outside the thread’s folder here, read-only, as it is now', async () => {
    const reads: string[] = []
    let content = 'first line\nsecond line\n'
    answering(() => ({ content, size: content.length }), reads)
    const opened: unknown[] = []
    const listen = (event: Event) => opened.push((event as CustomEvent).detail)
    window.addEventListener('mousse:open-file', listen)
    try {
      await clickFile(outside)
    } finally {
      window.removeEventListener('mousse:open-file', listen)
    }
    // Where it stands, then its content: the Files tab there reads only inside the thread's folder.
    expect(reads).toEqual(['default', 'file'])
    expect(opened).toEqual([])
    expect(useAppStore.getState().mainView).toBe('documents')
    expect(useAppStore.getState().documentTabs).toMatchObject([{ title: 'mousse-test.txt', turnFile: { threadId: REMOTE, path: outside } }])

    const { panel, close } = await mountPanel()
    // The tab shows what the click read, without reading it again, and nothing to edit it or open it in Files.
    expect(reads).toEqual(['default', 'file'])
    expect(panel.querySelector('.turn-file-diff-path')!.textContent).toBe(outside)
    expect(panel.querySelector('.turn-file-diff-note')!.textContent).toBe('No uncommitted change')
    expect(shownText(panel)).toBe('first line\nsecond line\n')
    expect(panel.querySelector('[aria-label="Open file"]')).toBeNull()
    expect(panel.querySelector('[aria-label="Hunk actions"]')).toBeNull()
    // Reload reads it again from that computer, as it is now.
    content = 'first line\nchanged since\n'
    click(panel.querySelector('[aria-label="Reload"]'))
    await settle()
    expect(reads).toEqual(['default', 'file', 'default', 'file'])
    expect(shownText(panel)).toBe('first line\nchanged since\n')
    close()
  })

  it('says to update that computer when it is too old to send a file outside the thread’s folder', async () => {
    ;(window.mousse.review as { turnFile: unknown }).turnFile = async ({ path, read }: { path: string; read?: string }) => {
      // An owner from before `read`: the router refuses the key it does not know.
      if (read) throw { name: 'AppError', code: 'computer_outdated', message: 'Update Mousse on Laptop to do this.', details: { node: 'nod_laptop', name: 'Laptop', method: 'review.turnFile', key: 'read' } }
      return { kind: 'plain', path }
    }
    await clickFile(outside)
    expect(document.body.textContent).toContain('Update Mousse on Laptop to open this file')
    expect(useAppStore.getState().documentTabs).toEqual([])
  })
})
