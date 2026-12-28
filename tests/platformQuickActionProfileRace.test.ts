import { afterEach, describe, expect, it, vi } from 'vitest'
import { executeQuickAction } from '../src/renderer/lib/executeQuickAction'
import { createQuickAction } from '../src/renderer/lib/quickActions'
import { useAppStore } from '../src/renderer/stores/appStore'
import { standInMessageBox } from './renderer/messageBoxStandIn'
import { idOfCreate } from './renderer/requestedThread'

standInMessageBox()

afterEach(() => {
  vi.unstubAllGlobals()
  useAppStore.setState({ profileId: 'default', activeThreadId: null, pendingPromptSends: {}, threads: [] })
})

describe('profile-owned quick action execution', () => {
  it('does not apply or send a delayed new-chat result after the profile changes', async () => {
    const storage = new Map<string, string>()
    let resolveThread!: (thread: { id: string }) => void
    const create = vi.fn((..._asked: unknown[]) => new Promise<{ id: string }>((resolve) => { resolveThread = resolve }))
    const sendToThread = vi.fn()
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value) }
      },
      mousse: {
        threads: { create },
        settings: { get: async () => ({}) },
        orchestrator: { sendToThread }
      }
    })
    useAppStore.getState().activateProfile('alice')
    const action = createQuickAction({
      label: 'Alice follow-up',
      kind: 'send-new-chat',
      payload: 'Continue Alice work',
      isBuiltIn: false
    })

    const running = executeQuickAction(action, 'alice')
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    useAppStore.getState().activateProfile('bob')
    const id = await idOfCreate(create.mock.calls[0]![2] as { requestId: string })
    resolveThread({ id })

    await expect(running).rejects.toThrow('Profile changed')
    expect(sendToThread).not.toHaveBeenCalled()
    expect(useAppStore.getState()).toMatchObject({ profileId: 'bob', activeThreadId: null, pendingPromptSends: {} })
    expect(useAppStore.getState().threads).toEqual([])
    // It waits as a draft in the profile it was for.
    useAppStore.getState().activateProfile('alice')
    expect(useAppStore.getState().composerDrafts[id]).toBe('Continue Alice work')
  })
})
