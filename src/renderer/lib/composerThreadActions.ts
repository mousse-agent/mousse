import type { PermissionMode } from '../../shared/permissionMode'
import type { ModelOverride } from '../../shared/providerInstances'
import type { Thread } from '../../shared/types'
import { useAppStore } from '../stores/appStore'

/**
 * The thread operations `prepareComposerThread` needs that do not depend on who
 * is sending, so the composer and quick actions prepare a new thread the same way.
 */
export function composerThreadActions() {
  return {
    create: (projectId: string | undefined, opts: { worktreeEnabled: boolean; localOnly?: boolean; incognito?: boolean; incognitoDraft?: string; expiresAt?: string; expiryStopsRun?: boolean; baseBranch?: string; started?: boolean; model?: ModelOverride; permissionMode?: PermissionMode; picked?: Array<'model' | 'permissionMode' | 'worktreeEnabled'>; rememberedChoices?: boolean }) =>
      window.mousse.threads.create(undefined, projectId, opts),
    setWorktreeEnabled: async (id: string, enabled: boolean, picked?: boolean): Promise<Thread> => {
      const result = picked ? await window.mousse.threads.setWorktreeEnabled(id, enabled, true) : await window.mousse.threads.setWorktreeEnabled(id, enabled)
      if ('ok' in result) throw Object.assign(new Error(result.message), { code: result.code })
      return result
    },
    setExpiry: (id: string, expiresAt: string, stopsRun: boolean) => window.mousse.threads.setExpiry(id, expiresAt, stopsRun),
    update: (thread: Thread) => useAppStore.getState().upsertThread(thread),
    select: (id: string) => window.mousse.threads.select(id)
  }
}
