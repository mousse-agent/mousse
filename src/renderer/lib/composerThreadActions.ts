import type { Thread } from '../../shared/types'

/**
 * The thread operations `prepareComposerThread` needs that do not depend on who
 * is sending, so the composer and quick actions prepare a new thread the same way.
 */
export function composerThreadActions(name?: string) {
  return {
    create: (projectId: string | undefined, opts: Parameters<typeof window.mousse.threads.create>[2]) =>
      window.mousse.threads.create(name, projectId, opts),
    setWorktreeEnabled: async (id: string, enabled: boolean, picked?: boolean): Promise<Thread> => {
      const result = picked ? await window.mousse.threads.setWorktreeEnabled(id, enabled, true) : await window.mousse.threads.setWorktreeEnabled(id, enabled)
      if ('ok' in result) throw Object.assign(new Error(result.message), { code: result.code })
      return result
    },
    setExpiry: (id: string, expiresAt: string, stopsRun: boolean) => window.mousse.threads.setExpiry(id, expiresAt, stopsRun)
  }
}
