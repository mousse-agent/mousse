import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  IntegrationPlatformClient,
  IntegrationPlatformSnapshot
} from '../../../shared/integrationPlatform'
import type { McpServerConfig } from '../../../shared/integrations'
import type { McpServerTestResult } from '../../../shared/integrations/results'
import { asError, snapshotItems } from './integrationUi'

export interface McpConnectionCheck {
  phase: 'checking' | 'complete' | 'signing-in'
  result?: McpServerTestResult
}

/** Results belong to this mounted profile/project and this connection revision. */
export function useMcpConnectionChecks(
  client: IntegrationPlatformClient,
  profileId: string,
  projectId: string | undefined,
  snapshot: IntegrationPlatformSnapshot | null
) {
  const [checks, setChecks] = useState<Record<string, McpConnectionCheck>>({})
  const alive = useRef(true)
  const pendingAdds = useRef(new Set<string>())
  const checked = useRef(new Map<string, string | undefined>())
  const attempts = useRef(new Map<string, number>())
  const signingIn = useRef(new Set<string>())
  useEffect(() => {
    alive.current = true
    const pending = signingIn.current
    return () => {
      alive.current = false
      for (const installationId of pending)
        void client.cancelMcpAuth({ profileId, projectId, installationId }).catch(() => {})
    }
  }, [client, profileId, projectId])

  const check = useCallback(
    async (server: McpServerConfig) => {
      const id = server.installationId ?? server.id
      if (!alive.current || signingIn.current.has(id)) return
      checked.current.set(id, server.configRevision)
      const attempt = (attempts.current.get(id) ?? 0) + 1
      attempts.current.set(id, attempt)
      setChecks((current) => ({ ...current, [id]: { phase: 'checking' } }))
      let result: McpServerTestResult
      try {
        result = await client.testMcp({ profileId, projectId, installationId: id })
      } catch (cause) {
        result = { success: false, error: asError(cause) }
      }
      if (alive.current && attempts.current.get(id) === attempt)
        setChecks((current) => ({ ...current, [id]: { phase: 'complete', result } }))
    },
    [client, profileId, projectId]
  )

  useEffect(() => {
    if (!snapshot) return
    // A visit never starts an MCP process. Forget results after disabling, editing or removing a server.
    const active = new Map(snapshotItems(snapshot).servers
      .filter((server) => server.enabled !== false)
      .map((server) => [server.installationId ?? server.id, server.configRevision]))
    for (const [id, revision] of checked.current) {
      if (active.has(id) && active.get(id) === revision) continue
      checked.current.delete(id)
      attempts.current.set(id, (attempts.current.get(id) ?? 0) + 1)
      if (signingIn.current.delete(id))
        void client.cancelMcpAuth({ profileId, projectId, installationId: id }).catch(() => {})
      setChecks((current) => {
        const next = { ...current }
        delete next[id]
        return next
      })
    }
  }, [snapshot, client, profileId, projectId])

  const authenticate = useCallback(async (server: McpServerConfig) => {
    const identity = { profileId, projectId }
    const installationId = server.installationId ?? server.id
    checked.current.set(installationId, server.configRevision)
    if (signingIn.current.has(installationId)) return
    signingIn.current.add(installationId)
    const attempt = (attempts.current.get(installationId) ?? 0) + 1
    attempts.current.set(installationId, attempt)
    setChecks((current) => ({ ...current, [installationId]: { phase: 'signing-in' } }))
    let currentServer = server
    try {
      // Explicit sign-in selects OAuth without replacing stored headers/client secrets.
      if (server.authMode !== 'oauth') {
        const record = await client.readMcp({ ...identity, installationId })
        if (!alive.current || attempts.current.get(installationId) !== attempt) return
        const updated = await client.updateMcp({
          ...identity,
          installationId,
          expectedRevision: record.revision,
          authMode: 'oauth'
        })
        currentServer = updated.server
      }
      if (!alive.current || attempts.current.get(installationId) !== attempt) return
      const result = await client.beginMcpAuth({ ...identity, installationId })
      if (!alive.current || attempts.current.get(installationId) !== attempt) return
      signingIn.current.delete(installationId)
      if (result.success) await check(currentServer)
      else
        setChecks((current) => ({
          ...current,
          [installationId]: {
            phase: 'complete',
            result: {
              success: false,
              errorCategory: 'auth-required',
              error: result.error ?? 'Sign-in was not completed.'
            }
          }
        }))
    } catch (cause) {
      if (alive.current && attempts.current.get(installationId) === attempt)
        setChecks((current) => ({
          ...current,
          [installationId]: {
            phase: 'complete',
            result: { success: false, errorCategory: 'auth-required', error: asError(cause) }
          }
        }))
    } finally {
      if (attempts.current.get(installationId) === attempt) signingIn.current.delete(installationId)
    }
  }, [client, profileId, projectId, check])
  const cancel = async (server: McpServerConfig) => {
    const installationId = server.installationId ?? server.id
    // A failed cancellation retains the pending indicator and cancellation control.
    try {
      await client.cancelMcpAuth({ profileId, projectId, installationId })
    } catch (cause) {
      if (alive.current)
        setChecks((current) => ({
          ...current,
          [installationId]: {
            phase: 'signing-in',
            result: { success: false, error: asError(cause) }
          }
        }))
      return
    }
    attempts.current.set(installationId, (attempts.current.get(installationId) ?? 0) + 1)
    signingIn.current.delete(installationId)
    if (alive.current)
      setChecks((current) => ({
        ...current,
        [installationId]: {
          phase: 'complete',
          result: { success: false, errorCategory: 'auth-required', error: 'Sign-in cancelled.' }
        }
      }))
  }
  // The selection and the server list refresh separately. Start sign-in once both show
  // the new server, so a reply with the old list cannot cancel it as a removed server.
  useEffect(() => {
    if (!pendingAdds.current.size) return
    for (const server of snapshotItems(snapshot).servers) {
      if (!pendingAdds.current.delete(server.installationId ?? server.id) || server.enabled === false) continue
      if (server.authMode === 'oauth') void authenticate(server)
      else void check(server)
    }
  }, [snapshot, authenticate, check])

  const added = (id: string) => { pendingAdds.current.add(id) }
  return { checks, check, authenticate, cancel, added }
}
