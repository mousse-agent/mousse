import { beforeEach, afterEach, expect, it, vi } from 'vitest'

// Exercise the production provider and the exact prompt button without a DOM.
// Electron qualification separately mounts the full shell and clicks this control.
const hooks = vi.hoisted(() => ({ states: [] as unknown[], refs: [] as { current: unknown }[], stateIndex: 0, refIndex: 0, effects: [] as (() => unknown)[], mount: true, context: null as unknown, profileId: 'prompt-test' }))
vi.mock('react', async load => ({
  ...await load<typeof import('react')>(),
  useState: (initial: unknown) => {
    const index = hooks.stateIndex++
    if (!(index in hooks.states)) hooks.states[index] = initial
    return [hooks.states[index], (value: unknown) => {
      hooks.states[index] = typeof value === 'function' ? (value as (current: unknown) => unknown)(hooks.states[index]) : value
    }]
  },
  useRef: (initial: unknown) => hooks.refs[hooks.refIndex++] ?? (hooks.refs[hooks.refIndex - 1] = { current: initial }),
  useCallback: (callback: unknown) => callback,
  useMemo: (create: () => unknown) => create(),
  useEffect: (effect: () => unknown) => { if (hooks.mount) hooks.effects.push(effect) },
  useContext: () => hooks.context
}))
vi.mock('../src/renderer/stores/appStore', () => {
  const state = { get profileId() { return hooks.profileId } }
  return { useAppStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state, subscribe: () => () => undefined }) }
})
// A thread on this computer: its copy is never out of date (`tests/renderer/promptUndoReads.test.ts` covers one that is).
vi.mock('../src/renderer/hooks/useThreadFreshness', () => ({ useThreadCached: () => false }))
import { PromptUndoButton, PromptUndoProvider, promptUndoNotice, type PromptUndoState } from '../src/renderer/components/PromptUndoControls'

const target = { actionId: 'action-latest', turnId: 'turn-latest', messageId: 'prompt-latest', journalGeneration: 7, files: [] }
const history = { actions: [], receipts: [], journalGeneration: 7, undoTarget: target }
/** The toolbar's Undo button for a prompt; undefined when the prompt has none. */
const undoButton = (messageId: string) => PromptUndoButton({ messageId })?.props.children[0]
let task = 0
let threadId = ''
/** The composer notice the current provider state asks for. */
const notice = () => promptUndoNotice(hooks.context as PromptUndoState)
const cleanups: Array<() => void> = []
function render(busy = false) {
  hooks.stateIndex = 0; hooks.refIndex = 0
  const tree = PromptUndoProvider({ threadId, busy, revision: 'stable', children: null })
  hooks.context = tree.props.value
  for (const effect of hooks.effects.splice(0)) { const cleanup = effect(); if (typeof cleanup === 'function') cleanups.push(cleanup as () => void) }
  hooks.mount = false
  return tree
}
async function mount(list: ReturnType<typeof vi.fn>, undoLatest = vi.fn(async () => undefined), redo = vi.fn(async () => undefined)) {
  vi.stubGlobal('window', { setInterval: () => 1, clearInterval: () => undefined, mousse: { actions: { list, undoLatest, redo } } })
  render()
  await vi.waitFor(() => expect(hooks.states[0]).not.toBeNull())
  render()
  return { undoLatest, redo }
}
beforeEach(() => {
  hooks.states = []; hooks.refs = []; hooks.effects = []; hooks.mount = true; hooks.context = null
  hooks.profileId = 'prompt-test'
  threadId = `prompt-test-${++task}`
})
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.unstubAllGlobals() })

it('keeps historical and active prompts unavailable and rejects a changed target before dispatch', async () => {
  const list = vi.fn().mockResolvedValueOnce(history).mockResolvedValue({ ...history, undoTarget: { ...target, turnId: 'new-turn', journalGeneration: 8 } })
  const { undoLatest } = await mount(list)
  const older = undoButton('prompt-older')
  expect(older).toBeUndefined()
  await (hooks.context as { undo: (messageId: string) => Promise<void> }).undo('prompt-older')
  expect(undoLatest).not.toHaveBeenCalled()
  render(true)
  const active = undoButton(target.messageId)
  expect(active.props.disabled).toBe(true); active.props.onClick()
  render(false)
  undoButton(target.messageId).props.onClick()
  await vi.waitFor(() => expect(hooks.states[2]).toContain('Conversation history changed'))
  expect(undoLatest).not.toHaveBeenCalled()
})

