/**
 * CLI MMS client access.
 * Normal commands always connect to the daemon via LocalMmsClient.
 * Daemon ownership is only via `cli/daemonOwner.ts` used by `service run`.
 */

import { piProviderIdOf } from '../shared/providerInstances'
import type { CliGlobals } from './parseArgs'
import { resolveMousseHome } from './paths'
import { exitWithError } from './output'
import { connectDaemonClient, type DaemonClient } from './daemonClient'
import { deviceSnapshots, providerEntry, setProviderKey } from './providerSetup'

export interface MmsContext {
  homeDir: string
  /** Protocol client to the daemon (required for all normal CLI commands). */
  client: DaemonClient
}

/**
 * Open MMS for normal CLI commands: ensure daemon is running and connect as client.
 * Never acquires an owner lease.
 */
export async function openMms(globals: CliGlobals): Promise<MmsContext> {
  const homeDir = resolveMousseHome(globals.homeDir || undefined)
  try {
    const client = await connectDaemonClient({ homeDir })
    if (globals.profile) {
      await client.request('profiles.bind', { profile: globals.profile })
    } else {
      try {
        const status = await client.request<{ defaultProfileId: string }>('profiles.status')
        await client.request('profiles.bind', { profile: status.defaultProfileId })
      } catch (error) {
        const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
        // Pre-profile daemons remain Default-only and have no binding method.
        if (code !== 'method_not_found' && code !== 'method_not_available' && code !== 'unknown_method') throw error
      }
    }
    if (globals.provider || globals.model) {
      const snapshots = globals.provider ? await deviceSnapshots(client) : []
      const provider = globals.provider ? providerEntry(globals.provider, (id) => snapshots.find((entry) => entry.instanceId === id)) : undefined
      const model = globals.model
      await client.request('settings.set', { partial: { provider: { ...provider, ...(model ? { model } : {}) } } })
    }
    // Only an entry that is added takes the key; adding is `mousse config providers`.
    if (globals.apiKey && globals.provider) await setProviderKey(client, piProviderIdOf(globals.provider) ?? globals.provider, globals.apiKey)
    return { homeDir, client }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    exitWithError(message, globals.mode || 'text')
    throw err
  }
}

export async function resolveThreadId(
  ctx: MmsContext,
  globals: CliGlobals
): Promise<string | null> {
  if (globals.sessionId) {
    return globals.sessionId
  }
  if (globals.continueSession) {
    const res = await ctx.client.request<{ threads: { id: string; archivedAt?: string }[] }>(
      'threads.list'
    )
    const open = res.threads.find((t) => !t.archivedAt)
    return open?.id ?? null
  }
  return null
}

/** Ensure daemon has hydrated the thread session (snapshot). */
export async function loadOrchestratorThread(
  ctx: MmsContext,
  threadId: string | null
): Promise<void> {
  if (!threadId) return
  await ctx.client.request('thread.snapshot', { threadId })
}

export async function closeMmsContext(ctx: MmsContext): Promise<void> {
  await ctx.client.close()
}
