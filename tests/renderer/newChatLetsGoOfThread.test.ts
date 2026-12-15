// @vitest-environment jsdom
/**
 * The blank new chat shows no thread, so the window tells main it lets go of the thread it showed (#3164): an
 * incognito chat is deleted once no window shows it. A new chat that reuses an empty thread selects it instead, which
 * lets go the same way (`threads:select`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '../../src/renderer/stores/appStore'
import { createAndSelectNoProjectThread } from '../../src/renderer/lib/threadActions'
import type { Thread } from '../../src/shared/types'

const initial = useAppStore.getInitialState()
const thread = (id: string, patch: Partial<Thread> = {}): Thread =>
  ({ id, name: 'Chat', createdAt: '2026-12-14T00:00:00Z', updatedAt: '2026-12-14T00:00:00Z', order: 0, ...patch }) as Thread

describe('the blank new chat', () => {
  const select = vi.fn(async () => undefined)
  const showNone = vi.fn(async () => undefined)
  let finishCreate: (made: Thread) => void = () => undefined

  beforeEach(() => {
    const create = vi.fn(() => new Promise<Thread>((resolve) => { finishCreate = resolve }))
    ;(window as unknown as { mousse: unknown }).mousse = { threads: { select, create, showNone } }
    useAppStore.setState({ ...initial, threads: [thread('incognito-chat', { startedAt: '2026-12-14T00:00:00Z', incognito: true, localOnly: true })], activeThreadId: 'incognito-chat' })
  })
  afterEach(() => {
    useAppStore.setState(initial, true)
    select.mockClear()
    showNone.mockClear()
  })

  it('lets go of the thread the window showed as soon as it shows, before its thread is made', async () => {
    const opening = createAndSelectNoProjectThread()
    await vi.waitFor(() => expect(showNone).toHaveBeenCalledTimes(1))
    expect(select).not.toHaveBeenCalled()
    finishCreate(thread('created'))
    await opening
    expect(select).toHaveBeenCalledWith('created')
  })
})