it('shows backend failure and leaves the prompt available rather than deleting it locally', async () => {
  const { undoLatest } = await mount(vi.fn().mockResolvedValue(history), vi.fn().mockRejectedValue(new Error('Checkpoint is unavailable')))
  undoButton(target.messageId).props.onClick()
  await vi.waitFor(() => expect(hooks.states[2]).toBe('Checkpoint is unavailable'))
  render()
  const shown = notice()!
  expect(shown.tone).toBe('error')
  expect(shown.title).toBe('Checkpoint is unavailable')
  shown.onDismiss!()
  expect(hooks.states[2]).toBeNull()
  expect(undoButton(target.messageId).props.disabled).toBe(false)
  expect(undoLatest).toHaveBeenCalledTimes(1)
})

it('uses authoritative conversation redo after Undo hides the prompt', async () => {
  const redoTarget = { actionId: 'undone', turnId: target.turnId, journalGeneration: 8 }
  const { redo } = await mount(vi.fn().mockResolvedValue({ ...history, undoTarget: undefined, redoTarget }))
  render()
  const shown = notice()!
  expect(shown).toMatchObject({ tone: 'info', title: 'Turn undone' })
  expect(shown.onDismiss).toBeUndefined()
  const [button] = shown.actions!
  expect(button).toMatchObject({ label: 'Redo', title: 'Redo last undo', disabled: false })
  button.onClick()
  await vi.waitFor(() => expect(redo).toHaveBeenCalledExactlyOnceWith(threadId, 8))
})

it('does not let a completion from an unmounted profile alter the new binding', async () => {
  let complete!: () => void
  const oldUndo = vi.fn(() => new Promise<void>(resolve => { complete = resolve }))
  await mount(vi.fn().mockResolvedValue(history), oldUndo)
  undoButton(target.messageId).props.onClick()
  await vi.waitFor(() => expect(oldUndo).toHaveBeenCalledTimes(1))
  // MousseAgentChatShell keys the provider by profile and thread: remount hooks.
  for (const cleanup of cleanups.splice(0)) cleanup()
  hooks.profileId = 'new-profile'; hooks.states = []; hooks.refs = []; hooks.mount = true
  await mount(vi.fn().mockResolvedValue(history))
  complete()
  await new Promise(resolve => setTimeout(resolve, 0))
  render()
  expect(hooks.states[1]).toBe(false)
  expect(hooks.states[2]).toBeNull()
  expect(undoButton(target.messageId).props.disabled).toBe(false)
})

it('hands an Undo refused over a conflict to the Discard notice, and undoes again once it is resolved', async () => {
  const refusal = { code: 'workspace_conflict', message: 'Thread workspace /w has a merge in progress with conflicts in notes.md. Resolve it or discard the changes, then try again.',
    details: { label: 'Thread workspace', path: '/w', files: ['notes.md'], count: 1, conflict: true, operation: 'merge', discard: true } }
  const undoLatest = vi.fn().mockResolvedValueOnce({ pendingChangesError: refusal }).mockResolvedValue(undefined)
  await mount(vi.fn().mockResolvedValue(history), undoLatest)
  undoButton(target.messageId).props.onClick()
  await vi.waitFor(() => expect(hooks.states[2]).toBe(refusal.message))
  render()
  // The plain error notice stands down: PendingChangesNotice shows the refusal with Discard.
  expect(notice()).toBeNull()
  const state = hooks.context as PromptUndoState
  expect(state.changes!.details).toEqual(refusal.details)
  state.changes!.retry()
  await vi.waitFor(() => expect(undoLatest).toHaveBeenCalledTimes(2))
})
